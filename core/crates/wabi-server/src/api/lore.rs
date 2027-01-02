use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    response::IntoResponse,
    Json, Router,
};
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tracing::{info, warn};

use super::lore_auth::{
    LoreProbeUser, LoreReadUser, LoreWriteUser, OptionalLoreReadUser, TokenScope,
};
use super::lore_room::LoreRoom;
use crate::auth_extractor::{AuthUser, OptionalAuthUser};
use crate::error::{AppError, Result};
use crate::state::AppState;
use wabidb::engine::wabi_store::WabiStore;

/// HMAC-SHA256 signature helper for signed download URLs (L7).
/// Payload: `{channel_id}|{user_id}|{sign_in}|{issued_at}|{expires}|{revision}|{path}`.
/// The user is in it so membership can be re-checked at download time, not just at
/// mint time; the sign-in, so that the link ends with it. The revision is `head`
/// when absent and length-prefixed when present, so a link serves only the revision
/// it was signed for.
struct SignedLink<'a> {
    channel_id: i64,
    user_id: i64,
    /// `link_sign_in`: never holds a `|`.
    sign_in: &'a str,
    /// Counts as made at this time (unix seconds) when a sign-out is asked.
    issued_at: i64,
    path: &'a str,
    revision: Option<&'a str>,
    expires: i64,
}

impl SignedLink<'_> {
    fn mac(&self, secret: &str) -> hmac::Hmac<sha2::Sha256> {
        use hmac::{KeyInit, Mac};
        let revision = match self.revision {
            Some(revision) => format!("rev{}:{revision}", revision.len()),
            None => "head".to_string(),
        };
        let Self { channel_id, user_id, sign_in, issued_at, path, expires, .. } = self;
        let mut mac = hmac::Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
        mac.update(format!("wabi-lore-link|2|{channel_id}|{user_id}|{sign_in}|{issued_at}|{expires}|{revision}|{path}").as_bytes());
        mac
    }

    fn sign(&self, secret: &str) -> String {
        use hmac::Mac;
        hex::encode(self.mac(secret).finalize().into_bytes())
    }

    fn verify(&self, secret: &str, signature: &str) -> bool {
        use hmac::Mac;
        !self.sign_in.contains('|')
            && signature.len() == 64
            && hex::decode(signature).is_ok_and(|bytes| self.mac(secret).verify_slice(&bytes).is_ok())
    }

    /// Whether the account and the sign-in behind the link still count, as for a
    /// link to an uploaded file (`crate::upload_links`). Hold no sign-in and no bot
    /// key here: it asks for them.
    async fn require_holder(&self, state: &AppState) -> Result<()> {
        let ended = || AppError::Forbidden("The sign-in this link was made with has ended".into());
        if let Some(key) = self.sign_in.strip_prefix(BOT_KEY) {
            let bot = u64::try_from(self.user_id).map_err(|_| ended())?;
            if key.len() != BOT_KEY_PART || !state.bot_registry.fingerprint(bot).await.is_some_and(|now| now.starts_with(key)) {
                return Err(ended());
            }
            // The link needs no sign-in, so the pause is asked here too: a link a
            // bot made earlier stops with the bot.
            state.refuse_paused_bot_account(self.user_id).await?;
        } else if state.is_token_revoked(self.sign_in, self.user_id, self.issued_at).await
            || crate::auth_extractor::ensure_human_principal(state, self.user_id).await.is_err()
        {
            return Err(ended());
        }
        // A server ban keeps channel rows and `is_active`, so the membership
        // check would still admit the signer; consult the ban list here.
        if state
            .get_blacklist()
            .await
            .ok_or_else(|| AppError::Internal("Ban enforcement unavailable".into()))?
            .is_user_banned(self.user_id)
            .await
            .is_some()
        {
            return Err(AppError::Forbidden("signed URL signer is banned".into()));
        }
        Ok(())
    }
}

const BOT_KEY: &str = "bot-";
/// Half of the fingerprint of a bot's key: enough to know the key, and no way back to it.
const BOT_KEY_PART: usize = 32;

/// What a link names as the sign-in it ends with: the device's sign-in, for a token
/// from before sign-ins had an id the token itself, and for a bot its key.
fn link_sign_in(auth: &AuthUser) -> String {
    if auth.is_bot {
        return format!("{BOT_KEY}{}", auth.jti.chars().take(BOT_KEY_PART).collect::<String>());
    }
    match crate::state::RevocationStore::sign_in_of(&auth.jti) {
        Some(sign_in) => format!("{sign_in}.link"),
        None => auth.jti.clone(),
    }
}

// The response owns the private snapshot until the client finishes or drops
// the stream. Neither full downloads nor ranges allocate the whole file.
struct TemporaryFileStream {
    reader: tokio_util::io::ReaderStream<tokio::io::Take<tokio::fs::File>>,
    _temporary: tempfile::NamedTempFile,
}

/// Stream an upload body into a private temporary file, hashing as it goes.
/// Returns `None` the moment more than `max_bytes` arrive; dropping the
/// temporary removes the partial file. Otherwise returns the file and the
/// content etag (same value as `wabi_lore::etag_for_bytes`). `room` is asked while it
/// arrives. An archive does not go into the project itself, what is in it does.
async fn private_upload_source(
    body: axum::body::Body,
    max_bytes: u64,
    room: &mut LoreRoom,
    goes_in_as_it_is: bool,
) -> Result<Option<(tempfile::NamedTempFile, String)>> {
    use futures::StreamExt;
    use sha2::{Digest, Sha256};
    let temporary = tempfile::NamedTempFile::new()?;
    let mut writer = tokio::fs::File::from_std(temporary.as_file().try_clone()?);
    let mut hasher = Sha256::new();
    let mut written = 0u64;
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            // The transport-wide body limit (RequestBodyLimitLayer) surfaces as
            // a LengthLimitError on the stream; that is a size rejection, so it
            // stays 413 as it was before streaming, not a malformed request.
            Err(error) if super::incoming_file::stopped_at_the_ceiling(&error) => return Ok(None),
            Err(error) => {
                return Err(AppError::BadRequest(format!(
                    "Upload body could not be read: {error}"
                )))
            }
        };
        written = written.saturating_add(chunk.len() as u64);
        if written > max_bytes {
            return Ok(None);
        }
        if goes_in_as_it_is { room.count(chunk.len() as u64); }
        room.arrives(chunk.len() as u64).await?;
        hasher.update(&chunk);
        writer.write_all(&chunk).await?;
    }
    writer.flush().await?;
    Ok(Some((temporary, hex::encode(hasher.finalize()))))
}

/// How many bytes the sender says will come, 0 when nobody said. Asked of the header, because the
/// body was wrapped on its way here and does not know it any more.
fn announced(headers: &axum::http::HeaderMap) -> u64 {
    headers.get(axum::http::header::CONTENT_LENGTH)
        .and_then(|said| said.to_str().ok()?.parse().ok())
        .unwrap_or(0)
}

fn blob_too_large_response(max_bytes: u64) -> axum::response::Response {
    (
        axum::http::StatusCode::PAYLOAD_TOO_LARGE,
        Json(serde_json::json!({
            "error": format!("file exceeds lore blob limit of {} MB", max_bytes / 1024 / 1024),
            "type": "BlobTooLarge",
        })),
    )
        .into_response()
}
impl futures::Stream for TemporaryFileStream {
    type Item = std::io::Result<axum::body::Bytes>;
    fn poll_next(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        futures::Stream::poll_next(std::pin::Pin::new(&mut self.get_mut().reader), cx)
    }
}
fn snapshot_body(
    temporary: tempfile::NamedTempFile,
    file: tokio::fs::File,
    length: u64,
) -> axum::body::Body {
    axum::body::Body::from_stream(TemporaryFileStream {
        reader: tokio_util::io::ReaderStream::new(file.take(length)),
        _temporary: temporary,
    })
}

// ---------------------------------------------------------------------------
// Optimistic concurrency (ETag / If-Match)
// ---------------------------------------------------------------------------

/// Normalize an ETag header value for comparison: strips `W/`, surrounding
/// quotes, and whitespace. Empty string means "file must not exist".
fn normalize_etag_header(value: &str) -> String {
    value
        .trim()
        .trim_start_matches("W/")
        .trim_matches('"')
        .to_string()
}

/// Evaluate an `If-Match` precondition against the current head etag.
///
/// - `None` → no precondition, always Ok.
/// - `Some("")` → create-only: the file must NOT exist.
/// - `Some(etag)` / `Some("*")` → the file's current etag must match.
///
/// Returns the current etag on success, or a 409 response on stale/absent.
fn check_if_match(
    if_match: Option<&str>,
    current: Option<String>,
) -> std::result::Result<Option<String>, axum::response::Response> {
    let Some(raw) = if_match else {
        return Ok(current);
    };
    let expected = normalize_etag_header(raw);
    if expected.is_empty() {
        // Create-only: an existing file is a conflict.
        if current.is_some() {
            return Err(conflict_response(current));
        }
        return Ok(current);
    }
    if expected == "*" {
        // Any existing version is fine, but the file must exist.
        if current.is_none() {
            return Err(conflict_response(None));
        }
        return Ok(current);
    }
    match &current {
        Some(c) if normalize_etag_header(c) == expected => Ok(current),
        _ => Err(conflict_response(current)),
    }
}

/// 409 Conflict body for optimistic-concurrency failures. Carries the current
/// etag so clients can diff/rebase against it.
fn conflict_response(current_etag: Option<String>) -> axum::response::Response {
    (
        axum::http::StatusCode::CONFLICT,
        Json(serde_json::json!({
            "error": "file changed on the server since your last read; re-fetch and reapply",
            "type": "StaleEtag",
            "currentEtag": current_etag,
        })),
    )
        .into_response()
}

/// Persist a lore commit + per-file change-feed entry. Both are best-effort
/// at the HTTP layer (the lore write itself already succeeded) but failures
/// are logged and surfaced via `wdbRecorded` in the response — never silent.
#[derive(Default)]
struct LoreWdbOutcome {
    commit_recorded: bool,
    change_cursor: u64,
}

#[allow(clippy::too_many_arguments)]
async fn record_lore_commit_and_change(
    state: &AppState,
    channel_id: i64,
    repo_name: &str,
    revision_hash: &str,
    path: &str,
    action: &str,
    etag: Option<&str>,
    message: &str,
    user_id: i64,
) -> LoreWdbOutcome {
    let mut out = LoreWdbOutcome::default();
    if let Err(e) = state
        .wdb
        .lore_commit(channel_id, revision_hash, repo_name, path, message, user_id)
        .await
    {
        warn!(channel_id, path, error = %e, "failed to record LoreCommit event");
    } else {
        out.commit_recorded = true;
    }
    match state
        .wdb
        .lore_file_change(channel_id, path, action, etag, revision_hash, user_id)
        .await
    {
        Ok(seq) => out.change_cursor = seq,
        Err(e) => warn!(channel_id, path, error = %e, "failed to append lore_file_change"),
    }
    out
}

/// Whether the project's room was deleted. What changes in the project then is written down
/// nowhere: the delete erased that list, and nobody could read it.
fn its_room_was_deleted(state: &AppState, channel_id: i64) -> bool {
    use wabidb::projections::deleted_rooms;
    deleted_rooms::get(state.wdb.engine().projection_state(), &format!("ch_{channel_id:x}")).is_ok_and(|room| room.is_some())
}

/// Up to this many files each stand in the feed by name. More are one line, as a snapshot is:
/// each line is a write of its own.
const NAMED_IN_FEED: usize = 500;

/// Writes down a change of several files and tells the room. Lines that are there already are
/// left out: the server may have been ended in the middle of this. A line that cannot be read
/// counts as missing: nobody learns of the change from it, and a line too many does no harm.
async fn record_set(state: &AppState, lore: &wabi_lore::LoreService, channel_id: i64, repo_name: &str, set: wabi_lore::RecordedSet) -> u64 {
    if its_room_was_deleted(state, channel_id) {
        if let Err(error) = lore.end_set(channel_id) { warn!(channel_id, %error, "a finished Lore change could not be struck off"); }
        return 0;
    }
    let mut lines: Vec<(&str, &str, Option<&str>)> = set.files.iter().map(|(path, etag)| (path.as_str(), "upload", Some(etag.as_str())))
        .chain(set.removals.iter().map(|path| (path.as_str(), "delete", None))).collect();
    if lines.len() > NAMED_IN_FEED { lines = vec![("*snapshot", "snapshot", None)]; }
    let known: std::collections::HashSet<String> = match state.wdb.list_lore_file_changes(channel_id, 0).await {
        Ok(changes) => changes.into_iter().filter(|change| change.revision == set.revision).map(|change| change.path).collect(),
        Err(error) => { warn!(channel_id, %error, "the Lore change feed cannot be read"); return 0; }
    };
    let whole = if let [(path, ..)] = lines[..] { path } else { "*snapshot" };
    if let Err(error) = state.wdb.lore_commit(channel_id, &set.revision, repo_name, whole, &set.message, set.author_id).await {
        warn!(channel_id, %error, "failed to record LoreCommit event");
        return 0;
    }
    let mut cursor = 0;
    for (path, action, etag) in lines.into_iter().filter(|(path, ..)| !known.contains(*path)) {
        match state.wdb.lore_file_change(channel_id, path, action, etag, &set.revision, set.author_id).await {
            Ok(seq) => cursor = seq,
            // The note stays, so the next change tries the rest again.
            Err(error) => { warn!(channel_id, path, %error, "failed to append lore_file_change"); return 0; }
        }
    }
    if let Err(error) = lore.end_set(channel_id) { warn!(channel_id, %error, "a finished Lore change could not be struck off"); }
    emit_lore_file_changed(state, channel_id, serde_json::json!({
        "action": "snapshot", "path": whole, "revision": set.revision, "authorUserId": set.author_id,
        "pendingReview": set.branch.is_some(), "reviewBranch": set.branch, "cursor": cursor,
    })).await;
    cursor
}

/// Before a change: what was cut off before it, by a kill or by a commit that failed, is
/// brought to its end and written down under the name of the person who made it. Otherwise
/// this change would take it along. Also at the start of the server, so that nobody reads
/// files that are only half in.
pub(crate) async fn finish_earlier_changes(state: &AppState, lore: &wabi_lore::LoreService, channel_id: i64) {
    let repo_name = lore.get_repo(channel_id).await.map(|repo| repo.repo_name).unwrap_or_default();
    match lore.unrecorded_set(channel_id).await {
        Ok(Some(set)) => { record_set(state, lore, channel_id, &repo_name, set).await; }
        Ok(None) => {}
        Err(error) => warn!(channel_id, %error, "a Lore change of several files that was cut off cannot be settled yet"),
    }
    for (change, revision) in lore.finish_changes(channel_id).await {
        let action = match change.kind {
            wabi_lore::ChangeKind::Upload => "upload",
            wabi_lore::ChangeKind::Delete => "delete",
            wabi_lore::ChangeKind::Visit => continue,
        };
        // It may have been written down too, and only not struck off.
        let recorded = match state.wdb.list_lore_file_changes(channel_id, 0).await {
            Ok(changes) => changes,
            Err(error) => { warn!(channel_id, %error, "the Lore change feed cannot be read"); return; }
        };
        let known = recorded.iter().rev()
            .find(|known| known.path == change.path)
            .is_some_and(|known| known.action == action && known.etag == change.sha256 && (revision.is_empty() || known.revision == revision));
        if known || its_room_was_deleted(state, channel_id) {
            lore.end_change(channel_id, &change.id).await;
            continue;
        }
        let outcome = record_lore_commit_and_change(
            state, channel_id, &repo_name, &revision, &change.path, action, change.sha256.as_deref(), &change.message, change.author_id,
        ).await;
        if outcome.change_cursor == 0 { continue; }
        lore.end_change(channel_id, &change.id).await;
        emit_lore_file_changed(state, channel_id, serde_json::json!({
            "action": action, "path": change.path, "revision": revision, "authorUserId": change.author_id, "cursor": outcome.change_cursor,
        })).await;
    }
}

/// Broadcast `lore:file-changed` to the channel's socket room (wire id).
/// Follows the retention-reaper pattern (state.sio handle, fire-and-forget).
async fn emit_lore_file_changed(state: &AppState, channel_id: i64, payload: serde_json::Value) {
    state.lore_backups.note_change();
    let room = format!("ch_{:x}", channel_id);
    let io = state.socket_io();
    if let Some(io) = io {
        if let Err(e) = io.to(room).emit("lore:file-changed", &payload).await {
            warn!(channel_id, error = %e, "failed to emit lore:file-changed");
        }
    }
}

/// Workspace-role gates for Lore (L8).
/// Owner/Admin/Developer = full edit; Artist = asset-write only; Viewer = read-only.
async fn lore_role(state: &AppState, user_id: i64) -> Option<String> {
    let role = state
        .wdb
        .get_user_role("default-workspace", user_id as u64)
        .await
        .ok()
        .flatten();
    // A bot is never staff (`is_admin`, `has_role`): a stored Owner, Admin or
    // Moderator role must not give it every capability, lore.admin included,
    // or the bundle of a custom Lore role that reuses a staff id.
    if user_id > 0
        && state.is_bot_user(user_id as u64).await
        && role.as_deref().is_some_and(|r| {
            ["owner", "admin", "moderator"].iter().any(|staff| r.eq_ignore_ascii_case(staff))
        })
    {
        return None;
    }
    role
}

async fn can_edit_lore(state: &AppState, user_id: i64) -> bool {
    // Legacy gate preserved: commit OR manage-binding capability.
    can_lore(state, user_id, "lore.commit").await
        || can_lore(state, user_id, "lore.manage-binding").await
}

/// A guest changes nothing a Lore repo holds, whatever the default access or
/// the guest's role, unless "Guests may change files" is on (owner's answer 5).
/// Called first by every route that changes a repo: its files, branches, file
/// locks and settings, that it exists at all, and which chat rooms send to it.
fn refuse_guest_lore_file_change(state: &AppState, auth: &AuthUser) -> Result<()> {
    if auth.is_guest && !state.lore_roles.guest_file_changes_allowed() {
        return Err(AppError::Forbidden("Guests cannot change Lore files".into()));
    }
    Ok(())
}

/// Whether guests may change files here, so the app can leave out what the
/// server would refuse.
async fn guest_access(_auth: AuthUser, State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "guestFileChanges": state.lore_roles.guest_file_changes_allowed() }))
}

/// What the caller may do in Lore on this server, asked exactly as the routes ask
/// it, so the app offers what will not be refused for lack of a right. It speaks of
/// the caller alone: no role, no room, no repository and no default is named. A
/// right is not a room: a file, a mute or a room's own rule can still say no.
async fn my_access(auth: AuthUser, State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let mut capabilities = Vec::new();
    if refuse_guest_lore_file_change(&state, &auth).is_ok() {
        for capability in crate::lore_roles::ALL_CAPABILITIES {
            if can_lore(&state, auth.user_id, capability).await {
                capabilities.push(capability);
            }
        }
    }
    Json(serde_json::json!({ "capabilities": capabilities }))
}

async fn can_asset_write_lore(state: &AppState, user_id: i64) -> bool {
    can_lore(state, user_id, "lore.stage").await
}

/// Granular Lore capabilities (spec 2026-08-28 P1.2), resolved from the
/// user-defined role store (`<data_dir>/lore_roles.json`, GitHub-custom-
/// roles model). Resolution order:
///   1. server owner / admin (live `is_owner` / `is_admin`) → all caps.
///   2. stored workspace role id `owner` / `admin` → all caps (the
///      un-lockable base: these ids cannot be reduced below ALL).
///   3. stored role id found in the store → capability in its bundle.
///   4. roleless / unknown role id → default policy: `open` = every
///      capability except `lore.admin`, otherwise none (read access comes
///      from channel membership). `lore.admin` is never implied: it needs
///      a server owner/admin or a role that lists it. It gates other users'
///      connect tokens, which were for server admins only before it was
///      enforced, as well as repo delete and settings.
/// LoreWriteUser enforces connect-token scope independently of these role gates.
pub(crate) async fn can_lore(state: &AppState, user_id: i64, capability: &str) -> bool {
    use crate::lore_roles::ALL_CAPABILITIES;

    if state.is_owner(user_id).await || state.is_admin(user_id).await {
        return ALL_CAPABILITIES.contains(&capability);
    }
    let default_fallback = || {
        if state.lore_roles.default_policy_is_open() {
            capability != crate::lore_roles::CAP_ADMIN && ALL_CAPABILITIES.contains(&capability)
        } else {
            // "view" policy: read access only, which is implied by channel
            // membership and is not a capability.
            false
        }
    };
    match lore_role(state, user_id)
        .await
        .map(|r| r.to_ascii_lowercase())
    {
        Some(r) if r == "owner" || r == "admin" => ALL_CAPABILITIES.contains(&capability),
        Some(r) => match state.lore_roles.capabilities_for(Some(r.as_str())) {
            Some(bundle) => bundle.iter().any(|c| c == capability),
            None => default_fallback(),
        },
        None => default_fallback(),
    }
}

/// Rank rule for a Lore power used on another account (its connect token or
/// a repo it created): refused when that account holds a staff rank the
/// actor does not strictly outrank. Member-rank targets keep the plain
/// capability gate. An unknown rank counts as the owner's.
async fn lore_rank_refuses(state: &AppState, actor: i64, target: i64) -> bool {
    // A member's AI counts as its keeper.
    let target = match crate::member_ai::behind(state, target).await {
        Ok(ai) => ai.map_or(target, |ai| ai.keeper as i64),
        Err(_) => return !state.is_owner(actor).await,
    };
    target != actor
        && state.staff_rank(target).await.unwrap_or(3) > 0
        && !state.outranks(actor, target).await
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        // Repo management
        .route("/repos", axum::routing::post(create_repo))
        .route("/repos/import", axum::routing::post(import_repo))
        .route("/repos/{channel_id}/link", axum::routing::post(link_repo))
        .route(
            "/repos/{channel_id}",
            axum::routing::get(get_repo)
                .patch(update_repo)
                .delete(delete_repo),
        )
        .route(
            "/repos/{channel_id}/external",
            axum::routing::post(register_external_mirror),
        )
        .route(
            "/repos/{channel_id}/mirror/refresh",
            axum::routing::post(refresh_mirror_cache),
        )
        .route(
            "/repos/{channel_id}/snapshot",
            axum::routing::post(snapshot),
        )
        .route("/repos/{channel_id}/change-sets", axum::routing::post(change_set))
        // File operations
        .route("/repos/{channel_id}/files", axum::routing::get(list_files))
        .route(
            "/repos/{channel_id}/archive",
            axum::routing::get(repo_archive),
        )
        .route(
            "/repos/{channel_id}/files/{*path}",
            axum::routing::put(upload_file)
                .get(download_file)
                .delete(delete_file),
        )
        // Sync protocol: one-call manifest + cursor-ordered change feed
        .route(
            "/repos/{channel_id}/manifest",
            axum::routing::get(repo_manifest),
        )
        .route(
            "/repos/{channel_id}/changes",
            axum::routing::get(repo_changes),
        )
        // Server-minted external-tool connect tokens (W6b, real this time)
        .route(
            "/repos/{channel_id}/connect-tokens",
            axum::routing::post(mint_connect_token).get(list_connect_tokens),
        )
        .route(
            "/repos/{channel_id}/connect-tokens/{token_hash}",
            axum::routing::delete(revoke_connect_token),
        )
        // File sub-operations — action-first paths avoid {*path} wildcard conflicts
        .route(
            "/repos/{channel_id}/lock/{*path}",
            axum::routing::post(lock_file).delete(unlock_file),
        )
        .route(
            "/repos/{channel_id}/history/{*path}",
            axum::routing::get(file_level_history),
        )
        .route(
            "/repos/{channel_id}/diff/{*path}",
            axum::routing::get(file_diff),
        )
        // L7: signed download URL mint (AuthUser + membership at mint time)
        .route(
            "/repos/{channel_id}/signed-url",
            axum::routing::get(signed_download_url),
        )
        // Repo history
        .route(
            "/repos/{channel_id}/history",
            axum::routing::get(repo_history),
        )
        // Branch operations
        .route(
            "/repos/{channel_id}/branches",
            axum::routing::get(list_branches).post(create_branch),
        )
        .route(
            "/repos/{channel_id}/branches/{branch_name}/merge",
            axum::routing::post(merge_branch),
        )
        // Artist-friendly review flow (auto_branch_on_upload)
        .route(
            "/repos/{channel_id}/review/{branch_name}/approve",
            axum::routing::post(approve_review_branch),
        )
        .route(
            "/repos/{channel_id}/review/{branch_name}/reject",
            axum::routing::post(reject_review_branch),
        )
        // Chat-channel → repo bindings
        .route(
            "/binding/{channel_id}",
            axum::routing::get(get_binding)
                .put(set_binding)
                .delete(delete_binding),
        )
        // Promote from chat
        .route(
            "/promote/from-message",
            axum::routing::post(promote_from_message),
        )
        .route(
            "/promotes/{message_id}",
            axum::routing::get(promotes_for_message),
        )
        // Health
        .route("/guest-access", axum::routing::get(guest_access))
        .route("/my-access", axum::routing::get(my_access))
        .route("/health", axum::routing::get(health_check))
        // Call recording upload (auto-resolves the configured Recordings channel)
        .route("/recordings", axum::routing::get(recordings_room).post(upload_recording))
        // The Git backup, for the owner of the server
        .merge(super::lore_backup::routes())
        .with_state(state)
}

/// Whether the caller may read this repository now. A Lore program may run for two
/// minutes and packing a project takes as long as it is big, so the membership
/// gate and the sign-in are held for this question only: bans, sign-outs and role
/// changes wait for them. Ask before the work, and again before its result leaves.
async fn may_read(state: &AppState, auth: &AuthUser, channel_id: i64) -> Result<()> {
    let _admission = crate::channel_access::admit_mutation(state, auth).await?;
    super::lore_auth::validate_current_capability(state, auth, channel_id, false).await?;
    ensure_channel_member(state, channel_id, auth.user_id).await
}

/// One change in Lore after the other. The Lore service has room for one at a time
/// anyway. A change waits here, holding nothing, and its rights are asked when it is
/// its turn: what was sent before a ban and only waited is refused.
static CHANGES: std::sync::LazyLock<Arc<tokio::sync::Mutex<()>>> = std::sync::LazyLock::new(Default::default);

/// The changes of one account wait here for each other, so that only one of them stands in
/// `CHANGES`. Somebody who sends many at once waits behind themselves, not in front of others.
static CHANGES_OF_ONE: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<i64, std::sync::Weak<tokio::sync::Mutex<()>>>>> =
    std::sync::LazyLock::new(Default::default);

type Turn = tokio::sync::OwnedMutexGuard<()>;

async fn turn_to_change(user_id: i64) -> (Turn, Turn) {
    let own = {
        let mut queues = CHANGES_OF_ONE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        queues.retain(|_, queue| queue.strong_count() > 0);
        match queues.get(&user_id).and_then(std::sync::Weak::upgrade) {
            Some(queue) => queue,
            None => {
                let queue = Arc::default();
                queues.insert(user_id, Arc::downgrade(&queue));
                queue
            }
        }
    };
    let own = own.lock_owned().await;
    let turn = CHANGES.clone().lock_owned().await;
    if STOPPING.load(std::sync::atomic::Ordering::SeqCst) {
        // It would be cut off in the middle. Its caller is cut off, and tries again.
        drop((turn, own));
        return std::future::pending().await;
    }
    (turn, own)
}

/// What one account may do at a time of a kind. Who has too much running waits here behind
/// themselves and holds nothing that others need.
type OfOne = std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<i64, std::sync::Weak<tokio::sync::Semaphore>>>>;
/// Whatever reads through the Lore service. It has room for one at a time, in the order they
/// came, so everything one person asked for at once stood in front of the others' changes.
static READS: OfOne = std::sync::LazyLock::new(Default::default);
/// Downloads by a signed link, counted for who made the link: whoever has it uses up no place
/// of theirs above.
static LINKS: OfOne = std::sync::LazyLock::new(Default::default);
/// Uploads, from before the file arrives until it is in the project: each lies in the folder
/// for temporary files meanwhile. One can arrive while the other is stored.
static UPLOADS: OfOne = std::sync::LazyLock::new(Default::default);
const AT_A_TIME: usize = 2;

/// Wait for one of the account's two places. Ask for the rights afterwards: they may have
/// ended meanwhile.
async fn place(state: &AppState, kind: &OfOne, user_id: i64, time: &Waiting) -> tokio::sync::OwnedSemaphorePermit {
    let places = {
        let mut accounts = kind.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        accounts.retain(|_, places| places.strong_count() > 0);
        accounts.get(&user_id).and_then(std::sync::Weak::upgrade).unwrap_or_else(|| {
            let places = Arc::new(tokio::sync::Semaphore::new(AT_A_TIME));
            accounts.insert(user_id, Arc::downgrade(&places));
            places
        })
    };
    // Nothing was begun yet, so a live backup does not wait for this. The time that the backup
    // takes when it is this one's turn is not the sender's either.
    state.instance_operations.body_wait().until(turn(places, time), || time.0.give(time.0.step * 10)).await
}

async fn turn(places: Arc<tokio::sync::Semaphore>, time: &Waiting) -> tokio::sync::OwnedSemaphorePermit {
    time.stopped(places.acquire_owned()).await.expect("never closed")
}

/// The time this request has. It does not run while the request waits for others or while
/// Lore works for it: every Lore program has a limit of its own.
#[derive(Clone)]
struct Waiting(crate::app_router::TimeLimit);

impl Waiting {
    /// `others` takes as long as it takes, and afterwards the request has its whole time again.
    async fn stopped<F: std::future::Future>(&self, others: F) -> F::Output {
        let mut others = std::pin::pin!(others);
        loop {
            self.0.give(self.0.step);
            if let Ok(done) = tokio::time::timeout((self.0.step / 4).max(std::time::Duration::from_millis(100)), &mut others).await {
                self.0.give(self.0.step);
                return done;
            }
        }
    }
}

impl<S: Send + Sync> axum::extract::FromRequestParts<S> for Waiting {
    type Rejection = std::convert::Infallible;
    async fn from_request_parts(parts: &mut axum::http::request::Parts, _: &S) -> std::result::Result<Self, Self::Rejection> {
        Ok(Self(parts.extensions.get().cloned().unwrap_or_else(|| crate::app_router::TimeLimit::start(crate::app_router::api_time_limit()))))
    }
}

/// The server stops: no other change begins.
static STOPPING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// How long a stop waits for the change that runs. A program stopped halfway can leave a
/// file in the project that no list of changes knows.
const LAST_CHANGE_AT_MOST: std::time::Duration = std::time::Duration::from_secs(60);

/// For the stop of the server: let the change that runs end, and begin no other.
pub(crate) async fn end_changes() {
    STOPPING.store(true, std::sync::atomic::Ordering::SeqCst);
    if CHANGES.try_lock().is_ok() {
        return;
    }
    tracing::info!("the stop waits for a Lore change that runs");
    if tokio::time::timeout(LAST_CHANGE_AT_MOST, CHANGES.lock()).await.is_err() {
        tracing::error!("a Lore change was cut off by the stop; look at that project's files and its list of changes");
    }
}

struct LoreChange {
    auth: AuthUser,
    time: Waiting,
    admission: crate::channel_access::ChannelMutationGuard,
    turn: (Turn, Turn),
}

/// What a change holds while its rights are asked.
struct Rights(Option<crate::channel_access::ChannelMutationGuard>);

impl Rights {
    /// Every right was asked and the slow part begins. It ends also when a ban comes
    /// now, like everything the server was already writing.
    fn let_go(&mut self) {
        self.0 = None;
    }
}

async fn admit_change(state: &AppState, auth: &AuthUser, time: &Waiting) -> Result<LoreChange> {
    // As in `place`: nothing was begun yet, so a live backup does not wait for this.
    let turn = state.instance_operations.body_wait().until(time.stopped(turn_to_change(auth.user_id)), || time.0.give(time.0.step * 10)).await;
    Ok(LoreChange { auth: auth.clone(), time: time.clone(), admission: crate::channel_access::admit_mutation(state, auth).await?, turn })
}

impl LoreChange {
    /// In a task of its own, so that a change is finished and written down also when
    /// the caller hangs up.
    async fn run<T, F, Fut>(self, state: &AppState, change: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(Rights) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = Result<T>> + Send + 'static,
    {
        let Self { auth, time, admission, turn } = self;
        let made = time
            .stopped(state.instance_operations.spawn(async move {
                let _turn = turn;
                change(Rights(Some(admission))).await
            }))
            .await
            .map_err(|_| AppError::Internal("Lore change task failed".into()))??;
        state.lore_backups.note_change();
        // Made and written down. Somebody who was banned or signed out meanwhile hears nothing more.
        drop(crate::channel_access::admit_mutation(state, &auth).await?);
        Ok(made)
    }
}

pub(super) async fn ensure_channel_member(state: &AppState, channel_id: i64, user_id: i64) -> Result<()> {
    let ch_str = format!("ch_{:x}", channel_id);
    crate::auth_extractor::ensure_active_principal(state, user_id).await?;
    crate::channel_access::require_access(state, user_id, &ch_str).await?;
    let members = state.wdb.list_channel_members(&ch_str).await?;
    if !members.iter().any(|m| m.user_id == user_id as u64) {
        return Err(AppError::Forbidden(format!(
            "User {user_id} is not a member of channel {channel_id}"
        )));
    }
    Ok(())
}

/// Letting go of a lock: the strict member check plus
/// channel_access::require_participation, so channel timeouts and the rules
/// acknowledgement stop Lore writes too. It changes nothing in the repository,
/// so in an Announcement channel the Lore role alone decides. Everything else
/// uses ensure_channel_contributor.
/// Reads keep ensure_channel_member, so a timed-out member can still read.
async fn ensure_channel_participant(state: &AppState, channel_id: i64, user_id: i64) -> Result<()> {
    let ch_str = format!("ch_{:x}", channel_id);
    crate::auth_extractor::ensure_active_principal(state, user_id).await?;
    crate::channel_access::require_participation(state, user_id, &ch_str).await?;
    require_listed_member(state, channel_id, &ch_str, user_id).await
}

/// Adding, changing or removing content: `ensure_channel_participant`, and in
/// an Announcement channel only a moderator, an admin or the owner, whatever
/// Lore role the caller holds (answer 14). Removing is here too: a repository
/// holds everybody's files, and a delete commits a message others read.
async fn ensure_channel_contributor(state: &AppState, channel_id: i64, auth: &AuthUser) -> Result<()> {
    let ch_str = format!("ch_{:x}", channel_id);
    crate::auth_extractor::ensure_active_principal(state, auth.user_id).await?;
    let channel = crate::channel_access::require_contribution(state, auth.user_id, auth.is_bot, &ch_str).await?;
    // In a private chat a bot changes nothing its people did not let it change.
    crate::api::conversation_bots::admit_write(state, auth.user_id, &channel, "lore_write").await?;
    require_listed_member(state, channel_id, &ch_str, auth.user_id).await
}

/// `ensure_channel_contributor` for putting something in. What Lore keeps the
/// server can read, so in a private chat it follows the chat's own rules: nothing
/// while the chat is encrypted or waiting for it. Only chats made before September 2026 have an id Lore can name.
async fn ensure_channel_addition(state: &AppState, channel_id: i64, auth: &AuthUser) -> Result<()> {
    ensure_channel_contributor(state, channel_id, auth).await?;
    let ch_str = format!("ch_{:x}", channel_id);
    let channel = state.wdb.get_channel(&ch_str).await?
        .ok_or_else(|| AppError::NotFound("Channel not found".into()))?;
    if crate::channel_access::is_conversation(channel.channel_kind) {
        crate::api::e2ee::require_server_readable_text(state, &ch_str, auth.user_id, "Lore files")?;
    }
    Ok(())
}

async fn require_listed_member(state: &AppState, channel_id: i64, ch_str: &str, user_id: i64) -> Result<()> {
    let members = state.wdb.list_channel_members(ch_str).await?;
    if !members.iter().any(|m| m.user_id == user_id as u64) {
        return Err(AppError::Forbidden(format!(
            "User {user_id} is not a member of channel {channel_id}"
        )));
    }
    Ok(())
}

/// A repo name that is one plain URL path segment: `[A-Za-z0-9._-]`, not
/// empty, not `.` or `..`. Anything else could name the same repo as a
/// different string once the Lore server normalises the clone URL.
fn is_plain_repo_segment(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

async fn lore_service(state: &AppState) -> Result<Arc<wabi_lore::LoreService>> {
    state
        .lore_service
        .read()
        .await
        .clone()
        .ok_or_else(|| AppError::Internal("Lore addon not initialized".into()))
}

/// True when the channel's repo is a read-only external mirror.
async fn repo_read_only(lore: &Arc<wabi_lore::LoreService>, channel_id: i64) -> bool {
    match lore.get_repo(channel_id).await {
        Some(repo) => repo.read_only(),
        None => false,
    }
}

/// 501 response for write endpoints on read-only mirror repos.
fn mirror_read_only_response() -> axum::response::Response {
    (
        axum::http::StatusCode::NOT_IMPLEMENTED,
        Json(serde_json::json!({
            "error": "mirror repos are read-only via Wabi; browse upstream",
            "type": "MirrorReadOnly",
        })),
    )
        .into_response()
}

// -- Repo management --

async fn create_repo(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Json(payload): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            let channel_id = payload["channelId"].as_i64().unwrap_or(0);
            ensure_channel_addition(&state, channel_id, &auth).await?;
            // L8: repo management = Owner/Admin/Developer
            if !can_edit_lore(&state, auth.user_id).await {
                return Err(AppError::Forbidden(
                    "Lore repo operations require Owner/Admin/Developer role".into(),
                ));
            }
            let repo_name = payload["repoName"].as_str().unwrap_or("default");
            // Accept both casings — the frontend sends snake_case, which used to be
            // silently dropped here so the review-workflow toggle never applied on
            // repo creation (audit P0).
            let auto_branch = payload["autoBranchOnUpload"]
                .as_bool()
                .or_else(|| payload["auto_branch_on_upload"].as_bool())
                .unwrap_or(false);

            let lore = lore_service(&state).await?;
            // Creating over a repo that is already registered renames it,
            // takes it over and can turn review on. That is repo
            // administration, gated like PATCH.
            if let Some(existing) = lore.get_repo(channel_id).await {
                if !can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await {
                    return Err(AppError::Forbidden(
                        "Changing an existing Lore repo requires the lore.admin capability".into(),
                    ));
                }
                // Re-creating resets created_by to the caller: a takeover of
                // the creator's repo.
                let created_by = match state.wdb.lore_get_repo(channel_id).await? {
                    Some(record) => record.created_by,
                    None => existing.created_by,
                };
                if lore_rank_refuses(&state, auth.user_id, created_by).await {
                    return Err(AppError::Forbidden(
                        "Only a higher rank can take over a repo created by a member of your rank or above".into(),
                    ));
                }
            } else if lore.kept_tree_exists(channel_id)
                && !can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await
            {
                // A detached repo's files are still on disk and create_repo
                // would adopt them with their history (owner's answer 35).
                // Nothing records the old creator, so there is no rank check.
                return Err(AppError::Forbidden(
                    "Re-linking a detached Lore repo requires the lore.admin capability".into(),
                ));
            }
            rights.let_go();
            let repo = lore
                .create_repo(channel_id, auth.user_id, repo_name)
                .await?;

            if auto_branch {
                lore.set_auto_branch_on_upload(channel_id, true).await?;
            }

            state
                .wdb
                .lore_create_repo(channel_id, repo_name, &repo.lore_server_url, auth.user_id)
                .await?;

            info!(?repo.id, channel_id, repo_name, "Lore repo created via API");
            Ok(Json(serde_json::json!(repo)))
        })
        .await
}

/// Link an EXISTING Lore repo to a channel (clone, not create).
async fn link_repo(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
    Json(payload): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_addition(&state, channel_id, &auth).await?;
            // L8: repo management = Owner/Admin/Developer
            if !can_edit_lore(&state, auth.user_id).await {
                return Err(AppError::Forbidden(
                    "Lore repo operations require Owner/Admin/Developer role".into(),
                ));
            }
            let repo_name = payload["repoName"].as_str().unwrap_or("default");
            // The name goes into the clone URL as is. Only one plain path
            // segment is accepted, so no other spelling ("x/../secret",
            // "secret/", "%73ecret") can reach a repo the check below misses.
            if !is_plain_repo_segment(repo_name) {
                return Err(AppError::BadRequest(
                    "repoName must be one segment of letters, digits, '.', '_' or '-'".into(),
                ));
            }

            let lore = lore_service(&state).await?;
            // Linking over this channel's repo replaces it and resets
            // created_by to the caller, the same takeover as re-creating it.
            if let Some(existing) = lore.get_repo(channel_id).await {
                // Owner's answer 35: this takeover needs lore.admin, as
                // re-creating or importing over the repo does. Answered
                // before any clone or write.
                if !can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await {
                    return Err(AppError::Forbidden(
                        "Linking over an existing Lore repo requires the lore.admin capability"
                            .into(),
                    ));
                }
                let created_by = match state.wdb.lore_get_repo(channel_id).await? {
                    Some(record) => record.created_by,
                    None => existing.created_by,
                };
                if lore_rank_refuses(&state, auth.user_id, created_by).await {
                    return Err(AppError::Forbidden(
                        "Only a higher rank can take over a repo created by a member of your rank or above".into(),
                    ));
                }
            } else if lore.kept_tree_exists(channel_id)
                && !can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await
            {
                // Linking onto a detached repo's kept files clones over them
                // and takes them over (owner's answer 35). Answered before
                // any clone and before another channel's membership is read.
                return Err(AppError::Forbidden(
                    "Re-linking a detached Lore repo requires the lore.admin capability".into(),
                ));
            }
            // Embedded mode runs offline with no server to clone an existing repo from.
            if matches!(lore.mode(), wabi_lore::LoreMode::Embedded) {
                return Err(AppError::BadRequest(
                    "linking an existing lore repo requires sidecar or remote mode".into(),
                ));
            }
            // A name bound to another channel clones that channel's repo, so
            // the caller must be able to access that channel too. Names are
            // compared case-insensitively in case the Lore server folds case.
            let unbound_refusal = || {
                AppError::Forbidden(
                    "linking an unbound Lore repo requires the lore.admin capability".into(),
                )
            };
            let mut bound = false;
            for other in lore.list_repos().await {
                // The name of a mirror is chosen freely and says nothing about who
                // holds a project of that name on the Lore server.
                if other.read_only() || !other.repo_name.eq_ignore_ascii_case(repo_name) {
                    continue;
                }
                bound = true;
                if other.channel_id == channel_id {
                    continue;
                }
                let other_ch = format!("ch_{:x}", other.channel_id);
                if state.wdb.get_channel(&other_ch).await?.is_none() {
                    // The channel was deleted and its binding left behind.
                    // No member can vouch for its history any more, so only
                    // the server owner or an admin may pick it up.
                    if !(state.is_owner(auth.user_id).await
                        || state.is_admin(auth.user_id).await)
                    {
                        return Err(AppError::Forbidden(
                            "repo is bound to a deleted channel; only an admin can re-link it"
                                .into(),
                        ));
                    }
                    continue;
                }
                if ensure_channel_member(&state, other.channel_id, auth.user_id).await.is_err() {
                    warn!(
                        channel_id,
                        bound_channel_id = other.channel_id,
                        user_id = auth.user_id,
                        "refused to link a Lore repo bound to a channel the caller cannot access"
                    );
                    // Answer as this caller would be answered for a name
                    // nobody holds, so the refusal does not confirm that a
                    // channel they cannot see has a repo under this name.
                    if can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await {
                        // A missing repo fails the clone: an internal error.
                        return Err(AppError::Anyhow(anyhow::anyhow!(
                            "lore clone refused: repo is bound to an inaccessible channel"
                        )));
                    }
                    return Err(unbound_refusal());
                }
            }
            // A detached or never-bound name may still hold another
            // channel's history on the Lore server, and nothing records whose
            // it was. Linking it is repo administration.
            if !bound && !can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await {
                return Err(unbound_refusal());
            }
            rights.let_go();
            let repo = lore.link_repo(channel_id, auth.user_id, repo_name).await?;

            state
                .wdb
                .lore_create_repo(channel_id, repo_name, &repo.lore_server_url, auth.user_id)
                .await?;

            info!(?repo.id, channel_id, repo_name, "Existing Lore repo linked via API");
            Ok(Json(serde_json::json!(repo)))
        })
        .await
}

async fn get_repo(
    State(state): State<Arc<AppState>>,
    LoreReadUser(auth): LoreReadUser,
    Path(channel_id): Path<i64>,
) -> Result<Json<serde_json::Value>> {
    let _admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, false).await?;
    ensure_channel_member(&state, channel_id, auth.user_id).await?;
    let lore = lore_service(&state).await?;
    match lore.get_repo(channel_id).await {
        Some(repo) => Ok(Json(serde_json::json!(repo))),
        None => Err(AppError::NotFound("No Lore repo for this channel".into())),
    }
}

/// DELETE /repos/{channel_id}?mode=detach|delete
/// - `delete` (default): remove the working tree AND every byte — permanent.
/// - `detach`: unlink the channel binding only; files/history stay on disk
///   under the lore data dir so the space can be re-linked later.
///
/// The project of a room that was deleted is the owner's and the admins' to delete.
#[derive(Deserialize)]
struct DeleteRepoQuery {
    mode: Option<String>,
}

async fn delete_repo(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
    Query(query): Query<DeleteRepoQuery>,
) -> Result<Json<serde_json::Value>> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            let without_room = state.wdb.get_channel(&format!("ch_{channel_id:x}")).await?.is_none();
            if without_room && (state.is_owner(auth.user_id).await || state.is_admin(auth.user_id).await) {
                // The room was deleted and its project left behind. Nobody is a member there any
                // more, so whoever may link it again may also clear it away.
                crate::auth_extractor::ensure_active_principal(&state, auth.user_id).await?;
            } else {
                ensure_channel_contributor(&state, channel_id, &auth).await?;
            }
            if !can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await {
                return Err(AppError::Forbidden(
                    "Deleting a Lore repo requires the lore.admin capability".into(),
                ));
            }
            let lore = lore_service(&state).await?;
            // The service can hold a repo whose WabiDB binding failed to
            // persist; its creator still decides who may remove it.
            let created_by = match state.wdb.lore_get_repo(channel_id).await? {
                Some(record) => Some(record.created_by),
                None => lore.get_repo(channel_id).await.map(|repo| repo.created_by),
            };
            if without_room && created_by.is_none() {
                return Err(AppError::NotFound("No Lore repo for this channel".into()));
            }
            if let Some(created_by) = created_by {
                if lore_rank_refuses(&state, auth.user_id, created_by).await {
                    return Err(AppError::Forbidden(
                        "Only a higher rank can delete or detach a repo created by a member of your rank or above".into(),
                    ));
                }
            }

            rights.let_go();
            if query.mode.as_deref() == Some("detach") {
                // Drop the channel binding only. The orphaned tree remains on disk;
                // create_repo adopts an existing working tree, so re-linking the
                // same channel picks it back up with history intact. Bringing
                // the channel back through POST /repos, /link or /external
                // picks the kept tree up and needs lore.admin; the creator is
                // not recorded once a repo is detached.
                state.wdb.lore_delete_repo(channel_id, auth.user_id).await?;
                lore.detach_repo(channel_id).await;
                state.lore_backups.forget(channel_id);
                info!(channel_id, "Lore repo detached via API (working tree kept)");
                return Ok(Json(
                    serde_json::json!({ "status": "ok", "mode": "detached" }),
                ));
            }

            lore.delete_repo(channel_id).await?;

            state.wdb.lore_delete_repo(channel_id, auth.user_id).await?;
            state.lore_backups.forget(channel_id);

            info!(channel_id, "Lore repo deleted via API");
            Ok(Json(
                serde_json::json!({ "status": "ok", "mode": "deleted" }),
            ))
        })
        .await
}

/// PATCH /repos/{channel_id} — update per-repo settings.
#[derive(Deserialize)]
struct UpdateRepoPayload {
    auto_branch_on_upload: Option<bool>,
}

async fn update_repo(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
    Json(payload): Json<UpdateRepoPayload>,
) -> Result<Json<serde_json::Value>> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_contributor(&state, channel_id, &auth).await?;
            if !can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await {
                return Err(AppError::Forbidden(
                    "Changing Lore repo settings requires the lore.admin capability".into(),
                ));
            }
            let lore = lore_service(&state).await?;
            rights.let_go();
            if let Some(enabled) = payload.auto_branch_on_upload {
                lore.set_auto_branch_on_upload(channel_id, enabled).await?;
            }
            let repo = lore
                .get_repo(channel_id)
                .await
                .ok_or_else(|| AppError::NotFound("No Lore repo for this channel".into()))?;
            Ok(Json(serde_json::json!(repo)))
        })
        .await
}

// ---------------------------------------------------------------------------
// Channel Lore bindings — chat-channel → repo path "pipe" (spec 2026-08-28 P1.1)
// ---------------------------------------------------------------------------

const LORE_BINDING_MODES: [&str; 4] = ["none", "direct", "stage", "hybrid"];

fn now_micros() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0)
}

/// GET /binding/{channel_id} — the channel's binding, or `{ "binding": null }`.
async fn get_binding(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<i64>,
) -> Result<Json<serde_json::Value>> {
    let _admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    ensure_channel_member(&state, channel_id, auth.user_id).await?;
    let mut binding = state.wdb.lore_get_binding(channel_id).await?;
    // The repository may belong to another room, one the caller may not open.
    if let Some(repo) = binding.as_ref().map(|binding| binding.repo_channel_id) {
        if closed_repo(&state, &auth, repo).await {
            binding = None;
        }
    }
    Ok(Json(serde_json::json!({ "binding": binding })))
}

/// PUT /binding/{channel_id} — create or replace the channel's binding.
#[derive(Deserialize)]
struct SetBindingPayload {
    repo_channel_id: i64,
    path: String,
    branch: Option<String>,
    mode: String,
    #[serde(default)]
    allowed_types: Vec<String>,
    #[serde(default)]
    auto_stage: bool,
}

async fn set_binding(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<i64>,
    Json(payload): Json<SetBindingPayload>,
) -> Result<Json<serde_json::Value>> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            ensure_channel_addition(&state, channel_id, &auth).await?;
            if !can_lore(&state, auth.user_id, "lore.manage-binding").await {
                return Err(AppError::Forbidden(
                    "Managing Lore bindings requires the lore.manage-binding capability".into(),
                ));
            }
            let mode = payload.mode.to_lowercase();
            if !LORE_BINDING_MODES.contains(&mode.as_str()) {
                return Err(AppError::BadRequest(format!(
                    "Invalid binding mode '{}': expected one of none|direct|stage|hybrid",
                    payload.mode
                )));
            }
            let path = payload.path.trim().to_string();
            if !path.starts_with('/') || path.contains("..") {
                return Err(AppError::BadRequest(
            "Binding path must be absolute within the repo (start with '/') and contain no '..'"
                .into(),
        ));
            }
            // The target repo must actually be registered (and the setter must be able to see it).
            ensure_channel_member(&state, payload.repo_channel_id, auth.user_id).await?;
            if state
                .wdb
                .lore_get_repo(payload.repo_channel_id)
                .await?
                .is_none()
            {
                return Err(AppError::NotFound(format!(
                    "Channel {} has no Lore repo to bind to",
                    payload.repo_channel_id
                )));
            }

            let record = wabidb::projections::lore::LoreBindingRecord {
                channel_id,
                repo_channel_id: payload.repo_channel_id,
                path,
                branch: payload.branch.unwrap_or_else(|| "main".into()),
                mode,
                allowed_types: payload.allowed_types,
                auto_stage: payload.auto_stage,
                updated_by: auth.user_id,
                updated_at_micros: now_micros(),
            };
            state.wdb.lore_set_binding(&record).await?;
            info!(
                channel_id,
                repo_channel_id = record.repo_channel_id,
                "Lore binding set via API"
            );
            Ok(Json(serde_json::json!(record)))
        })
        .await
}

/// DELETE /binding/{channel_id}
async fn delete_binding(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<i64>,
) -> Result<Json<serde_json::Value>> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            ensure_channel_contributor(&state, channel_id, &auth).await?;
            if !can_lore(&state, auth.user_id, "lore.manage-binding").await {
                return Err(AppError::Forbidden(
                    "Managing Lore bindings requires the lore.manage-binding capability".into(),
                ));
            }
            if state.wdb.lore_get_binding(channel_id).await?.is_none() {
                return Err(AppError::NotFound(
                    "No Lore binding for this channel".into(),
                ));
            }
            state
                .wdb
                .lore_remove_binding(channel_id, auth.user_id)
                .await?;
            info!(channel_id, "Lore binding removed via API");
            Ok(Json(serde_json::json!({ "status": "ok" })))
        })
        .await
}

// ---------------------------------------------------------------------------
// Promote from chat (spec 2026-08-28 P1.3)
// ---------------------------------------------------------------------------

/// MIME-group → common extensions, for `allowed_types` entries like `image/*`.
fn mime_group_extensions(group: &str) -> &'static [&'static str] {
    match group {
        "image" => &[
            "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "tiff",
        ],
        "video" => &["mp4", "webm", "mov", "mkv", "avi"],
        "audio" => &["mp3", "wav", "ogg", "flac", "aac", "m4a"],
        "text" => &["txt", "md", "json", "csv", "xml", "yml", "yaml"],
        _ => &[],
    }
}

/// True when `file_name`'s extension matches the binding's allowed-types list.
/// Empty list = everything allowed. Entries may be `group/*`, `.ext`, or `ext`.
fn attachment_allowed(file_name: &str, allowed: &[String]) -> bool {
    if allowed.is_empty() {
        return true;
    }
    let ext = file_name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    allowed.iter().any(|entry| {
        let entry = entry.trim().to_ascii_lowercase();
        if let Some(group) = entry.strip_suffix("/*") {
            return mime_group_extensions(group).contains(&ext.as_str());
        }
        let wanted = entry.strip_prefix('.').unwrap_or(&entry);
        !ext.is_empty() && ext == wanted
    })
}

/// POST /promote/from-message — promote a chat attachment into a Lore repo.
#[derive(Deserialize)]
struct PromoteFromMessagePayload {
    message_id: String,
    /// The attachment's `file_url` as it appears on the message.
    file_url: String,
    /// Overrides when the channel has no binding (or to deviate from it).
    #[serde(default)]
    repo_channel_id: Option<i64>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    branch: Option<String>,
    /// "direct" | "stage" — overrides the binding mode for this promote.
    #[serde(default)]
    mode: Option<String>,
    /// Set to "overwrite" to confirm a collision prompt (new revision).
    #[serde(default)]
    collision: Option<String>,
}

/// Repo-relative path for a promoted attachment. Bindings store their path
/// with a leading "/" (set_binding requires it), but the engine's
/// `sanitize_repo_path` rejects absolute paths, so the slash is stripped here,
/// the single place the target path is built.
fn promote_target_path(base_path: &str, file_name: &str) -> Result<String> {
    let name = file_name.replace(['/', '\\', '\0'], "_");
    let base = base_path.trim_matches('/');
    let target = if base.is_empty() {
        name
    } else {
        format!("{base}/{name}")
    };
    if target.contains("..") {
        return Err(AppError::BadRequest("Invalid target path".into()));
    }
    Ok(target)
}

async fn promote_from_message(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Json(payload): Json<PromoteFromMessagePayload>,
) -> Result<Json<serde_json::Value>> {
    // A promote posts a chat announcement as the caller. Bots post only
    // through the bot send route, where the trigger rule and audit apply.
    if auth.is_bot {
        return Err(AppError::Forbidden(
            "Bots cannot promote chat attachments; use the Lore file API".into(),
        ));
    }
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    let operation_state = state.clone();
    admission.run(&operation_state, move |mut rights| async move {
    let message = state
        .wdb
        .get_message_typed(&payload.message_id)
        .await?
        // A removed message stays readable by id until compaction.
        .filter(|m| !m.is_deleted)
        .ok_or_else(|| AppError::NotFound(format!("Message {} not found", payload.message_id)))?;
    // The answer below names the chat. Someone outside a DM or group, or to whom
    // the room is a secret, hears what they would hear for a message that does not exist.
    if crate::channel_access::room_hidden_from(&state, auth.user_id, &message.channel_id).await? {
        return Err(AppError::NotFound(format!("Message {} not found", payload.message_id)));
    }
    // Channel ids are "ch_{seq:x}" strings; lore addressing is numeric.
    let channel_id: i64 = message
        .channel_id
        .strip_prefix("ch_")
        .and_then(|h| i64::from_str_radix(h, 16).ok())
        .ok_or_else(|| {
            AppError::BadRequest(format!(
                "Message channel {} is not Lore-bindable",
                message.channel_id
            ))
        })?;
    ensure_channel_member(&state, channel_id, auth.user_id).await?;
    // The announcement is posted as the caller, so a timeout, a channel mute
    // or pending rules acknowledgement in the origin channel refuses the promote.
    crate::channel_access::require_chat_participation(&state, auth.user_id, &message.channel_id)
        .await?;
    {
        // A promotion writes a durable chat announcement after committing to
        // Lore. Reject up front so a Live room never reports a failed request
        // after the external promotion has already succeeded.
        let _retention_guard = state.retention_policy_lock.read().await;
        if state.wdb.room_is_live(&message.channel_id)? {
            return Err(AppError::BadRequest(
                "Lore promotion is unavailable in Live rooms because it stores a chat announcement"
                    .into(),
            ));
        }
    }

    let attachment = message
        .files
        .iter()
        .find(|f| f.file_url == payload.file_url)
        .ok_or_else(|| {
            AppError::NotFound(format!(
                "Message {} has no attachment {}",
                payload.message_id, payload.file_url
            ))
        })?;

    let mut binding = state.wdb.lore_get_binding(channel_id).await?;
    if let Some(repo) = binding.as_ref().map(|binding| binding.repo_channel_id) {
        // As `get_binding`: they are not told of this link.
        if closed_repo(&state, &auth, repo).await { binding = None; }
    }
    let repo_channel_id = payload
        .repo_channel_id
        .or_else(|| binding.as_ref().map(|b| b.repo_channel_id))
        .ok_or_else(|| {
            AppError::BadRequest(
                "This channel has no Lore binding; provide repo_channel_id/path/branch explicitly"
                    .into(),
            )
        })?;
    // The capability checks below are global; membership of the *target* repo
    // channel is what scopes a promote to repos the caller may write to.
    ensure_channel_addition(&state, repo_channel_id, &auth).await?;
    let base_path = payload
        .path
        .clone()
        .or_else(|| binding.as_ref().map(|b| b.path.clone()))
        .unwrap_or_else(|| "/".into());
    let target_path = promote_target_path(&base_path, &attachment.file_name)?;
    // Stored records, citations and responses keep the "/"-rooted form; only
    // the engine call takes the repo-relative `target_path`.
    let display_path = format!("/{target_path}");
    let branch = payload
        .branch
        .clone()
        .or_else(|| binding.as_ref().map(|b| b.branch.clone()))
        .unwrap_or_else(|| "main".into());

    // Capability + binding type gate (mode "none" allows only explicit promotes,
    // which this always is — the context-menu action — so "none" never blocks here).
    let can_commit = can_lore(&state, auth.user_id, "lore.commit").await;
    let can_stage = can_lore(&state, auth.user_id, "lore.stage").await;
    if !can_commit && !can_stage {
        return Err(AppError::Forbidden(
            "Promoting to Lore requires the lore.stage or lore.commit capability".into(),
        ));
    }
    if let Some(b) = &binding {
        if !attachment_allowed(&attachment.file_name, &b.allowed_types) {
            return Err(AppError::BadRequest(format!(
                "This channel's Lore binding only accepts [{}]; '{}' was not promoted",
                b.allowed_types.join(", "),
                attachment.file_name
            )));
        }
    }

    // Resolve mode: explicit override > binding mode; anything that would commit
    // directly is downgraded to stage when the caller lacks lore.commit.
    let mode = payload
        .mode
        .as_deref()
        .map(str::to_lowercase)
        .or_else(|| binding.as_ref().map(|b| b.mode.clone()))
        .unwrap_or_else(|| "direct".into());
    let mode = match mode.as_str() {
        "stage" => "stage".to_string(),
        // A direct commit needs lore.commit whatever the request or the
        // binding asks for; without it the promote is staged for review.
        _ if !can_commit => "stage".to_string(),
        _ => "direct".to_string(),
    };

    let lore = lore_service(&state).await?;
    if repo_read_only(&lore, repo_channel_id).await {
        return Err(AppError::Forbidden(
            "Target repo is a read-only mirror".into(),
        ));
    }

    // Collision guard (spec D2): the engine's upload_file overwrites silently,
    // so we check the working tree first and force an explicit choice.
    let rel = target_path.as_str();
    if payload.collision.as_deref() != Some("overwrite") {
        if let Some(tree) = lore.repo_working_tree(repo_channel_id).await {
            if tree.join(rel).exists() {
                return Ok(Json(serde_json::json!({
                    "collision": true,
                    "path": display_path,
                    "message_id": payload.message_id,
                    "file_url": payload.file_url,
                    "options": ["overwrite", "rename", "cancel"]
                })));
            }
        }
    }

    // Local bytes: /uploads/{filename} on disk.
    let filename = attachment
        .file_url
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_string();
    if filename.is_empty() || filename.contains("..") {
        return Err(AppError::BadRequest("Invalid attachment URL".into()));
    }
    // Revocation keeps the bytes on disk and only denies serving them; promote
    // honours the same denial `/uploads/{filename}` applies first.
    if filename.contains('/')
        || filename.contains('\\')
        || state.upload_registry.is_revoked(&filename).await
        || state.upload_registry.is_lost(&filename).await
    {
        return Err(AppError::NotFound(format!(
            "Attachment {} is no longer available",
            attachment.file_url
        )));
    }
    let uploads_dir = std::path::PathBuf::from(&state.config.uploads_dir);
    let local_path = uploads_dir.join(&filename);
    if !local_path.exists() {
        return Err(AppError::NotFound(format!(
            "Attachment bytes for {} are no longer on disk",
            attachment.file_url
        )));
    }

    // Provenance goes in the commit message: the lore engine has no KV metadata
    // and drops author_id (spike S1), so this string + the WabiDB promote event
    // are the durable record.
    let commit_message = format!(
        "Promoted from channel {} by user {}: {} (msg:{})",
        channel_id, auth.user_id, attachment.file_name, payload.message_id
    );

    // One service call performs create/switch/upload/switch-back under a single
    // io_gate hold and restores the branch that was current, even on error.
    let review_name = (mode == "stage").then(|| {
        format!(
            "chat/u{}-{}",
            auth.user_id,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
        )
    });
    rights.let_go();
    let mut room = LoreRoom::new(&lore);
    room.count(tokio::fs::metadata(&local_path).await?.len());
    room.still_fits().await?;
    finish_earlier_changes(&state, &lore, repo_channel_id).await;
    let sha256 = {
        let path = local_path.clone();
        tokio::task::spawn_blocking(move || wabi_lore::sha256_of(std::fs::File::open(path)?)).await
            .map_err(|_| AppError::Internal("Reading the attachment stopped".into()))??
    };
    let begun = wabi_lore::UnfinishedChange::new(wabi_lore::ChangeKind::Upload, &target_path, &commit_message, auth.user_id, Some(&sha256));
    let change = begun.id.clone();
    lore.begin_change(repo_channel_id, begun, Some(review_name.as_deref().unwrap_or(&branch))).await?;
    let result = lore
        .promote_file(
            repo_channel_id,
            local_path.to_str().unwrap_or_default(),
            &target_path,
            &commit_message,
            auth.user_id,
            &branch,
            review_name.as_deref(),
        )
        .await?;
    lore.change_is_in(repo_channel_id, &change, &result.revision.hash).await;
    let pending_review = result.pending_review;
    let review_branch = result.review_branch.clone();

    let record = wabidb::projections::lore::LorePromoteRecord {
        message_id: payload.message_id.clone(),
        channel_id,
        repo_channel_id,
        file_url: attachment.file_url.clone(),
        file_name: attachment.file_name.clone(),
        path: display_path.clone(),
        branch: review_branch.clone().unwrap_or_else(|| branch.clone()),
        mode: mode.clone(),
        revision_hash: result.revision.hash.clone(),
        pending_review,
        review_branch: review_branch.clone(),
        promoted_by: auth.user_id,
        timestamp_micros: now_micros(),
    };
    state.wdb.lore_record_promote(&record).await?;

    lore.end_change(repo_channel_id, &change).await;

    // Audit system message in the origin channel. `^c/` renders as a citation
    // chip with drift detection in the existing frontend.
    let short_rev = &result.revision.hash[..result.revision.hash.len().min(7)];
    let system_content = if pending_review {
        format!(
            "📋 Staged `{}` for review → ^c{} (branch {}, rev {})",
            attachment.file_name,
            display_path,
            review_branch.clone().unwrap_or_default(),
            short_rev
        )
    } else {
        format!(
            "📦 Promoted `{}` → ^c{} (rev {})",
            attachment.file_name, display_path, short_rev
        )
    };
    // The rights were let go for the wait on Lore: a sign-out or a server ban since
    // then keeps the announcement out too.
    let still_admitted = crate::channel_access::admit_mutation(&state, &auth).await;
    let retention_guard = state.retention_policy_lock.read().await;
    // The check above ran before the wait on Lore. A ban or mute placed
    // meanwhile must still keep the announcement out: recheck under the
    // channel's publication gate, which eviction also takes. The commit has
    // landed, so a refusal here only skips the announcement.
    let publication = crate::channel_access::message_turn(&state, &message.channel_id).await;
    let may_post = still_admitted.is_ok()
        && crate::channel_access::require_chat_participation(&state, auth.user_id, &message.channel_id)
            .await
            .is_ok();
    let announcement_posted = may_post
        && !state.wdb.room_is_live(&message.channel_id)?
        && !crate::api::e2ee::room_blocks_server_content(
            &state,
            &message.channel_id,
        )?;
    if announcement_posted {
        state
            .wdb
            .send_message(
                &message.channel_id,
                auth.user_id as u64,
                &system_content,
                false,
                &[],
            )
            .await?;
    } else if !may_post {
        tracing::warn!(
            channel_id,
            user_id = auth.user_id,
            "Caller may no longer post in the origin channel; Lore chat announcement skipped"
        );
    } else {
        tracing::warn!(
            channel_id,
            "Live or encryption policy prevents a durable Lore chat announcement"
        );
    }
    drop(publication);
    drop(retention_guard);
    drop(still_admitted);

    info!(channel_id, repo_channel_id, path = %display_path, pending_review, "Attachment promoted to Lore from chat");
    Ok(Json(serde_json::json!({
        "revision": result.revision,
        "path": display_path,
        "branch": record.branch,
        "mode": mode,
        "pending_review": pending_review,
        "review_branch": review_branch,
        "file": result.file_info,
        "chat_announcement_posted": announcement_posted,
    })))
    }).await
}

/// Whether the repository's room is one the caller may not know of, or, for an AI account,
/// a human space or one its keeper cannot open.
async fn closed_repo(state: &AppState, auth: &AuthUser, repo_channel_id: i64) -> bool {
    let room = format!("ch_{repo_channel_id:x}");
    crate::channel_access::kept_room_hidden_from(state, auth.user_id, &room).await
        || auth.is_bot && (crate::ai_spaces::is_human_space_id(state, &room).await || crate::member_ai::room_id_is_closed(state, auth.user_id, &room).await)
}

/// GET /promotes/{message_id} — promote state for a message's attachments
/// (drives the committed/staged badge).
async fn promotes_for_message(
    State(state): State<Arc<AppState>>,
    auth: OptionalAuthUser,
    Path(message_id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    let Some(auth) = auth.0 else {
        return Err(AppError::Unauthorized("Authentication required".into()));
    };
    let _admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let promotes = state.wdb.lore_promotes_for_message(&message_id).await?;
    if let Some(first) = promotes.first() {
        // A message in a room that is a secret to them looks like one that was never kept.
        if crate::channel_access::room_hidden_from(&state, auth.user_id, &format!("ch_{:x}", first.channel_id)).await? {
            return Ok(Json(serde_json::json!({ "promotes": [] })));
        }
        ensure_channel_member(&state, first.channel_id, auth.user_id).await?;
    }
    // Nothing of a repository in a room they may not open.
    let mut shown = Vec::with_capacity(promotes.len());
    for promote in promotes {
        if !closed_repo(&state, &auth, promote.repo_channel_id).await { shown.push(promote); }
    }
    let mut promotes = shown;
    if auth.is_bot {
        // Nothing of a message hidden from an AI account.
        let mut open = Vec::with_capacity(promotes.len());
        for promote in promotes {
            let message = state.wdb.get_message_typed(&message_id).await?;
            let channel = state.wdb.get_channel(&format!("ch_{:x}", promote.channel_id)).await?;
            let (Some(message), Some(channel)) = (message, channel) else { continue };
            let cutoff = crate::channel_access::history_cutoff(&state, &auth, &channel).await?;
            if !crate::ai_spaces::is_hidden(cutoff, message.created_at_micros) {
                open.push(promote);
            }
        }
        promotes = open;
    }
    Ok(Json(serde_json::json!({ "promotes": promotes })))
}

/// POST /repos/{channel_id}/external — register a read-only external mirror.
/// Registers a pointer only; no bytes are cloned until the first read.
#[derive(Deserialize)]
struct ExternalMirrorPayload {
    upstream_url: String,
    name: String,
}

async fn register_external_mirror(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
    Json(payload): Json<ExternalMirrorPayload>,
) -> Result<Json<serde_json::Value>> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission.run(&operation_state, move |mut rights| async move {
    ensure_channel_addition(&state, channel_id, &auth).await?;
    if !can_edit_lore(&state, auth.user_id).await {
        return Err(AppError::Forbidden(
            "Lore repo operations require Owner/Admin/Developer role".into(),
        ));
    }
    let lore = lore_service(&state).await?;
    // A mirror over a detached repo's kept files rewrites their state file
    // and a later delete removes them (owner's answer 35). A live
    // registration is refused by the service, as before.
    if lore.get_repo(channel_id).await.is_none()
        && lore.kept_tree_exists(channel_id)
        && !can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await
    {
        return Err(AppError::Forbidden(
            "Re-linking a detached Lore repo requires the lore.admin capability".into(),
        ));
    }
    rights.let_go();
    let repo = lore
        .register_external_mirror(
            channel_id,
            auth.user_id,
            &payload.name,
            &payload.upstream_url,
        )
        .await?;

    state
        .wdb
        .lore_create_repo(
            channel_id,
            &payload.name,
            &repo.lore_server_url,
            auth.user_id,
        )
        .await?;

    info!(channel_id, upstream = %payload.upstream_url, "External mirror repo registered via API");
    Ok(Json(serde_json::json!(repo)))
    }).await
}

/// POST /repos/{channel_id}/mirror/refresh — invalidate the mirror fetch cache
/// so the next read re-fetches from upstream. Used as the webhook receiver.
async fn refresh_mirror_cache(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
) -> Result<Json<serde_json::Value>> {
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_addition(&state, channel_id, &auth).await?;
            if !can_edit_lore(&state, auth.user_id).await {
                return Err(AppError::Forbidden(
                    "Lore repo operations require Owner/Admin/Developer role".into(),
                ));
            }
            let lore = lore_service(&state).await?;
            rights.let_go();
            lore.refresh_mirror_cache(channel_id).await?;
            info!(channel_id, "Mirror cache refreshed via API/webhook");
            Ok(Json(
                serde_json::json!({ "status": "ok", "refreshed": true }),
            ))
        })
        .await
}

/// POST /repos/import — files-only git import into a new native Lore repo.
#[derive(Deserialize)]
struct ImportRepoPayload {
    channel_id: i64,
    upstream_url: String,
    name: String,
}

#[allow(dead_code)]
async fn _probe_import_sig(
    State(_s): State<Arc<AppState>>,
    _a: AuthUser,
    Json(_p): Json<ImportRepoPayload>,
) -> Result<axum::response::Response> {
    Ok(axum::response::Response::default())
}

/// Whether `caller` may import over the repo registered for `channel_id`
/// (owner's answer 35): Lore admin rights, and the rank rule against the
/// repo's creator. `Err` carries the 403 text.
async fn import_adoption_allowed(
    state: &AppState,
    caller: i64,
    channel_id: i64,
    service_created_by: i64,
) -> std::result::Result<(), String> {
    if !can_lore(state, caller, crate::lore_roles::CAP_ADMIN).await {
        return Err("Importing over an existing Lore repo requires the lore.admin capability".into());
    }
    // An unreadable record never widens access: refuse rather than guess.
    let created_by = match state.wdb.lore_get_repo(channel_id).await {
        Ok(Some(record)) => record.created_by,
        Ok(None) => service_created_by,
        Err(_) => return Err("Could not read the existing Lore repo's creator".into()),
    };
    if lore_rank_refuses(state, caller, created_by).await {
        return Err(
            "Only a higher rank can take over a repo created by a member of your rank or above".into(),
        );
    }
    Ok(())
}

async fn import_repo(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Json(payload): Json<ImportRepoPayload>,
) -> Result<axum::response::Response> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    let operation_state = state.clone();
    admission.run(&operation_state, move |mut rights| async move {
    ensure_channel_addition(&state, payload.channel_id, &auth).await?;
    if !can_edit_lore(&state, auth.user_id).await {
        return Err(AppError::Forbidden(
            "Lore repo operations require Owner/Admin/Developer role".into(),
        ));
    }
    let lore = lore_service(&state).await?;
    // Importing adopts this channel's empty repo and resets created_by to the
    // caller, the same takeover as re-creating it. Refused before any clone:
    // here to fail fast, and again by the service under its I/O gate, since a
    // create queued on that gate can register a repo after this check.
    if let Some(existing) = lore.get_repo(payload.channel_id).await {
        if let Err(reason) =
            import_adoption_allowed(&state, auth.user_id, payload.channel_id, existing.created_by).await
        {
            return Err(AppError::Forbidden(reason));
        }
    }
    let gate_state = state.clone();
    let caller = auth.user_id;
    let channel_id = payload.channel_id;
    rights.let_go();
    match lore
        .import_from_git(
            payload.channel_id,
            auth.user_id,
            &payload.name,
            &payload.upstream_url,
            move |existing| async move {
                import_adoption_allowed(&gate_state, caller, channel_id, existing.created_by).await
            },
        )
        .await
    {
        Ok(repo) => {
            state
                .wdb
                .lore_create_repo(
                    payload.channel_id,
                    &payload.name,
                    &repo.lore_server_url,
                    auth.user_id,
                )
                .await?;
            info!(channel_id = payload.channel_id, upstream = %payload.upstream_url, "Git repo imported via API");
            Ok(Json(serde_json::json!(repo)).into_response())
        }
        Err(wabi_lore::LoreImportError::RepoExists) => Ok((
            axum::http::StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "a Lore repo already exists for this channel" })),
        )
            .into_response()),
        Err(e @ wabi_lore::LoreImportError::TreeExists) => Ok((
            axum::http::StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response()),
        Err(wabi_lore::LoreImportError::CloneFailed(stderr)) => Ok((
            axum::http::StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": stderr })),
        )
            .into_response()),
        Err(wabi_lore::LoreImportError::Forbidden(reason)) => Err(AppError::Forbidden(reason)),
        Err(wabi_lore::LoreImportError::Other(e)) => Err(e.into()),
    }
    }).await
}

#[derive(Deserialize)]
struct SnapshotPayload {
    message: String,
}

async fn snapshot(
    State(state): State<Arc<AppState>>,
    LoreWriteUser(auth): LoreWriteUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
    Json(payload): Json<SnapshotPayload>,
) -> Result<axum::response::Response> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_addition(&state, channel_id, &auth).await?;
            // L8: commits = Owner/Admin/Developer
            if !can_edit_lore(&state, auth.user_id).await {
                return Err(AppError::Forbidden(
                    "Lore commits require Owner/Admin/Developer role".into(),
                ));
            }
            let lore = lore_service(&state).await?;
            if repo_read_only(&lore, channel_id).await {
                return Ok(mirror_read_only_response());
            }
            check_commit_message(&payload.message)?;
            rights.let_go();
            finish_earlier_changes(&state, &lore, channel_id).await;
            // The files lie in the project already. Their version is what comes.
            let mut room = LoreRoom::new(&lore);
            room.count_staged(lore.staged_bytes(channel_id).await?);
            room.still_fits().await?;
            let revision = lore
                .commit_staged(channel_id, &payload.message, auth.user_id)
                .await?;

            let mut wdb_recorded = false;
            let mut cursor = 0u64;
            if let Some(repo) = lore.get_repo(channel_id).await {
                let outcome = record_lore_commit_and_change(
                    &state,
                    channel_id,
                    &repo.repo_name,
                    &revision.hash,
                    "*snapshot",
                    "snapshot",
                    None,
                    &payload.message,
                    auth.user_id,
                )
                .await;
                wdb_recorded = outcome.commit_recorded;
                cursor = outcome.change_cursor;
            }

            emit_lore_file_changed(
                &state,
                channel_id,
                serde_json::json!({
                    "action": "snapshot",
                    "path": "*snapshot",
                    "revision": revision.hash,
                    "authorUserId": auth.user_id,
                    "cursor": cursor,
                }),
            )
            .await;

            Ok(Json(serde_json::json!({
                "revision": revision,
                "wdbRecorded": wdb_recorded,
                "cursor": cursor,
            }))
            .into_response())
        })
        .await
}

/// `change.json`, the first file in the archive of a change of several files.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ChangeSetHead {
    message: String,
    /// A review branch; without one the change goes to the project's own branch.
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    remove: Vec<String>,
    /// The etag a path must still have; an empty one: it must not exist.
    #[serde(default)]
    expect: std::collections::BTreeMap<String, String>,
}

const SET_FILES_AT_MOST: usize = 20_000;
/// Unpacked, together, as a multiple of what one file may have.
const SET_SIZES_AT_MOST: u64 = 4;

/// Unpacks the files into a private folder. `None`: a file, or all of them, are too large.
fn unpack_set(archive: std::fs::File, max_bytes: u64, room: &mut LoreRoom) -> Result<Option<(ChangeSetHead, tempfile::TempDir, Vec<wabi_lore::SetFile>)>> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    room.look_afresh();
    let bad = |what: String| AppError::BadRequest(format!("The change cannot be read: {what}"));
    let mut archive = zip::ZipArchive::new(archive).map_err(|error| bad(error.to_string()))?;
    if archive.len() > SET_FILES_AT_MOST { return Err(bad(format!("more than {SET_FILES_AT_MOST} files"))); }
    let mut head = String::new();
    {
        let first = archive.by_index(0).map_err(|error| bad(error.to_string()))?;
        if first.name().ok().as_deref() != Some("change.json") { return Err(bad("its first file is not change.json".into())); }
        first.take(16 << 20).read_to_string(&mut head).map_err(|error| bad(error.to_string()))?;
    }
    let head: ChangeSetHead = serde_json::from_str(&head).map_err(|error| bad(error.to_string()))?;
    let folder = tempfile::tempdir()?;
    let (mut files, mut together, mut buffer) = (Vec::new(), 0u64, vec![0u8; 64 * 1024]);
    for index in 1..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| bad(error.to_string()))?;
        if entry.is_dir() { continue; }
        // Files lie under `files/`, so none can be taken for the head.
        let name = entry.name().map_err(|error| bad(error.to_string()))?.into_owned();
        let path = name.strip_prefix("files/").ok_or_else(|| bad(format!("{name} is not under files/")))?.to_owned();
        let source = folder.path().join(index.to_string());
        let (mut out, mut hasher, mut size) = (std::fs::File::create(&source)?, Sha256::new(), 0u64);
        loop {
            let read = entry.read(&mut buffer).map_err(|error| bad(format!("{path}: {error}")))?;
            if read == 0 { break; }
            size += read as u64;
            together += read as u64;
            if size > max_bytes || together > max_bytes.saturating_mul(SET_SIZES_AT_MOST) { return Ok(None); }
            // This runs on a thread of its own, where waiting holds up nobody.
            room.count(read as u64);
            tokio::runtime::Handle::current().block_on(room.arrives(read as u64))?;
            hasher.update(&buffer[..read]);
            out.write_all(&buffer[..read])?;
        }
        files.push(wabi_lore::SetFile { path, source, sha256: hex::encode(hasher.finalize()) });
    }
    if files.is_empty() && head.remove.is_empty() { return Err(bad("it changes no file".into())); }
    Ok(Some((head, folder, files)))
}

/// What the caller must be allowed to do for this change. `None`: a read-only mirror.
async fn admit_change_set(state: &AppState, auth: &AuthUser, channel_id: i64, head: Option<&ChangeSetHead>) -> Result<Option<Arc<wabi_lore::LoreService>>> {
    refuse_guest_lore_file_change(state, auth)?;
    // Covers the files taken out too: it is the check of a deletion and more.
    ensure_channel_addition(state, channel_id, auth).await?;
    if !can_asset_write_lore(state, auth.user_id).await {
        return Err(AppError::Forbidden("Lore asset uploads require at least Artist role".into()));
    }
    // Without a review branch it is in at once, so it needs what a snapshot needs.
    if head.is_some_and(|head| head.branch.is_none()) && !can_edit_lore(state, auth.user_id).await {
        return Err(AppError::Forbidden("Lore commits require Owner/Admin/Developer role".into()));
    }
    let lore = lore_service(state).await?;
    Ok((!repo_read_only(&lore, channel_id).await).then_some(lore))
}

/// POST /repos/{channel_id}/change-sets — several files as one change, all of it or none. The
/// body is a zip: `change.json` first, then the files under `files/`.
async fn change_set(
    State(state): State<Arc<AppState>>,
    LoreWriteUser(auth): LoreWriteUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
    headers: axum::http::HeaderMap,
    body: axum::body::Body,
) -> Result<axum::response::Response> {
    let place = place(&state, &UPLOADS, auth.user_id, &time).await;
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    let precheck = {
        let (state, auth) = (state.clone(), auth.clone());
        admission.run(&operation_state, async move { admit_change_set(&state, &auth, channel_id, None).await }).await?
    };
    let Some(lore) = precheck else { return Ok(mirror_read_only_response()) };
    let max_bytes = lore.blob_max_size_bytes();
    let said = announced(&headers);
    if said > max_bytes { return Ok(blob_too_large_response(max_bytes)); }
    let mut room = LoreRoom::for_archive(&lore, said).await?;
    let Some((packed, _)) = private_upload_source(body, max_bytes, &mut room, false).await? else { return Ok(blob_too_large_response(max_bytes)) };
    // From here the sender only waits for this server and its disk.
    time.0.give(time.0.step * 20);
    let archive = packed.reopen()?;
    let (unpacked, room) = tokio::task::spawn_blocking(move || unpack_set(archive, max_bytes, &mut room).map(|unpacked| (unpacked, room)))
        .await.map_err(|_| AppError::Internal("Unpacking stopped".into()))??;
    drop(packed);
    let Some((head, folder, files)) = unpacked else { return Ok(blob_too_large_response(max_bytes)) };
    check_commit_message(&head.message)?;
    if head.branch.as_deref().is_some_and(|branch| !wabi_lore::is_review_branch(branch)) {
        return Err(AppError::BadRequest(format!("A review branch is called {}name, with letters, digits, - _ . in the name", wabi_lore::REVIEW_PREFIX)));
    }
    let mut seen = std::collections::HashSet::new();
    for path in files.iter().map(|file| &file.path).chain(&head.remove) {
        wabi_lore::validate_repo_path(path).map_err(|_| AppError::BadRequest(format!("Invalid repository file path: {path}")))?;
        if path.split('/').any(|part| matches!(part, "" | ".")) { return Err(AppError::BadRequest(format!("Write this path without empty parts: {path}"))); }
        if !seen.insert(path) { return Err(AppError::BadRequest(format!("{path} is in the change twice"))); }
    }
    for path in head.expect.keys() {
        wabi_lore::validate_repo_path(path).map_err(|_| AppError::BadRequest(format!("Invalid repository file path: {path}")))?;
    }

    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    admission
        .run(&operation_state, move |mut rights| async move {
            let (_place, _folder, room) = (place, folder, room);
            let Some(lore) = admit_change_set(&state, &auth, channel_id, Some(&head)).await? else { return Ok(mirror_read_only_response()) };
            room.still_fits().await?;
            rights.let_go();
            finish_earlier_changes(&state, &lore, channel_id).await;
            let expected = head.expect.into_iter().map(|(path, etag)| (path, normalize_etag_header(&etag))).collect();
            let (sent, removed, branch) = (files.len(), head.remove.len(), head.branch.clone());
            let made = lore.change_set(channel_id, wabi_lore::ChangeSet {
                files, removals: head.remove, expected, message: head.message, author_id: auth.user_id, branch: head.branch,
            }).await?;
            let mut cursor = 0;
            if !made.unchanged {
                let repo_name = lore.get_repo(channel_id).await.map(|repo| repo.repo_name).unwrap_or_default();
                if let Some(set) = lore.unrecorded_set(channel_id).await? {
                    cursor = record_set(&state, &lore, channel_id, &repo_name, set).await;
                }
            }
            Ok(Json(serde_json::json!({
                "revision": made.revision, "unchanged": made.unchanged, "files": sent, "removed": removed,
                "pendingReview": branch.is_some() && !made.unchanged, "reviewBranch": branch, "wdbRecorded": cursor != 0, "cursor": cursor,
            })).into_response())
        })
        .await
}

// -- File operations --

#[derive(Deserialize)]
struct ListFilesQuery {
    prefix: Option<String>,
}

async fn list_files(
    State(state): State<Arc<AppState>>,
    LoreReadUser(auth): LoreReadUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
    Query(query): Query<ListFilesQuery>,
) -> Result<Json<serde_json::Value>> {
    let _place = place(&state, &READS, auth.user_id, &time).await;
    may_read(&state, &auth, channel_id).await?;
    let lore = lore_service(&state).await?;
    let files = lore.list_files(channel_id, query.prefix.as_deref()).await?;
    may_read(&state, &auth, channel_id).await?;
    Ok(Json(serde_json::json!(files)))
}

/// Build the repo zip from the addon's visible listing. Unreadable or
/// escaping paths are skipped with a warn (an archive must never fail
/// wholesale because one file vanished mid-zip).
async fn build_repo_zip(
    lore: &wabi_lore::LoreService,
    channel_id: i64,
    files: &[wabi_lore::LoreFileInfo],
) -> Result<tempfile::NamedTempFile> {
    use std::sync::atomic::{AtomicBool, Ordering};
    struct CancelOnDrop(Arc<AtomicBool>);
    impl Drop for CancelOnDrop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }
    let cancellation = CancelOnDrop(Arc::new(AtomicBool::new(false)));
    let temporary = tempfile::NamedTempFile::new()?;
    let mut zip = zip::ZipWriter::new(temporary.as_file().try_clone()?);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for file in files {
        if file.status == "deleted" {
            continue;
        }
        if file.size > 0 { crate::upload_limits::require_room(temporary.path(), file.size).await?; }
        let mut source = match lore.open_content_file(channel_id, &file.path, None).await {
            Ok(source) => source,
            Err(error) => {
                warn!(path = %file.path, %error, "archive: unreadable file skipped");
                continue;
            }
        };
        let name = file.path.clone();
        let cancelled = cancellation.0.clone();
        zip = tokio::task::spawn_blocking(move || -> Result<_> {
            use std::io::{Read, Write};
            zip.start_file(name, options)
                .map_err(|e| AppError::Internal(format!("zip write failed: {e}")))?;
            let mut buffer = [0u8; 64 * 1024];
            loop {
                if cancelled.load(Ordering::Acquire) {
                    return Err(AppError::Internal("Archive request cancelled".into()));
                }
                let bytes = source.read(&mut buffer)?;
                if bytes == 0 {
                    break;
                }
                zip.write_all(&buffer[..bytes])?;
            }
            Ok(zip)
        })
        .await
        .map_err(|_| AppError::Internal("Archive worker stopped".into()))??;
    }
    tokio::task::spawn_blocking(move || zip.finish())
        .await
        .map_err(|_| AppError::Internal("Archive worker stopped".into()))?
        .map_err(|e| AppError::Internal(format!("zip finalize failed: {e}")))?;
    Ok(temporary)
}

/// GET /repos/{channel_id}/archive — the repo's visible working tree as a
/// zip ("Download project" in the file tree). Uses the addon's own listing,
/// so .wabiignore/.loreignore filtering matches exactly what the tree shows.
/// Mirror repos are excluded: their listing is served from the git cache,
/// not a real working tree.
async fn repo_archive(
    State(state): State<Arc<AppState>>,
    LoreReadUser(auth): LoreReadUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
) -> Result<axum::response::Response> {
    let _place = place(&state, &READS, auth.user_id, &time).await;
    may_read(&state, &auth, channel_id).await?;
    let lore = lore_service(&state).await?;
    let repo = lore
        .get_repo(channel_id)
        .await
        .ok_or_else(|| AppError::NotFound("No Lore repo for this channel".into()))?;
    if repo.read_only() {
        return Err(AppError::BadRequest(
            "Mirror repos cannot be archived — archive the upstream repository instead".into(),
        ));
    }
    let files = lore
        .list_files(channel_id, None)
        .await
        .map_err(|e| AppError::Internal(format!("Failed to list repo files: {e}")))?;
    let temporary = build_repo_zip(&lore, channel_id, &files).await?;
    let length = temporary.as_file().metadata()?.len();
    let mut file = tokio::fs::File::from_std(temporary.as_file().try_clone()?);
    file.seek(std::io::SeekFrom::Start(0)).await?;

    may_read(&state, &auth, channel_id).await?;
    let safe_name: String = repo
        .repo_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let filename = if safe_name.is_empty() {
        format!("lore-channel-{channel_id}.zip")
    } else {
        format!("{safe_name}.zip")
    };
    Ok(axum::response::Response::builder()
        .status(axum::http::StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, "application/zip")
        .header(axum::http::header::CONTENT_LENGTH, length.to_string())
        .header(
            axum::http::header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        )
        .header("x-content-type-options", "nosniff")
        .body(snapshot_body(temporary, file, length))
        .expect("archive response headers"))
}

// -- Sync protocol: manifest + change feed --

/// GET /repos/{channel_id}/manifest — one call with everything a sync client
/// needs to diff its local state against the repo: file list with etags plus
/// the head lore revision.
async fn repo_manifest(
    State(state): State<Arc<AppState>>,
    LoreReadUser(auth): LoreReadUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
) -> Result<Json<serde_json::Value>> {
    let _place = place(&state, &READS, auth.user_id, &time).await;
    may_read(&state, &auth, channel_id).await?;
    let lore = lore_service(&state).await?;
    let files = lore.list_files(channel_id, None).await?;
    // The WDB commit table is keyed by commit_hash (unordered), so `.last()`
    // over it would pick a hash-order artifact — NOT the newest commit. The
    // per-file change feed is the authoritative ordering: its keys embed the
    // engine commit_seq (BE) so a full scan returns oldest→newest, making the
    // final entry the true head. Using it keeps `headRevision` consistent
    // with the `/changes` cursor feed sync clients advance over.
    let read_only = repo_read_only(&lore, channel_id).await;
    let head_revision = if read_only {
        lore.file_history(channel_id, "")
            .await?
            .first()
            .map(|r| r.hash.clone())
            .unwrap_or_default()
    } else {
        let changes = state.wdb.list_lore_file_changes(channel_id, 0).await?;
        changes
            .last()
            .map(|c| c.revision.clone())
            .unwrap_or_default()
    };
    may_read(&state, &auth, channel_id).await?;
    Ok(Json(serde_json::json!({
        "channelId": channel_id,
        "files": files,
        "headRevision": head_revision,
        "readOnly": read_only,
    })))
}

#[derive(Deserialize)]
struct ChangesQuery {
    since: Option<u64>,
    /// Cap on returned entries (sync clients page through the feed).
    limit: Option<usize>,
}

/// GET /repos/{channel_id}/changes?since=<cursor> — cursor-ordered per-file
/// change feed. `since` is the commit_seq of the last change the client saw.
async fn repo_changes(
    State(state): State<Arc<AppState>>,
    LoreReadUser(auth): LoreReadUser,
    Path(channel_id): Path<i64>,
    Query(query): Query<ChangesQuery>,
) -> Result<Json<serde_json::Value>> {
    let _admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, false).await?;
    ensure_channel_member(&state, channel_id, auth.user_id).await?;
    let since = query.since.unwrap_or(0);
    let limit = query.limit.unwrap_or(1000);
    if limit == 0 {
        return Err(AppError::BadRequest(
            "change-feed limit must be greater than zero".into(),
        ));
    }
    let changes: Vec<_> = state
        .wdb
        .list_lore_file_changes(channel_id, since)
        .await?
        .into_iter()
        .take(limit.min(1000))
        .collect();
    // This is a page checkpoint, not the unseen feed head. Advancing past
    // records omitted by the limit would make a sync client skip those writes.
    let latest = changes.last().map(|c| c.seq).unwrap_or(since);
    let changes: Vec<serde_json::Value> = changes
        .into_iter()
        .map(|c| {
            serde_json::json!({
                "seq": c.seq,
                "path": c.path,
                "action": c.action,
                "etag": c.etag,
                "revision": c.revision,
                "authorUserId": c.author_user_id,
                "timestampMicros": c.timestamp_micros,
            })
        })
        .collect();
    Ok(Json(serde_json::json!({
        "channelId": channel_id,
        "since": since,
        "latestSeq": latest,
        "changes": changes,
    })))
}

// -- Connect tokens (server-minted, hashed at rest) --

#[derive(Deserialize)]
struct MintTokenPayload {
    /// "read" (default) or "write" (= read + write).
    scopes: Option<String>,
}

/// POST /repos/{channel_id}/connect-tokens — mint an opaque token for
/// external tools (wabi-sync, editor scripts). Only the SHA-256 is stored;
/// the plaintext is returned exactly once.
async fn mint_connect_token(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<i64>,
    Json(payload): Json<MintTokenPayload>,
) -> Result<Json<serde_json::Value>> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    // A sign-out cutoff can lie ahead of the clock (after a restore, or in the
    // second after a password change). As for a sign-in, a token made after it
    // carries at least that time, or it would be refused for ever.
    let made_after = admission.sign_out_cutoff(auth.user_id);
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            ensure_channel_member(&state, channel_id, auth.user_id).await?;
            if !can_asset_write_lore(&state, auth.user_id).await {
                return Err(AppError::Forbidden(
                    "Connect tokens require at least Artist role".into(),
                ));
            }
            let scopes = TokenScope::parse(payload.scopes.as_deref().unwrap_or("read"))
                .ok_or_else(|| AppError::BadRequest("scope must be read or write".into()))?
                .as_str();
            if auth.is_guest || auth.is_bot {
                return Err(AppError::Forbidden(
                    "connect tokens require a registered account".into(),
                ));
            }
            let channel = format!("ch_{channel_id:x}");
            if state.wdb.get_channel(&channel).await?.is_none() {
                return Err(AppError::NotFound("channel not found".into()));
            }
            let user = state
                .wdb
                .get_user(auth.user_id as u64)
                .await?
                .ok_or_else(|| AppError::Unauthorized("account no longer exists".into()))?;
            if !user.is_active || user.password_hash.is_empty() {
                return Err(AppError::Forbidden(
                    "connect tokens require an active registered account".into(),
                ));
            }

            use rand::Rng;
            let secret: [u8; 32] = rand::thread_rng().gen();
            let token = format!("wblore_{}", hex::encode(secret));
            let token_hash = sha256_hex(token.as_bytes());
            let created_at_micros = chrono::Utc::now().timestamp_micros().max(
                i64::try_from(made_after)
                    .unwrap_or(i64::MAX)
                    .saturating_mul(1_000_000),
            );

            state
                .wdb
                .lore_mint_token(&token_hash, channel_id, auth.user_id, scopes, created_at_micros)
                .await?;

            info!(
                channel_id,
                user_id = auth.user_id,
                scopes,
                "Lore connect token minted"
            );
            Ok(Json(serde_json::json!({
                // Plaintext — shown once, never stored.
                "token": token,
                "tokenHash": token_hash,
                "tokenHashPrefix": &token_hash[..12],
                "scopes": scopes,
                "channelId": channel_id,
            })))
        })
        .await
}

/// GET /repos/{channel_id}/connect-tokens — list active tokens (hashes only).
async fn list_connect_tokens(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<i64>,
) -> Result<Json<serde_json::Value>> {
    let _admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    ensure_channel_member(&state, channel_id, auth.user_id).await?;
    let can_manage_others = can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await;
    let tokens = state.wdb.list_lore_tokens(channel_id).await?;
    let tokens: Vec<serde_json::Value> = tokens
        .into_iter()
        .filter(|t| t.user_id == auth.user_id || can_manage_others)
        .map(|t| {
            serde_json::json!({
                "tokenHash": t.token_hash,
                "tokenHashPrefix": &t.token_hash[..t.token_hash.len().min(12)],
                "scopes": t.scopes,
                "userId": t.user_id,
                "createdAtMicros": t.created_at_micros,
            })
        })
        .collect();
    Ok(Json(serde_json::json!({ "tokens": tokens })))
}

/// DELETE /repos/{channel_id}/connect-tokens/{token_hash} — revoke by hash.
async fn revoke_connect_token(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, token_hash)): Path<(i64, String)>,
) -> Result<Json<serde_json::Value>> {
    let membership = state.membership_gate.clone().write_owned().await;
    let credential = auth.admit_current(&state).await?;
    let operation_state = state.clone();
    credential
        .run(&operation_state, async move {
            let _membership = membership;
            ensure_channel_member(&state, channel_id, auth.user_id).await?;
            // Older Connect panels send a 12-hex prefix; new clients use the full hash.
            // Resolve only within this channel and this user's authority.
            // A prefix collision must never revoke an arbitrary credential.
            if !matches!(token_hash.len(), 12 | 64)
                || !token_hash.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(AppError::BadRequest(
                    "invalid connect token identifier".into(),
                ));
            }
            let can_manage_others = can_lore(&state, auth.user_id, crate::lore_roles::CAP_ADMIN).await;
            let matches: Vec<_> = state
                .wdb
                .list_lore_tokens(channel_id)
                .await?
                .into_iter()
                .filter(|t| {
                    (t.user_id == auth.user_id || can_manage_others)
                        && t.token_hash.starts_with(&token_hash)
                })
                .collect();
            let record = match matches.as_slice() {
                [] => return Err(AppError::NotFound("No such token for this channel".into())),
                [record] => record,
                _ => {
                    return Err(AppError::Conflict(
                        "ambiguous token prefix; use the full token hash".into(),
                    ))
                }
            };
            if lore_rank_refuses(&state, auth.user_id, record.user_id).await {
                return Err(AppError::Forbidden(
                    "You can only revoke connect tokens of members of lower rank".into(),
                ));
            }
            state
                .wdb
                .lore_revoke_token(&record.token_hash, auth.user_id)
                .await?;
            info!(
                channel_id,
                user_id = auth.user_id,
                "Lore connect token revoked"
            );
            Ok(Json(serde_json::json!({ "status": "ok" })))
        })
        .await
}

/// SHA-256 hex of arbitrary bytes (token hashing at mint + auth time).
fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(bytes))
}

#[derive(Deserialize)]
struct UploadQuery {
    message: Option<String>,
    repo_path: Option<String>,
    /// Stage the file WITHOUT committing — batch pushes (folder imports,
    /// wabi-sync initial sync) stage N files, then seal them with a single
    /// POST /snapshot so the repo gains ONE revision instead of N.
    #[serde(default, alias = "stageOnly")]
    stage_only: Option<bool>,
}

/// Membership, role and repo checks for [`upload_file`]. Runs before any of
/// the body is read and again under the admission that writes, because the
/// admission guards are not held while the body streams. `None` means the
/// repo is a read-only mirror.
async fn admit_file_upload(
    state: &AppState,
    auth: &AuthUser,
    channel_id: i64,
    repo_path: &str,
) -> Result<Option<Arc<wabi_lore::LoreService>>> {
    refuse_guest_lore_file_change(state, auth)?;
    ensure_channel_addition(state, channel_id, auth).await?;
    // L8: asset writes = Owner/Admin/Developer/Artist
    if !can_asset_write_lore(state, auth.user_id).await {
        return Err(AppError::Forbidden(
            "Lore asset uploads require at least Artist role".into(),
        ));
    }
    wabi_lore::validate_repo_path(repo_path)
        .map_err(|_| AppError::BadRequest("Invalid repository file path".into()))?;

    let lore = lore_service(state).await?;
    // Mirror repos are read-only pointers — reject uploads with 501.
    if repo_read_only(&lore, channel_id).await {
        return Ok(None);
    }
    Ok(Some(lore))
}

async fn upload_file(
    State(state): State<Arc<AppState>>,
    LoreWriteUser(auth): LoreWriteUser,
    time: Waiting,
    Path((channel_id, path)): Path<(i64, String)>,
    Query(query): Query<UploadQuery>,
    headers: axum::http::HeaderMap,
    body: axum::body::Body,
) -> Result<axum::response::Response> {
    let message = query.message.unwrap_or_else(|| "Upload via API".into());
    check_commit_message(&message)?;
    let repo_path = query.repo_path.unwrap_or_else(|| path.clone());
    let operation_state = state.clone();

    let place = place(&state, &UPLOADS, auth.user_id, &time).await;
    // Authorize and look up the blob cap before reading any of the body. The
    // admission guards hold server-wide membership and credential gates, so
    // they are released while the body streams and taken again for the write.
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let precheck = {
        let (state, auth, repo_path) = (state.clone(), auth.clone(), repo_path.clone());
        admission
            .run(&operation_state, async move {
                admit_file_upload(&state, &auth, channel_id, &repo_path).await
            })
            .await?
    };
    let Some(lore) = precheck else {
        return Ok(mirror_read_only_response());
    };

    // Enforce the configured per-file size cap (WABI_LORE_MAX_BLOB_MB) while
    // streaming into the private temporary file.
    let max_bytes = lore.blob_max_size_bytes();
    let said = announced(&headers);
    if said > max_bytes { return Ok(blob_too_large_response(max_bytes)); }
    let mut room = LoreRoom::for_file(&lore, said).await?;
    let Some((temporary, etag)) = private_upload_source(body, max_bytes, &mut room, true).await? else {
        return Ok(blob_too_large_response(max_bytes));
    };

    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    admission
        .run(&operation_state, move |mut rights| async move {
            let (_place, room) = (place, room);
            let Some(lore) = admit_file_upload(&state, &auth, channel_id, &repo_path).await?
            else {
                return Ok(mirror_read_only_response());
            };
            room.still_fits().await?;

            rights.let_go();
            finish_earlier_changes(&state, &lore, channel_id).await;
            // Optimistic concurrency: only when the client sent an If-Match. Without
            // a precondition the head-etag fetch is skipped entirely — it syncs the
            // repo (a per-file round-trip in sidecar mode) and could fail requests
            // that never opted into conflict checking (folder uploads, recordings,
            // plain sync pushes).
            let if_match = headers
                .get(axum::http::header::IF_MATCH)
                .and_then(|v| v.to_str().ok());
            if if_match.is_some() {
                if let Err(conflict) =
                    check_if_match(if_match, lore.head_etag(channel_id, &repo_path).await?)
                {
                    return Ok(conflict);
                }
            }

            let tmp_path = temporary.path();

            // Batch-push half of the device setup flow: stage the bytes now, seal the
            // whole batch with ONE POST /snapshot afterwards. Per-file WDB commit
            // recording is deferred to that snapshot (which owns the revision hash).
            if query.stage_only.unwrap_or(false) {
                let file = lore
                    .stage_file(
                        channel_id,
                        tmp_path.to_str().unwrap_or("/dev/null"),
                        &repo_path,
                    )
                    .await?;
                let etag = file
                    .etag
                    .clone()
                    .unwrap_or_else(|| etag.clone());
                emit_lore_file_changed(
                    &state,
                    channel_id,
                    serde_json::json!({
                        "action": "staged",
                        "path": repo_path,
                        "etag": etag,
                        "authorUserId": auth.user_id,
                        "cursor": 0,
                    }),
                )
                .await;
                return Ok(Json(serde_json::json!({
                    "staged": true,
                    "file": file,
                    "etag": etag,
                    "wdbRecorded": false,
                    "cursor": 0,
                }))
                .into_response());
            }

            let begun = wabi_lore::UnfinishedChange::new(wabi_lore::ChangeKind::Upload, &repo_path, &message, auth.user_id, Some(&etag));
            let change = begun.id.clone();
            lore.begin_change(channel_id, begun, None).await?;
            let result = lore
                .upload_file(
                    channel_id,
                    tmp_path.to_str().unwrap_or("/dev/null"),
                    &repo_path,
                    &message,
                    auth.user_id,
                )
                .await?;
            if result.unchanged {
                // The project holds this file already: nothing to write down or to tell.
                lore.end_change(channel_id, &change).await;
                return Ok(Json(serde_json::json!({
                    "revision": result.revision, "file": result.file_info, "etag": etag, "pendingReview": false,
                    "reviewBranch": null, "wdbRecorded": false, "cursor": 0, "unchanged": true,
                }))
                .into_response());
            }

            lore.change_is_in(channel_id, &change, &result.revision.hash).await;
            let mut wdb_recorded = false;
            let mut cursor = 0u64;
            if let Some(repo) = lore.get_repo(channel_id).await {
                let outcome = record_lore_commit_and_change(
                    &state,
                    channel_id,
                    &repo.repo_name,
                    &result.revision.hash,
                    &repo_path,
                    "upload",
                    Some(&etag),
                    &message,
                    auth.user_id,
                )
                .await;
                wdb_recorded = outcome.commit_recorded;
                cursor = outcome.change_cursor;
            }

            // Not written down: the next change tries that again.
            if cursor != 0 { lore.end_change(channel_id, &change).await; }
            emit_lore_file_changed(
                &state,
                channel_id,
                serde_json::json!({
                    "action": "upload",
                    "path": repo_path,
                    "etag": etag,
                    "revision": result.revision.hash,
                    "authorUserId": auth.user_id,
                    "pendingReview": result.pending_review,
                    "reviewBranch": result.review_branch,
                    "cursor": cursor,
                }),
            )
            .await;

            Ok(Json(serde_json::json!({
                "revision": result.revision,
                "file": result.file_info,
                "etag": etag,
                "pendingReview": result.pending_review,
                "reviewBranch": result.review_branch,
                "wdbRecorded": wdb_recorded,
                "cursor": cursor,
            }))
            .into_response())
        })
        .await
}

/// Query parameters for [`upload_recording`].
#[derive(Debug, Deserialize)]
struct UploadRecordingQuery {
    /// Commit message recorded in the Lore repo.
    message: Option<String>,
    /// Destination file name within the channel's `recordings/` folder.
    filename: Option<String>,
    /// The `asSeen` of [`recordings_room`] that the person pressed the button
    /// under. Pages from before 30 December 2026 don't send it.
    #[serde(rename = "asSeen")]
    as_seen: Option<String>,
}

/// The recordings room as the page shows it before somebody sends a recording:
/// which one it is and who can open it. `asSeen` stands for all of that.
async fn recordings_room_facts(state: &AppState, lore: &wabi_lore::LoreService, lore_channel_id: i64) -> serde_json::Value {
    let channel_id = format!("ch_{lore_channel_id:x}");
    let (min_role, roles, role_ids) = crate::api::server_center::who_opens_room(state, &channel_id).await;
    let mut facts = serde_json::json!({
        "channelId": channel_id,
        "name": lore.recordings_channel_name(),
        "minRole": min_role,
        "roles": roles,
    });
    // Two hidden roles look the same to the page, and are not.
    facts["asSeen"] = wabi_lore::etag_for_bytes(format!("{facts}{role_ids:?}").as_bytes()).into();
    facts
}

/// Refuses when the room, or who can open it, is not what the person was shown.
async fn recordings_room_is_as_seen(state: &AppState, lore: &wabi_lore::LoreService, lore_channel_id: i64, as_seen: Option<&str>) -> Result<()> {
    match as_seen {
        Some(seen) if recordings_room_facts(state, lore, lore_channel_id).await["asSeen"] != seen =>
            Err(AppError::Conflict("The recordings room has changed since it was shown".into())),
        _ => Ok(()),
    }
}

/// Channel, membership and repo checks for [`upload_recording`]. Runs before
/// any of the body is read and again under the admission that writes, because
/// the admission guards are not held while the body streams. `None` means the
/// repo is a read-only mirror.
async fn admit_recording_upload(
    state: &AppState,
    auth: &AuthUser,
    filename: &str,
) -> Result<Option<(Arc<wabi_lore::LoreService>, i64)>> {
    refuse_guest_lore_file_change(state, auth)?;
    // The filename is one path component under recordings/: no separators, so
    // the caller cannot pick subdirectories. The full path still goes through
    // the repo path validator.
    if filename.contains(['/', '\\']) {
        return Err(AppError::BadRequest(
            "Recording filename must not contain path separators".into(),
        ));
    }
    let validated = wabi_lore::validate_repo_path(&format!("recordings/{filename}"))
        .map_err(|_| AppError::BadRequest("Invalid recording filename".into()))?;
    // "" and "." normalize away and would name the recordings directory
    // itself; the validated path must be exactly recordings/<one component>.
    if validated.components().count() != 2 {
        return Err(AppError::BadRequest("Invalid recording filename".into()));
    }

    let lore = lore_service(state).await?;
    let channel_name = lore.recordings_channel_name().to_string();

    // Resolve the Recordings channel by name.
    let channels = state.wdb.get_channels_raw().await?;
    let channel = channels
        .iter()
        .find(|c| c.get("name").and_then(|v| v.as_str()) == Some(channel_name.as_str()))
        .ok_or_else(|| {
            AppError::NotFound(format!("Recordings channel '{channel_name}' not found"))
        })?;

    let channel_id_str = channel
        .get("channel_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| AppError::Internal("Recordings channel missing id".into()))?;
    let lore_channel_id = channel_id_str
        .strip_prefix("ch_")
        .and_then(|hex| i64::from_str_radix(hex, 16).ok())
        .ok_or_else(|| {
            AppError::Internal(format!("Invalid Recordings channel id {channel_id_str}"))
        })?;

    ensure_channel_addition(state, lore_channel_id, auth).await?;
    // Same asset-write gate as upload_file.
    if !can_asset_write_lore(state, auth.user_id).await {
        return Err(AppError::Forbidden(
            "Lore asset uploads require at least Artist role".into(),
        ));
    }

    // The resolved channel must actually be a Lore-backed Asset Storage
    // channel. If a non-asset-storage channel happens to share the name, or its
    // repo was never created, fail cleanly with 404 rather than an opaque
    // internal error from the upload path.
    if lore.get_repo(lore_channel_id).await.is_none() {
        return Err(AppError::NotFound(format!(
            "Recordings channel '{channel_name}' is not an Asset Storage channel with a Lore repo"
        )));
    }

    // Mirror repos are read-only pointers — reject uploads with 501.
    if repo_read_only(&lore, lore_channel_id).await {
        return Ok(None);
    }
    Ok(Some((lore, lore_channel_id)))
}

/// Where a call recording would go, and who can open it there: asked before the
/// page offers to send one. Only somebody whose upload would be taken gets an
/// answer, so a room somebody may not see stays unknown to them.
async fn recordings_room(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<serde_json::Value>> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let Some((lore, lore_channel_id)) = admit_recording_upload(&state, &auth, "recording.webm").await? else {
                return Err(AppError::NotFound("The recordings room takes no files".into()));
            };
            Ok(Json(recordings_room_facts(&state, &lore, lore_channel_id).await))
        })
        .await
}

/// Upload a finished call recording to the configured "Recordings" Asset Storage
/// channel.
///
/// The target channel is resolved by name from `LoreConfig.recordings_channel_name`
/// (default "Recordings"). If no such channel exists, the request 404s — the
/// operator is expected to create the channel once. The raw request body is the
/// file bytes (`application/octet-stream`), mirroring [`upload_file`].
async fn upload_recording(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Query(query): Query<UploadRecordingQuery>,
    headers: axum::http::HeaderMap,
    body: axum::body::Body,
) -> Result<axum::response::Response> {
    let operation_state = state.clone();
    let filename = query
        .filename
        .clone()
        .unwrap_or_else(|| format!("recording-{}.webm", uuid::Uuid::new_v4()));

    let place = place(&state, &UPLOADS, auth.user_id, &time).await;
    // Authorize and look up the blob cap before reading any of the body; the
    // admission guards are released while the body streams (see upload_file).
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let precheck = {
        let (state, auth, filename, as_seen) = (state.clone(), auth.clone(), filename.clone(), query.as_seen.clone());
        admission
            .run(&operation_state, async move {
                let admitted = admit_recording_upload(&state, &auth, &filename).await?;
                if let Some((lore, id)) = &admitted { recordings_room_is_as_seen(&state, lore, *id, as_seen.as_deref()).await?; }
                Ok(admitted)
            })
            .await?
    };
    let Some((lore, _)) = precheck else {
        return Ok(mirror_read_only_response());
    };

    let max_bytes = lore.blob_max_size_bytes();
    let said = announced(&headers);
    if said > max_bytes { return Ok(blob_too_large_response(max_bytes)); }
    let mut room = LoreRoom::for_file(&lore, said).await?;
    let Some((temporary, etag)) = private_upload_source(body, max_bytes, &mut room, true).await? else {
        return Ok(blob_too_large_response(max_bytes));
    };

    let admission = admit_change(&state, &auth, &time).await?;
    admission
        .run(&operation_state, move |mut rights| async move {
            let (_place, room) = (place, room);
            let Some((lore, lore_channel_id)) =
                admit_recording_upload(&state, &auth, &filename).await?
            else {
                return Ok(mirror_read_only_response());
            };
            room.still_fits().await?;

            recordings_room_is_as_seen(&state, &lore, lore_channel_id, query.as_seen.as_deref()).await?;
            let repo_path = format!("recordings/{filename}");
            let message = query
                .message
                .unwrap_or_else(|| format!("Call recording {filename}"));
            check_commit_message(&message)?;

            rights.let_go();
            finish_earlier_changes(&state, &lore, lore_channel_id).await;
            let tmp_path = temporary.path();

            let begun = wabi_lore::UnfinishedChange::new(wabi_lore::ChangeKind::Upload, &repo_path, &message, auth.user_id, Some(&etag));
            let change = begun.id.clone();
            lore.begin_change(lore_channel_id, begun, None).await?;
            let result = lore
                .upload_file(
                    lore_channel_id,
                    tmp_path.to_str().unwrap_or("/dev/null"),
                    &repo_path,
                    &message,
                    auth.user_id,
                )
                .await?;
            let (revision, file_info) = (result.revision, result.file_info);

            lore.change_is_in(lore_channel_id, &change, &revision.hash).await;
            let mut wdb_recorded = false;
            let mut cursor = 0;
            if let Some(repo) = lore.get_repo(lore_channel_id).await {
                let outcome = record_lore_commit_and_change(
                    &state,
                    lore_channel_id,
                    &repo.repo_name,
                    &revision.hash,
                    &repo_path,
                    "upload",
                    Some(&etag),
                    &message,
                    auth.user_id,
                )
                .await;
                wdb_recorded = outcome.commit_recorded;
                cursor = outcome.change_cursor;
            }

            if cursor != 0 { lore.end_change(lore_channel_id, &change).await; }
            emit_lore_file_changed(
                &state,
                lore_channel_id,
                serde_json::json!({
                    "action": "upload",
                    "path": repo_path,
                    "etag": etag,
                    "revision": revision.hash,
                    "authorUserId": auth.user_id,
                }),
            )
            .await;

            Ok(Json(serde_json::json!({
                "revision": revision,
                "file": file_info,
                "path": repo_path,
                "etag": etag,
                "wdbRecorded": wdb_recorded,
            }))
            .into_response())
        })
        .await
}

#[derive(Deserialize)]
struct DownloadQuery {
    revision: Option<String>,
    expires: Option<i64>,
    uid: Option<i64>,
    sid: Option<String>,
    iat: Option<i64>,
    sig: Option<String>,
    download: Option<u8>,
}

/// Query for the signed-URL mint endpoint (L7).
#[derive(Deserialize)]
struct SignedUrlQuery {
    path: String,
    revision: Option<String>,
    expires: Option<i64>,
}

/// A missing file or a revision pruned from the revision cache is a 404, not
/// an internal error.
fn content_read_error(error: anyhow::Error) -> AppError {
    let missing = error
        .chain()
        .filter_map(|cause| cause.downcast_ref::<std::io::Error>())
        .any(|io| io.kind() == std::io::ErrorKind::NotFound);
    if missing {
        AppError::NotFound("No such file or revision".into())
    } else {
        AppError::Anyhow(error)
    }
}

/// GET /repos/{channel_id}/signed-url?path=...&revision=...&expires=...
/// Requires AuthUser + channel membership. Returns a short-lived HMAC-signed
/// download URL usable from <a href>/window.open without a Bearer header.
async fn signed_download_url(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<i64>,
    Query(query): Query<SignedUrlQuery>,
) -> Result<Json<serde_json::Value>> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    ensure_channel_member(&state, channel_id, auth.user_id).await?;

    let now = chrono::Utc::now().timestamp();
    let ttl = query.expires.unwrap_or(now + 300);
    let expires = ttl.clamp(now + 60, now + 3600);

    let sign_in = link_sign_in(&auth);
    // A sign-out may lie ahead of this server's clock, as after some restores.
    let issued_at = now.max(i64::try_from(admission.sign_out_cutoff(auth.user_id)).unwrap_or(i64::MAX));
    let sig = SignedLink {
        channel_id,
        user_id: auth.user_id,
        sign_in: &sign_in,
        issued_at,
        path: &query.path,
        revision: query.revision.as_deref(),
        expires,
    }
    .sign(&state.config.jwt_secret);

    let mut url = format!(
        "/api/addons/lore/repos/{}/files/{}?expires={}&uid={}&sid={}&iat={}&sig={}",
        channel_id,
        urlencoding::encode(&query.path),
        expires,
        auth.user_id,
        urlencoding::encode(&sign_in),
        issued_at,
        sig
    );
    if let Some(rev) = &query.revision {
        url.push_str(&format!("&revision={}", urlencoding::encode(rev)));
    }

    Ok(Json(serde_json::json!({
        "url": url,
        "expiresAt": expires,
    })))
}

/// Parse a `Range: bytes=START-END` or `bytes=START-` header.
/// Returns `(start, end)` inclusive byte positions, or `None` if unparseable.
fn parse_byte_range(range_str: &str, file_size: u64) -> Option<(u64, u64)> {
    let range_str = range_str.strip_prefix("bytes=")?;
    let (start_str, end_str) = range_str.split_once('-')?;
    let start: u64 = start_str.parse().ok()?;
    if start >= file_size {
        return None;
    }
    let end = if end_str.is_empty() {
        file_size - 1
    } else {
        end_str.parse::<u64>().ok()?.min(file_size - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

/// Whether this download may go on: by a link that still counts, otherwise by the
/// caller's own sign-in. Asked before the file is read and again before it leaves;
/// nothing stays held between them (`may_read`).
async fn may_download(state: &AppState, auth: Option<&AuthUser>, channel_id: i64, path: &str, query: &DownloadQuery) -> Result<()> {
    let (Some(expires), Some(user_id), Some(sig)) = (query.expires, query.uid, query.sig.as_deref()) else {
        let auth = auth.ok_or_else(|| AppError::Unauthorized("Authentication required".into()))?;
        return may_read(state, auth, channel_id).await;
    };
    let now = chrono::Utc::now().timestamp();
    if expires
        .checked_sub(now)
        .is_none_or(|remaining| !(0..=3600).contains(&remaining))
    {
        return Err(AppError::Forbidden("signed URL expired".into()));
    }
    let link = SignedLink {
        channel_id,
        user_id,
        sign_in: query.sid.as_deref().unwrap_or_default(),
        issued_at: query.iat.unwrap_or_default(),
        path,
        revision: query.revision.as_deref(),
        expires,
    };
    if !link.verify(&state.config.jwt_secret, sig) {
        return Err(AppError::Forbidden("invalid signed URL signature".into()));
    }
    let _membership = state.membership_gate.read().await;
    link.require_holder(state).await?;
    crate::auth_extractor::ensure_active_principal(state, user_id).await?;
    ensure_channel_member(state, channel_id, user_id).await
}

async fn download_file(
    State(state): State<Arc<AppState>>,
    auth: OptionalLoreReadUser,
    time: Waiting,
    Path((channel_id, path)): Path<(i64, String)>,
    Query(query): Query<DownloadQuery>,
    headers: axum::http::HeaderMap,
) -> Result<axum::response::Response> {
    may_download(&state, auth.0.as_ref(), channel_id, &path, &query).await?;
    // Whose link it is counts, and it is known to be theirs now.
    let by_link = query.uid.filter(|_| query.expires.is_some() && query.sig.is_some());
    let _place = match (by_link, &auth.0) {
        (Some(user_id), _) => Some(place(&state, &LINKS, user_id, &time).await),
        (None, Some(auth)) => Some(place(&state, &READS, auth.user_id, &time).await),
        (None, None) => None,
    };
    may_download(&state, auth.0.as_ref(), channel_id, &path, &query).await?;
    wabi_lore::validate_repo_path(&path)
        .map_err(|_| AppError::BadRequest("Invalid repository file path".into()))?;
    let lore = lore_service(&state).await?;
    if query.revision.is_none() && lore.head_etag(channel_id, &path).await?.is_none() {
        return Err(AppError::NotFound("No such repository file".into()));
    }
    // A Range request reads straight from the confined handle (no copy, and
    // the ETag comes from a per-revision cache). A full download keeps the
    // private snapshot: it is a complete copy the client reads at its own
    // pace, and the hash is computed from it.
    enum Source {
        Snapshot(tempfile::NamedTempFile, tokio::fs::File),
        Handle(wabi_lore::DownloadContent),
    }
    // Without room for that copy the file is read as for a range. A full disk stays readable.
    let from_handle = headers.contains_key(axum::http::header::RANGE) || {
        let file = lore.open_content_file(channel_id, &path, query.revision.as_deref()).await.map_err(content_read_error)?;
        crate::upload_limits::require_room(&std::env::temp_dir(), file.metadata()?.len()).await.is_err()
    };
    let (source, file_size, etag) = if from_handle {
        let content = lore
            .open_content_for_download(channel_id, &path, query.revision.as_deref())
            .await
            .map_err(content_read_error)?;
        let (size, etag) = (content.size, content.etag.clone());
        (Source::Handle(content), size, etag)
    } else {
        let temporary = tempfile::NamedTempFile::new()?;
        // No pre-hardening cache entry or predictable shared /tmp path is reused.
        lore.copy_content_to(
            channel_id,
            &path,
            query.revision.as_deref(),
            temporary.as_file().try_clone()?,
        )
        .await
        .map_err(content_read_error)?;
        let file_size = temporary.as_file().metadata()?.len();
        let mut file = tokio::fs::File::from_std(temporary.as_file().try_clone()?);
        file.seek(std::io::SeekFrom::Start(0)).await?;
        use sha2::Digest;
        let mut digest = sha2::Sha256::new();
        let mut buffer = [0u8; 65536];
        loop {
            let read = file.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            digest.update(&buffer[..read]);
        }
        (
            Source::Snapshot(temporary, file),
            file_size,
            hex::encode(digest.finalize()),
        )
    };
    may_download(&state, auth.0.as_ref(), channel_id, &path, &query).await?;
    let quoted_etag = format!("\"{etag}\"");
    if let Some(inm) = headers
        .get(axum::http::header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    {
        let inm = normalize_etag_header(inm);
        if !inm.is_empty() && (inm == "*" || inm == etag) {
            return Ok(axum::response::Response::builder()
                .status(axum::http::StatusCode::NOT_MODIFIED)
                .header(axum::http::header::ETAG, quoted_etag)
                .body(axum::body::Body::empty())
                .expect("etag header"));
        }
    }
    let (status, start, length, content_range) = headers
        .get(axum::http::header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|range| parse_byte_range(range, file_size))
        .map(|(start, end)| {
            (
                axum::http::StatusCode::PARTIAL_CONTENT,
                start,
                end - start + 1,
                Some(format!("bytes {start}-{end}/{file_size}")),
            )
        })
        .unwrap_or((axum::http::StatusCode::OK, 0, file_size, None));
    let mut builder = axum::response::Response::builder()
        .status(status)
        .header(
            axum::http::header::CONTENT_TYPE,
            mime_guess::from_path(&path)
                .first_or_octet_stream()
                .as_ref(),
        )
        .header(axum::http::header::CONTENT_LENGTH, length.to_string())
        .header(axum::http::header::ACCEPT_RANGES, "bytes")
        .header(axum::http::header::ETAG, quoted_etag)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "sandbox; default-src 'none'");
    if let Some(range) = content_range {
        builder = builder.header(axum::http::header::CONTENT_RANGE, range);
    }
    if query.download == Some(1) {
        let filename: String = path
            .rsplit('/')
            .next()
            .unwrap_or("download")
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        builder = builder.header(
            axum::http::header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        );
    }
    let body = match source {
        Source::Snapshot(temporary, mut file) => {
            file.seek(std::io::SeekFrom::Start(start)).await?;
            snapshot_body(temporary, file, length)
        }
        Source::Handle(content) => axum::body::Body::from_stream(content.range_stream(start, length)),
    };
    Ok(builder.body(body).expect("validated download headers"))
}

/// Reject flag-shaped/invalid commit messages with 400 before any CLI call.
fn check_commit_message(message: &str) -> Result<()> {
    wabi_lore::sanitize_commit_message(message)
        .map(|_| ())
        .map_err(|e| AppError::BadRequest(e.to_string()))
}

#[derive(Deserialize)]
struct DeleteFilePayload {
    message: Option<String>,
}

async fn delete_file(
    State(state): State<Arc<AppState>>,
    LoreWriteUser(auth): LoreWriteUser,
    time: Waiting,
    Path((channel_id, path)): Path<(i64, String)>,
    headers: axum::http::HeaderMap,
    Json(payload): Json<DeleteFilePayload>,
) -> Result<axum::response::Response> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_contributor(&state, channel_id, &auth).await?;
            // L8: asset writes = Owner/Admin/Developer/Artist
            if !can_asset_write_lore(&state, auth.user_id).await {
                return Err(AppError::Forbidden(
                    "Lore asset deletion requires at least Artist role".into(),
                ));
            }
            let message = payload.message.unwrap_or_else(|| "Deleted via API".into());
            check_commit_message(&message)?;

            let lore = lore_service(&state).await?;
            // Mirror repos are read-only pointers — reject writes with 501.
            if repo_read_only(&lore, channel_id).await {
                return Ok(mirror_read_only_response());
            }

            rights.let_go();
            finish_earlier_changes(&state, &lore, channel_id).await;
            // Optimistic concurrency on deletes too — only when If-Match was sent.
            let if_match = headers
                .get(axum::http::header::IF_MATCH)
                .and_then(|v| v.to_str().ok());
            if if_match.is_some() {
                if let Err(conflict) =
                    check_if_match(if_match, lore.head_etag(channel_id, &path).await?)
                {
                    return Ok(conflict);
                }
            }

            let begun = wabi_lore::UnfinishedChange::new(wabi_lore::ChangeKind::Delete, &path, &message, auth.user_id, None);
            let change = begun.id.clone();
            lore.begin_change(channel_id, begun, None).await?;
            let revision = lore.delete_file(channel_id, &path, &message).await?.hash;

            lore.change_is_in(channel_id, &change, &revision).await;
            let mut cursor = 0u64;
            if let Some(repo) = lore.get_repo(channel_id).await {
                let outcome = record_lore_commit_and_change(
                    &state,
                    channel_id,
                    &repo.repo_name,
                    &revision,
                    &path,
                    "delete",
                    None,
                    &message,
                    auth.user_id,
                )
                .await;
                cursor = outcome.change_cursor;
            }

            // Not written down: the next change tries that again.
            if cursor != 0 { lore.end_change(channel_id, &change).await; }
            emit_lore_file_changed(
                &state,
                channel_id,
                serde_json::json!({
                    "action": "delete",
                    "path": path,
                    "revision": revision,
                    "authorUserId": auth.user_id,
                    "cursor": cursor,
                }),
            )
            .await;

            info!(channel_id, path, "File deleted from Lore repo");
            Ok(Json(serde_json::json!({ "status": "ok", "revision": revision, "cursor": cursor })).into_response())
        })
        .await
}

// -- File locking --

async fn lock_file(
    State(state): State<Arc<AppState>>,
    LoreWriteUser(auth): LoreWriteUser,
    time: Waiting,
    Path((channel_id, path)): Path<(i64, String)>,
) -> Result<axum::response::Response> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_addition(&state, channel_id, &auth).await?;
            if !can_lore(&state, auth.user_id, crate::lore_roles::CAP_LOCK).await {
                return Err(AppError::Forbidden(
                    "Lore locking requires the lore.lock capability".into(),
                ));
            }
            let lore = lore_service(&state).await?;
            if repo_read_only(&lore, channel_id).await {
                return Ok(mirror_read_only_response());
            }
            rights.let_go();
            lore.lock_file(channel_id, &path, auth.user_id).await?;

            Ok(
                Json(serde_json::json!({ "status": "ok", "locked_by": auth.user_id }))
                    .into_response(),
            )
        })
        .await
}

async fn unlock_file(
    State(state): State<Arc<AppState>>,
    LoreWriteUser(auth): LoreWriteUser,
    time: Waiting,
    Path((channel_id, path)): Path<(i64, String)>,
) -> Result<axum::response::Response> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_participant(&state, channel_id, auth.user_id).await?;
            if !can_lore(&state, auth.user_id, crate::lore_roles::CAP_LOCK).await {
                return Err(AppError::Forbidden(
                    "Lore unlocking requires the lore.lock capability".into(),
                ));
            }
            let lore = lore_service(&state).await?;
            if repo_read_only(&lore, channel_id).await {
                return Ok(mirror_read_only_response());
            }
            rights.let_go();
            lore.unlock_file(channel_id, &path).await?;

            Ok(Json(serde_json::json!({ "status": "ok" })).into_response())
        })
        .await
}

// -- History & Diff --

async fn repo_history(
    State(state): State<Arc<AppState>>,
    LoreReadUser(auth): LoreReadUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
) -> Result<Json<serde_json::Value>> {
    let _place = place(&state, &READS, auth.user_id, &time).await;
    may_read(&state, &auth, channel_id).await?;
    let lore = lore_service(&state).await?;

    // Native repos: serve from the WDB commit log, which carries numeric
    // author ids and epoch timestamps — the wire contract the frontend
    // expects. The lore CLI's prose history format has neither (it used to
    // serialize as authorId: null / timestamp: "" and broke every consumer).
    if !repo_read_only(&lore, channel_id).await {
        let records = newest_first(state.wdb.list_lore_commits(channel_id).await?);
        if auth.is_guest {
            crate::socketio::name_authors_for_guest(&state, auth.user_id, records.iter().map(|record| record.author_user_id as i64)).await;
        }
        // Dedupe by commit hash: one lore commit can carry several file-path
        // records; a revision list should show each commit once.
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        let entries: Vec<serde_json::Value> = records
            .into_iter()
            .filter(|r| seen.insert(r.commit_hash.clone()))
            .map(|r| {
                serde_json::json!({
                    "hash": r.commit_hash,
                    "message": r.message,
                    "authorUserId": r.author_user_id,
                    "timestamp": r.timestamp_micros / 1000,
                })
            })
            .collect();
        return Ok(Json(serde_json::json!(entries)));
    }

    let lore = lore_service(&state).await?;
    let history = lore.file_history(channel_id, "").await?;
    may_read(&state, &auth, channel_id).await?;
    Ok(Json(serde_json::json!(history)))
}

/// The store gives them in the order of their revision ids, which says nothing about time.
fn newest_first(mut records: Vec<wabidb::projections::lore::LoreCommitRecord>) -> Vec<wabidb::projections::lore::LoreCommitRecord> {
    records.sort_by_key(|record| std::cmp::Reverse(record.timestamp_micros));
    records
}

async fn file_level_history(
    State(state): State<Arc<AppState>>,
    LoreReadUser(auth): LoreReadUser,
    time: Waiting,
    Path((channel_id, path)): Path<(i64, String)>,
) -> Result<Json<serde_json::Value>> {
    let _place = place(&state, &READS, auth.user_id, &time).await;
    may_read(&state, &auth, channel_id).await?;
    let lore = lore_service(&state).await?;

    // Native repos: filter the WDB commit log, which carries file paths —
    // `lore history` has no per-path mode, so post-filtering its output would
    // be guesswork. Mirror repos keep the addon path (git filters natively).
    if !repo_read_only(&lore, channel_id).await {
        let records = newest_first(state.wdb.list_lore_commits(channel_id).await?);
        if auth.is_guest {
            crate::socketio::name_authors_for_guest(&state, auth.user_id, records.iter().map(|record| record.author_user_id as i64)).await;
        }
        let entries: Vec<serde_json::Value> = records
            .into_iter()
            .filter(|r| r.file_path == path)
            .map(|r| {
                serde_json::json!({
                    "hash": r.commit_hash,
                    "message": r.message,
                    "authorUserId": r.author_user_id,
                    "timestamp": r.timestamp_micros / 1000, // what the page reads, as in the project's history
                    "timestampMicros": r.timestamp_micros,
                    "path": r.file_path,
                })
            })
            .collect();
        return Ok(Json(serde_json::json!(entries)));
    }

    let history = lore.file_level_history(channel_id, &path).await?;
    may_read(&state, &auth, channel_id).await?;
    Ok(Json(serde_json::json!(history)))
}

#[derive(Deserialize)]
struct DiffQuery {
    from: String,
    to: String,
}

async fn file_diff(
    State(state): State<Arc<AppState>>,
    LoreReadUser(auth): LoreReadUser,
    time: Waiting,
    Path((channel_id, path)): Path<(i64, String)>,
    Query(query): Query<DiffQuery>,
) -> Result<axum::response::Response> {
    let _place = place(&state, &READS, auth.user_id, &time).await;
    may_read(&state, &auth, channel_id).await?;
    let lore = lore_service(&state).await?;
    let diff = lore
        .file_diff(channel_id, &path, &query.from, &query.to)
        .await?;

    may_read(&state, &auth, channel_id).await?;
    Ok(([(axum::http::header::CONTENT_TYPE, "text/plain")], diff).into_response())
}

// -- Branches --

async fn list_branches(
    State(state): State<Arc<AppState>>,
    LoreReadUser(auth): LoreReadUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
) -> Result<Json<serde_json::Value>> {
    let _place = place(&state, &READS, auth.user_id, &time).await;
    may_read(&state, &auth, channel_id).await?;
    let lore = lore_service(&state).await?;
    let branches = lore.list_branches(channel_id).await?;
    may_read(&state, &auth, channel_id).await?;
    Ok(Json(serde_json::json!({ "branches": branches })))
}

async fn create_branch(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Path(channel_id): Path<i64>,
    Json(payload): Json<serde_json::Value>,
) -> Result<axum::response::Response> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_addition(&state, channel_id, &auth).await?;
            // L8: branch management = Owner/Admin/Developer
            if !can_edit_lore(&state, auth.user_id).await {
                return Err(AppError::Forbidden(
                    "Lore branch operations require Owner/Admin/Developer role".into(),
                ));
            }
            let branch_name = payload["name"].as_str().unwrap_or("feature");
            let base_revision = payload["baseRevision"].as_str();

            let lore = lore_service(&state).await?;
            if repo_read_only(&lore, channel_id).await {
                return Ok(mirror_read_only_response());
            }
            rights.let_go();
            finish_earlier_changes(&state, &lore, channel_id).await;
            lore.create_branch(channel_id, branch_name, base_revision)
                .await?;

            Ok(Json(
        serde_json::json!({ "status": "ok", "branch": branch_name, "created_by": auth.user_id }),
    )
    .into_response())
        })
        .await
}

async fn merge_branch(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Path((channel_id, branch_name)): Path<(i64, String)>,
) -> Result<axum::response::Response> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_contributor(&state, channel_id, &auth).await?;
            // L8: branch management = Owner/Admin/Developer
            if !can_edit_lore(&state, auth.user_id).await {
                return Err(AppError::Forbidden(
                    "Lore branch operations require Owner/Admin/Developer role".into(),
                ));
            }
            // A merge lands a branch on the mainline, which is what approving
            // a review branch does, so it needs the same capability.
            if !can_lore(&state, auth.user_id, crate::lore_roles::CAP_APPROVE).await {
                return Err(AppError::Forbidden(
                    "Merging a branch requires the lore.approve capability".into(),
                ));
            }
            let lore = lore_service(&state).await?;
            if repo_read_only(&lore, channel_id).await {
                return Ok(mirror_read_only_response());
            }
            rights.let_go();
            finish_earlier_changes(&state, &lore, channel_id).await;
            lore.merge_branch(channel_id, &branch_name).await?;

            info!(channel_id, branch_name, "Branch merged via API");
            Ok(Json(
        serde_json::json!({ "status": "ok", "branch": branch_name, "merged_by": auth.user_id }),
    )
    .into_response())
        })
        .await
}

/// POST /repos/{channel_id}/review/{branch_name}/approve — merge a review
/// branch into mainline and retire it.
async fn approve_review_branch(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Path((channel_id, branch_name)): Path<(i64, String)>,
) -> Result<axum::response::Response> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_contributor(&state, channel_id, &auth).await?;
            if !can_lore(&state, auth.user_id, crate::lore_roles::CAP_APPROVE).await {
                return Err(AppError::Forbidden(
                    "Review approval requires the lore.approve capability".into(),
                ));
            }
            let lore = lore_service(&state).await?;
            if repo_read_only(&lore, channel_id).await {
                return Ok(mirror_read_only_response());
            }
            rights.let_go();
            finish_earlier_changes(&state, &lore, channel_id).await;
            lore.approve_review_branch(channel_id, &branch_name).await?;
            info!(channel_id, branch_name, "Review branch approved via API");
            Ok(Json(
        serde_json::json!({ "status": "ok", "branch": branch_name, "approved_by": auth.user_id }),
    )
    .into_response())
        })
        .await
}

/// POST /repos/{channel_id}/review/{branch_name}/reject — retire a review
/// branch without merging.
async fn reject_review_branch(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    time: Waiting,
    Path((channel_id, branch_name)): Path<(i64, String)>,
) -> Result<axum::response::Response> {
    refuse_guest_lore_file_change(&state, &auth)?;
    let admission = admit_change(&state, &auth, &time).await?;
    super::lore_auth::validate_current_capability(&state, &auth, channel_id, true).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, move |mut rights| async move {
            ensure_channel_contributor(&state, channel_id, &auth).await?;
            if !can_lore(&state, auth.user_id, crate::lore_roles::CAP_APPROVE).await {
                return Err(AppError::Forbidden(
                    "Review rejection requires the lore.approve capability".into(),
                ));
            }
            let lore = lore_service(&state).await?;
            if repo_read_only(&lore, channel_id).await {
                return Ok(mirror_read_only_response());
            }
            rights.let_go();
            finish_earlier_changes(&state, &lore, channel_id).await;
            lore.reject_review_branch(channel_id, &branch_name).await?;
            info!(channel_id, branch_name, "Review branch rejected via API");
            Ok(Json(
        serde_json::json!({ "status": "ok", "branch": branch_name, "rejected_by": auth.user_id }),
    )
    .into_response())
        })
        .await
}

// -- Health --

/// Owner answer 39: only a caller with a credential this server issued is told
/// whether Lore is on, off or failing. A guest login and a bot key count; so
/// does a valid connect token, because `wabi-sync` probes with the only
/// credential it holds. The extractor refuses everyone else: 401, or 403 for
/// a connect token whose holder is no longer in its repository.
async fn health_check(
    _caller: LoreProbeUser,
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let lore = state.lore_service.read().await;
    match lore.as_ref() {
        Some(service) => match service.health_check().await {
            Ok(_) => Json(serde_json::json!({ "status": "ok", "addon": "lore" })),
            Err(e) => {
                warn!(error = %e, "Lore health check failed");
                Json(serde_json::json!({ "status": "error", "addon": "lore" }))
            }
        },
        None => Json(serde_json::json!({ "status": "disabled", "addon": "lore" })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn streamed_snapshots_preserve_ranges_and_remove_private_files_on_completion_or_disconnect(
    ) {
        use std::io::Write;
        let mut temporary = tempfile::NamedTempFile::new().unwrap();
        temporary.write_all(b"0123456789").unwrap();
        let path = temporary.path().to_path_buf();
        let mut file = tokio::fs::File::from_std(temporary.as_file().try_clone().unwrap());
        file.seek(std::io::SeekFrom::Start(2)).await.unwrap();
        let body = snapshot_body(temporary, file, 3);
        assert_eq!(
            axum::body::to_bytes(body, 3).await.unwrap().as_ref(),
            b"234"
        );
        assert!(!path.exists());
        let temporary = tempfile::NamedTempFile::new().unwrap();
        let path = temporary.path().to_path_buf();
        let file = tokio::fs::File::from_std(temporary.as_file().try_clone().unwrap());
        drop(snapshot_body(temporary, file, 1));
        assert!(!path.exists());
    }

    #[test]
    fn signed_downloads_bind_channel_account_sign_in_path_and_expiry() {
        const KEY: &str = "fixture-key";
        let link = |change: fn(&mut SignedLink<'static>)| {
            let mut link = SignedLink { channel_id: 1, user_id: 2, sign_in: "a1.link", issued_at: 50, path: "a/b", revision: None, expires: 100 };
            change(&mut link);
            link
        };
        let signature = link(|_| {}).sign(KEY);
        assert!(link(|_| {}).verify(KEY, &signature));
        assert!(!link(|_| {}).verify("another-key", &signature));
        assert!(!link(|_| {}).verify(KEY, "not hex"));
        for change in [
            (|l| l.channel_id = 2) as fn(&mut SignedLink<'static>),
            |l| l.user_id = 3,
            |l| l.sign_in = "a2.link",
            |l| l.sign_in = "",
            |l| l.issued_at = 51,
            |l| l.path = "a_b",
            |l| l.expires = 101,
            // A head link cannot be pinned.
            |l| l.revision = Some("r1"),
        ] {
            assert!(!link(change).verify(KEY, &signature));
        }
        // A pinned link can be neither dropped back to head nor moved elsewhere.
        let pinned = link(|l| l.revision = Some("r1")).sign(KEY);
        assert!(link(|l| l.revision = Some("r1")).verify(KEY, &pinned));
        for change in [(|_| {}) as fn(&mut SignedLink<'static>), |l| l.revision = Some("r2"), |l| l.revision = Some("")] {
            assert!(!link(change).verify(KEY, &pinned));
        }
        // Neighbours cannot trade characters across their boundary.
        let split = link(|l| (l.path, l.revision) = ("b", Some("r1|a/"))).sign(KEY);
        assert!(!link(|l| l.revision = Some("r1")).verify(KEY, &split));
        let split = link(|l| l.sign_in = "a1.link|50").sign(KEY);
        assert!(!link(|l| l.sign_in = "a1.link|50").verify(KEY, &split));
    }

    #[tokio::test]
    async fn binding_path_with_leading_slash_promotes_successfully() {
        let tmp = tempfile::tempdir().unwrap();
        let service = stub_service(tmp.path());
        service.create_repo(226, 1, "bound").await.unwrap();
        let src = tmp.path().join("src.txt");
        tokio::fs::write(&src, b"hello").await.unwrap();
        // Bindings are stored as "/assets"; that is what the handler receives.
        let target = promote_target_path("/assets", "a.txt").unwrap();
        assert_eq!(target, "assets/a.txt");
        service
            .upload_file(226, src.to_str().unwrap(), &target, "promote", 7)
            .await
            .expect("a binding path with a leading slash must reach the engine as a relative path");
        assert_eq!(promote_target_path("/", "a.txt").unwrap(), "a.txt");
        assert!(promote_target_path("/a/../b", "a.txt").is_err());
    }

    // -- If-Match / ETag decision logic --

    #[test]
    fn if_match_absent_allows_anything() {
        assert!(check_if_match(None, None).unwrap().is_none());
        assert!(check_if_match(None, Some("abc".into())).unwrap() == Some("abc".into()));
    }

    #[test]
    fn if_match_empty_means_create_only() {
        // File exists → conflict; absent → OK.
        assert!(check_if_match(Some(""), Some("abc".into())).is_err());
        assert!(check_if_match(Some(""), None).unwrap().is_none());
    }

    #[test]
    fn if_match_matching_etag_passes() {
        let current = Some("etag123".to_string());
        assert!(check_if_match(Some("etag123"), current.clone()).unwrap() == current);
        // Header quoting/W-prefix is normalized.
        assert!(check_if_match(Some("\"etag123\""), current.clone()).unwrap() == current);
        assert!(check_if_match(Some("W/\"etag123\""), current).is_ok());
    }

    #[tokio::test]
    async fn if_match_stale_etag_conflicts() {
        let resp = check_if_match(Some("old"), Some("new".into())).unwrap_err();
        // 409 with the current etag in the body.
        let (parts, body) = resp.into_parts();
        assert_eq!(parts.status, axum::http::StatusCode::CONFLICT);
        let body = axum::body::to_bytes(body, 1024).await.unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["type"], "StaleEtag");
        assert_eq!(json["currentEtag"], "new");
    }

    #[test]
    fn if_match_star_requires_existence() {
        assert!(check_if_match(Some("*"), Some("x".into())).is_ok());
        assert!(check_if_match(Some("*"), None).is_err());
    }

    #[test]
    fn byte_range_parsing() {
        assert_eq!(parse_byte_range("bytes=0-9", 100), Some((0, 9)));
        assert_eq!(parse_byte_range("bytes=50-", 100), Some((50, 99)));
        assert_eq!(parse_byte_range("bytes=200-", 100), None);
        assert_eq!(parse_byte_range("bytes=9-0", 100), None);
    }

    // -- End-to-end through LoreService with a stub lore CLI --
    //
    // The stub emulates the lore CLI well enough to exercise the real
    // service: status lists real files from the working tree, commit emits
    // parseable metadata with a fresh signature per call.

    /// Bash stub standing in for the `lore` binary. Embedded-mode global
    // flags (`--offline --local`) are stripped first.
    const STUB_LORE: &str = r#"#!/usr/bin/env bash
ARGS=()
for a in "$@"; do
  case "$a" in --offline|--local) ;; *) ARGS+=("$a") ;; esac
done
cmd="${ARGS[0]:-}"
case "$cmd" in
  repository)
    echo "Repository created: ${ARGS[2]}"
    ;;
  status)
    find . -type f \
      ! -path './.lore/*' \
      ! -name '.wabi-repo.json' \
      ! -name '.wabiignore' \
      ! -name '.loreignore' \
      | sed 's|^\./||' | head -200
    ;;
  stage|push|sync|diff|lock)
    exit 0
    ;;
  commit)
    echo "Committing staged changes"
    echo "Committed 1/1 files"
    echo "Repository: 3f2a1b4c5d6e7f8a923b5e2b2f74fbe8"
    echo "Revision  : 1"
    echo "Signature : stub$RANDOM$RANDOM$RANDOM"
    echo "Branch    : main"
    echo "Date      : Wed, 16 Aug 2026 00:00:00 +0000"
    echo "    stub commit message"
    echo "Commit succeeded"
    ;;
  branch)
    if [ "${ARGS[1]}" = "list" ]; then
      echo "* main"
    fi
    ;;
  history)
    echo "Revision  : 1"
    echo "Signature : stubhash0001"
    echo "Branch    : main"
    echo "Date      : Wed, 16 Aug 2026 00:00:00 +0000"
    echo "    Initial revision"
    ;;
  *)
    exit 0
    ;;
esac
exit 0
"#;

    fn stub_service(data_dir: &std::path::Path) -> wabi_lore::LoreService {
        let stub_bin = data_dir.join("lore-stub.sh");
        #[cfg(unix)]
        crate::fake_program::install_program(&stub_bin, STUB_LORE);
        #[cfg(not(unix))]
        std::fs::write(&stub_bin, STUB_LORE).unwrap();
        wabi_lore::LoreService::new(wabi_lore::LoreConfig {
            enabled: true,
            mode: wabi_lore::LoreMode::Embedded,
            lore_server_url: "lore://localhost:10000".into(),
            lore_binary_path: stub_bin,
            lore_data_dir: data_dir.to_path_buf(),
            default_blob_max_size_mb: 1,
            recordings_channel_name: "Recordings".into(),
        })
    }

    #[test]
    fn pruned_revision_reads_map_to_not_found() {
        let missing = anyhow::Error::from(std::io::Error::from(std::io::ErrorKind::NotFound));
        assert!(matches!(content_read_error(missing), AppError::NotFound(_)));
        let other = anyhow::anyhow!("lore exploded");
        assert!(matches!(content_read_error(other), AppError::Anyhow(_)));
    }

    #[tokio::test]
    async fn upload_download_revision_and_conflict_flow() {
        let tmp = tempfile::tempdir().unwrap();
        let service = stub_service(tmp.path());
        let channel_id = 225i64;
        service
            .create_repo(channel_id, 1, "test-repo")
            .await
            .unwrap();

        // Upload v1.
        let src = tmp.path().join("src-v1.txt");
        tokio::fs::write(&src, b"version one").await.unwrap();
        let result = service
            .upload_file(channel_id, src.to_str().unwrap(), "docs/file.txt", "v1", 7)
            .await
            .unwrap();
        let rev1 = result.revision.hash.clone();
        assert!(
            !rev1.is_empty(),
            "stub commit output must yield a revision hash"
        );
        assert_eq!(
            result.file_info.etag.as_deref(),
            Some(wabi_lore::etag_for_bytes(b"version one").as_str())
        );

        // Head etag reflects the working tree.
        let head = service
            .head_etag(channel_id, "docs/file.txt")
            .await
            .unwrap();
        assert_eq!(
            head.as_deref(),
            Some(wabi_lore::etag_for_bytes(b"version one").as_str())
        );

        // Upload v2 (different revision).
        tokio::fs::write(&src, b"version two!").await.unwrap();
        let result2 = service
            .upload_file(channel_id, src.to_str().unwrap(), "docs/file.txt", "v2", 7)
            .await
            .unwrap();
        assert_ne!(result2.revision.hash, rev1);

        // Head serves v2; the revision cache serves v1 at its revision.
        let out = tmp.path().join("head.txt");
        service
            .download_file(channel_id, "docs/file.txt", out.to_str().unwrap(), None)
            .await
            .unwrap();
        assert_eq!(
            tokio::fs::read_to_string(&out).await.unwrap(),
            "version two!"
        );

        let out_v1 = tmp.path().join("v1.txt");
        service
            .download_file(
                channel_id,
                "docs/file.txt",
                out_v1.to_str().unwrap(),
                Some(&rev1),
            )
            .await
            .unwrap();
        assert_eq!(
            tokio::fs::read_to_string(&out_v1).await.unwrap(),
            "version one"
        );

        // Unknown revision → honest error, not silent head fallback.
        let missing = service
            .download_file(
                channel_id,
                "docs/file.txt",
                out.to_str().unwrap(),
                Some("nope"),
            )
            .await;
        assert!(missing.is_err());

        // Listing carries etags and excludes ignore-file sidecars.
        let files = service.list_files(channel_id, None).await.unwrap();
        let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"docs/file.txt"));
        assert!(!paths.contains(&".wabi-repo.json"));
        let listed = files.iter().find(|f| f.path == "docs/file.txt").unwrap();
        assert!(listed.etag.is_some());
        assert_eq!(listed.size, b"version two!".len() as u64);
    }

    #[tokio::test]
    async fn archive_zips_the_visible_working_tree() {
        use std::io::Read as _;

        let tmp = tempfile::tempdir().unwrap();
        let service = stub_service(tmp.path());
        let channel_id = 226i64;
        service
            .create_repo(channel_id, 1, "archive-test")
            .await
            .unwrap();

        let src = tmp.path().join("a.txt");
        tokio::fs::write(&src, b"alpha").await.unwrap();
        service
            .upload_file(channel_id, src.to_str().unwrap(), "docs/a.txt", "m1", 7)
            .await
            .unwrap();
        tokio::fs::write(&src, b"beta").await.unwrap();
        service
            .upload_file(
                channel_id,
                src.to_str().unwrap(),
                "docs/deep/b.txt",
                "m2",
                7,
            )
            .await
            .unwrap();

        let files = service.list_files(channel_id, None).await.unwrap();
        let archive = build_repo_zip(&service, channel_id, &files).await.unwrap();

        let mut zip = zip::ZipArchive::new(archive.as_file().try_clone().unwrap()).unwrap();
        let mut a = String::new();
        zip.by_name("docs/a.txt")
            .unwrap()
            .read_to_string(&mut a)
            .unwrap();
        assert_eq!(a, "alpha");
        let mut b = String::new();
        zip.by_name("docs/deep/b.txt")
            .unwrap()
            .read_to_string(&mut b)
            .unwrap();
        assert_eq!(b, "beta");
        // Internal metadata sidecars never ship in a project download.
        assert!(zip.by_name(".wabi-repo.json").is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn archive_refuses_a_file_replaced_by_a_symlink_after_listing() {
        let tmp = tempfile::tempdir().unwrap();
        let service = stub_service(tmp.path());
        let repo = service.create_repo(333, 1, "safe-archive").await.unwrap();
        std::fs::write(repo.working_tree.join("visible.txt"), b"original").unwrap();
        let files = service.list_files(333, None).await.unwrap();
        let canary = tmp.path().join("outside-secret");
        std::fs::write(&canary, b"outside-secret-canary").unwrap();
        std::fs::remove_file(repo.working_tree.join("visible.txt")).unwrap();
        std::os::unix::fs::symlink(&canary, repo.working_tree.join("visible.txt")).unwrap();
        let archive = build_repo_zip(&service, 333, &files).await.unwrap();
        let mut zip = zip::ZipArchive::new(archive.as_file().try_clone().unwrap()).unwrap();
        assert!(zip.by_name("visible.txt").is_err());
    }

    #[tokio::test]
    async fn ignored_upload_leaves_no_bytes_and_no_branch_rot() {
        let tmp = tempfile::tempdir().unwrap();
        let service = stub_service(tmp.path());
        let channel_id = 226i64;
        service
            .create_repo(channel_id, 1, "test-repo")
            .await
            .unwrap();

        let src = tmp.path().join("node_modules-payload");
        tokio::fs::write(&src, b"junk").await.unwrap();
        let err = service
            .upload_file(
                channel_id,
                src.to_str().unwrap(),
                "node_modules/pkg/index.js",
                "bad",
                7,
            )
            .await;
        assert!(
            err.is_err(),
            "node_modules is ignored by the seeded .wabiignore"
        );

        // The working tree must stay clean — the old code copied first.
        let leaked = service
            .list_files(channel_id, Some("node_modules"))
            .await
            .unwrap();
        assert!(
            leaked.is_empty(),
            "rejected upload must not leave bytes behind"
        );
    }

    /// The device setup flow: stage N files WITHOUT committing, then seal the
    /// whole batch with one snapshot — so importing a folder produces ONE
    /// revision ("Initial import"), not one revision per file.
    #[tokio::test]
    async fn staged_batch_push_seals_into_single_snapshot_commit() {
        let tmp = tempfile::tempdir().unwrap();
        let service = stub_service(tmp.path());
        let channel_id = 228i64;
        service
            .create_repo(channel_id, 1, "test-repo")
            .await
            .unwrap();

        let a = tmp.path().join("a.txt");
        tokio::fs::write(&a, b"alpha").await.unwrap();
        let b = tmp.path().join("b.txt");
        tokio::fs::write(&b, b"beta").await.unwrap();
        let fa = service
            .stage_file(channel_id, a.to_str().unwrap(), "docs/a.txt")
            .await
            .unwrap();
        service
            .stage_file(channel_id, b.to_str().unwrap(), "src/b.txt")
            .await
            .unwrap();
        assert_eq!(fa.status, "staged");
        assert!(fa.etag.is_some(), "staged files carry etags");

        // Both files are visible in the working tree before any commit.
        let files = service.list_files(channel_id, None).await.unwrap();
        let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"docs/a.txt") && paths.contains(&"src/b.txt"));

        // Seal the batch — ONE revision for the whole push.
        let rev = service
            .commit_staged(channel_id, "Initial import (2 files)", 7)
            .await
            .unwrap();
        assert!(!rev.hash.is_empty(), "snapshot must yield a revision hash");

        // Head content survived the seal.
        let out = tmp.path().join("out.txt");
        service
            .download_file(channel_id, "docs/a.txt", out.to_str().unwrap(), None)
            .await
            .unwrap();
        assert_eq!(tokio::fs::read_to_string(&out).await.unwrap(), "alpha");
    }

    /// Server builds never enable the Lore crate's private Git fixtures:
    /// rejecting a filesystem source must preserve the empty registration.
    #[tokio::test]
    async fn git_import_refuses_local_source_without_replacing_auto_created_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let service = stub_service(tmp.path());
        let channel_id = 229i64;
        let original = service.create_repo(channel_id, 1, "auto").await.unwrap();
        let source = tmp.path().join("private-upstream");
        tokio::fs::create_dir_all(&source).await.unwrap();
        tokio::fs::write(source.join("private-canary"), b"never import host files").await.unwrap();
        assert!(service.import_from_git(channel_id, 1, "imported", source.to_str().unwrap(), |_| async { Ok(()) }).await.is_err());
        let retained = service.get_repo(channel_id).await.unwrap();
        assert_eq!(retained.id, original.id);
        assert_eq!(retained.working_tree, original.working_tree);
        assert!(service.list_files(channel_id, None).await.unwrap().is_empty());
        assert_eq!(tokio::fs::read(source.join("private-canary")).await.unwrap(), b"never import host files");
    }
}
