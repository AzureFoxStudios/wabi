//! One-use admission grants, deliberately not account/admin bearer tokens.
//! Persist only SHA-256 digests. Corrupt grant state fails closed. Consumption
//! is durable before account creation; a failed creation may burn a grant, but
//! must never make it reusable after a crash.
//!
//! The list keeps the shape an older version reads, so that going back to one
//! lets in exactly who may come in: "no end" is a date far away, "no limit" a
//! number nobody reaches. What only the owner's list shows is in
//! `crate::invite_notes`.
//!
//! The secret of a link is made from the server's own key and the link's id, so
//! the owner can copy it again although only its digest is stored.
use crate::{
    error::{AppError, Result},
    state::AppState,
};
use axum::{
    extract::{ConnectInfo, Path as RoutePath, State},
    http::HeaderMap,
    routing::{delete, get, post},
    Json, Router,
};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};
use wabidb::engine::wabi_store::WabiStore;

pub(crate) static GRANTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grant {
    id: String,
    digest: String,
    created_by: i64,
    expires_at: i64,
    /// Every use is gone.
    consumed: bool,
    revoked: bool,
    /// How many people it lets in. Written only for a link for a group, so a
    /// list without one is still read by an older version.
    #[serde(default = "one", skip_serializing_if = "is_one")]
    uses: u32,
    /// How many of a group's uses are gone.
    #[serde(default, skip_serializing_if = "is_zero")]
    used: u32,
    /// The listed role everybody gets who comes in with it. Never a staff rank.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    role_id: Option<String>,
}
fn one() -> u32 { 1 }
fn is_one(uses: &u32) -> bool { *uses == 1 }
fn is_zero(used: &u32) -> bool { *used == 0 }
/// The most people one link lets in, unless it has no limit.
pub(crate) const MAX_USES: u32 = 500;
/// No limit.
const NO_LIMIT: u32 = u32::MAX;
/// No end: the last second of the year 9999, which every version and page can read.
const FOREVER: i64 = 253_402_300_799;
/// 365 days.
const MAX_HOURS: u32 = 8760;
/// Links that still let somebody in, and all that are listed.
const MAX_OPEN: usize = 1000;
const MAX_LISTED: usize = 5000;

/// What became of a link, in the words of the list and of the friend's page.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Standpoint {
    Waiting,
    Used,
    RanOut,
    TakenBack,
}
impl Grant {
    fn stands(&self, now: i64, owner: Option<i64>) -> Standpoint {
        if self.revoked {
            Standpoint::TakenBack
        } else if self.consumed {
            Standpoint::Used
        } else if now >= self.expires_at {
            Standpoint::RanOut
        } else if owner != Some(self.created_by) {
            // A handover ends them. This holds also when it could not.
            Standpoint::TakenBack
        } else {
            Standpoint::Waiting
        }
    }
    /// How many came in with it. A link for one notes no number, as before.
    fn came_in(&self) -> u32 {
        if self.uses == 1 { u32::from(self.consumed) } else { self.used }
    }
}
/// The secret of this link. Whoever has the server's key can sign in as anybody
/// anyway, so this gives nothing away that the key does not.
fn secret_of(key: &str, id: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("HMAC takes any key size");
    // Sessions are signed with the same key; the NUL keeps this text from ever being one.
    mac.update(b"wabi-invitation\0");
    mac.update(id.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Registry {
    version: u32,
    grants: Vec<Grant>,
}
fn path(data: &str) -> PathBuf {
    Path::new(data).join("join-invites-v1.json")
}
fn load(data: &str) -> Result<Registry> {
    match fs::read(path(data)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Registry {
            version: 1,
            grants: vec![],
        }),
        Err(e) => Err(AppError::Internal(format!(
            "Cannot read invitation registry: {e}"
        ))),
        Ok(bytes) => {
            let registry: Registry = serde_json::from_slice(&bytes).map_err(|_| {
                AppError::Internal("Invitation registry is damaged; admission refused".into())
            })?;
            if registry.version != 1 {
                return Err(AppError::Internal(
                    "Unsupported invitation registry version".into(),
                ));
            }
            Ok(registry)
        }
    }
}
/// For Admin › Rules overview.
pub(crate) fn file_reads(data_dir: &str) -> bool {
    load(data_dir).is_ok()
}

fn save(data: &str, registry: &Registry) -> Result<()> {
    let temporary = Path::new(data).join(format!(".join-invites-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&temporary)?;
        file.write_all(&serde_json::to_vec(registry)?)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path(data))?;
        #[cfg(unix)]
        {
            fs::File::open(data)?.sync_all()?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result.map_err(|e| AppError::Internal(format!("Cannot commit invitation state: {e}")))
}
fn digest(token: &str) -> Result<String> {
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(not_usable());
    }
    Ok(hex::encode(Sha256::digest(token.as_bytes())))
}
/// Constant-time equality of fixed-size digests; no plaintext secrets on disk.
fn is_for(grant: &Grant, digest: &str) -> bool {
    grant.digest.len() == digest.len()
        && grant
            .digest
            .bytes()
            .zip(digest.bytes())
            .fold(0u8, |d, (a, b)| d | (a ^ b))
            == 0
}
fn usable(grant: &Grant, digest: &str, now: i64) -> bool {
    is_for(grant, digest) && !grant.consumed && !grant.revoked && now < grant.expires_at
}
pub(crate) fn not_usable() -> AppError {
    AppError::Forbidden("Invitation is invalid, expired, revoked or already used".into())
}
/// What somebody who comes with an invitation is told by nobody but the server.
pub(crate) struct Invitation {
    pub id: String,
    pub made_by: i64,
    pub uses: u32,
    pub role_id: Option<String>,
}
/// This invitation, if it can still be used. Caller holds GRANTS.
pub(crate) fn find(data: &str, token: &str) -> Result<Option<Invitation>> {
    let hash = digest(token)?;
    let now = chrono::Utc::now().timestamp();
    Ok(load(data)?.grants.into_iter().find(|grant| usable(grant, &hash, now))
        .map(|grant| Invitation { id: grant.id, made_by: grant.created_by, uses: grant.uses, role_id: grant.role_id }))
}
/// What the door of private access asks about an invitation.
pub(crate) struct Standing {
    pub made_by: i64,
    pub revoked: bool,
}
/// Every invitation that is still listed, by its id.
pub(crate) fn standing(data: &str) -> Result<std::collections::HashMap<String, Standing>> {
    Ok(load(data)?.grants.into_iter().map(|grant| (grant.id, Standing { made_by: grant.created_by, revoked: grant.revoked })).collect())
}
/// End every unused invitation of this person: they no longer own the server.
/// Caller holds GRANTS. A damaged list lets nobody in, so there is nothing to
/// end in it. An error says that the door of private access could not note it.
pub(crate) fn end_all_of(data: &str, door: &crate::invite_door::InviteDoor, maker: i64) -> Result<()> {
    let Ok(mut registry) = load(data) else {
        tracing::error!("the list of invitations cannot be read; nobody gets in with one until it is repaired");
        return Ok(());
    };
    let unused = |grant: &Grant| grant.created_by == maker && !grant.consumed && !grant.revoked;
    let ended: Vec<&str> = registry.grants.iter().filter(|grant| unused(grant)).map(|grant| grant.id.as_str()).collect();
    if ended.is_empty() {
        return Ok(());
    }
    let noted = door.end(&ended);
    for grant in registry.grants.iter_mut().filter(|grant| unused(grant)) {
        grant.revoked = true;
    }
    save(data, &registry)?;
    noted.map(|_| ())
}
/// Caller holds GRANTS through policy evaluation and this commit. True when this
/// was the last use.
pub(crate) fn consume(data: &str, token: &str) -> Result<bool> {
    let hash = digest(token)?;
    let mut registry = load(data)?;
    let now = chrono::Utc::now().timestamp();
    let grant = registry
        .grants
        .iter_mut()
        .find(|grant| usable(grant, &hash, now))
        .ok_or_else(not_usable)?;
    grant.used = grant.used.saturating_add(1);
    grant.consumed = grant.used >= grant.uses;
    // As an older version writes it.
    if grant.uses == 1 { grant.used = 0; }
    let spent = grant.consumed;
    save(data, &registry)?;
    Ok(spent)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    /// Hours from now. Left out only with `forever`.
    #[serde(default)]
    expires_in_hours: Option<u32>,
    #[serde(default)]
    forever: bool,
    /// How many people it lets in: 1 when it is left out.
    #[serde(default = "one")]
    uses: u32,
    /// Instead of `uses`.
    #[serde(default)]
    no_limit: bool,
    /// Who it is for, for the owner's own list.
    #[serde(default, rename = "for")]
    for_whom: String,
    /// The listed role each of them gets.
    #[serde(default)]
    role_id: Option<String>,
    /// The public half of a key that came with the invitation. Whoever holds the
    /// private half can reach what joining needs over private access, from
    /// anywhere. The private half never comes here.
    #[serde(default)]
    door_key: Option<String>,
    /// The page's own number for this wish. An answer can get lost after the link
    /// was made; the same number gives the same link again, not a second one.
    #[serde(default)]
    once: Option<String>,
}
/// What to change on a link that is there. What is left out stays.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    #[serde(default, rename = "for")]
    for_whom: Option<String>,
    /// Hours from now.
    #[serde(default)]
    expires_in_hours: Option<u32>,
    #[serde(default)]
    forever: bool,
    /// How many more people it lets in from now on. Counted here and not on the
    /// page: somebody may join while the owner is choosing.
    #[serde(default)]
    places: Option<u32>,
    #[serde(default)]
    no_limit: bool,
    /// Let people in without the role; its own may be gone.
    #[serde(default)]
    no_role: bool,
}
fn end(hours: Option<u32>, forever: bool, now: i64) -> Result<Option<i64>> {
    match hours {
        Some(_) if forever => Err(AppError::BadRequest("Choose hours or forever".into())),
        None => Ok(forever.then_some(FOREVER)),
        Some(hours) if (1..=MAX_HOURS).contains(&hours) => Ok(Some(now + i64::from(hours) * 3600)),
        Some(_) => Err(AppError::BadRequest("An invitation lasts 1 to 8760 hours, or forever".into())),
    }
}
fn people(number: u32) -> Result<u32> {
    if (1..=MAX_USES).contains(&number) { return Ok(number); }
    Err(AppError::BadRequest("An invitation lets in 1 to 500 people, or has no limit".into()))
}
/// A name on one line, without marks nobody sees.
fn for_whom(typed: &str) -> Result<String> {
    let name = typed.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.chars().count() > crate::invite_notes::LONGEST_NAME || name.chars().any(char::is_control) {
        return Err(AppError::BadRequest("The name of who an invitation is for has at most 80 characters".into()));
    }
    Ok(name)
}
/// The key as the lists write it, if private access can let it in.
async fn door_key(state: &AppState, typed: &str) -> Result<String> {
    let key = wabi_tailcat::device_key(typed).map_err(|error| AppError::BadRequest(error.to_string()))?;
    if !state.tailcat.status().await.enabled {
        return Err(AppError::Conflict("Private access is switched off".into()));
    }
    if state.tailcat.keys().iter().any(|device| wabi_tailcat::device_key(&device.public_key).is_ok_and(|held| held == key)) {
        return Err(AppError::Conflict("This key belongs to a device".into()));
    }
    Ok(key)
}
/// A number the page made up, if it is one.
fn once(number: &str) -> Result<&str> {
    if (16..=64).contains(&number.len()) && number.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') { return Ok(number); }
    Err(AppError::BadRequest("The number of a wish has 16 to 64 letters and digits".into()))
}
async fn owner(state: &Arc<AppState>, headers: &HeaderMap) -> Result<i64> {
    let actor = super::admin::admin_auth(headers, state)
        .await
        .map_err(|_| AppError::Forbidden("Owner access required to manage invitations".into()))?;
    if *state.owner_user_id.read().await != Some(actor) {
        return Err(AppError::Forbidden(
            "Owner access required to manage invitations".into(),
        ));
    }
    Ok(actor)
}
pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/", get(list).post(create))
        .route("/look", post(look))
        .route("/{id}", delete(revoke).patch(change))
        .route("/{id}/link", post(copy_again))
        .route("/{id}/remove", post(remove))
        .with_state(state)
}
async fn create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<Create>,
) -> Result<Json<Value>> {
    let actor = owner(&state, &headers).await?;
    let uses = if request.no_limit { NO_LIMIT } else { people(request.uses)? };
    let named = for_whom(&request.for_whom)?;
    let wish = request.once.as_deref().map(once).transpose()?;
    end(request.expires_in_hours, request.forever, 0)?
        .ok_or_else(|| AppError::BadRequest("Say how long the invitation lasts".into()))?;
    if let Some(role) = &request.role_id {
        if !super::server_center::community_role_exists(&state, role).await {
            return Err(AppError::BadRequest("Choose a role from the current list".into()));
        }
    }
    let door_key = match &request.door_key {
        Some(typed) => Some(door_key(&state, typed).await?),
        None => None,
    };
    let guard = GRANTS.lock().await;
    // Asked again: the server may have been handed over while this waited.
    if !state.is_owner(actor).await {
        return Err(AppError::Forbidden("Owner access required to manage invitations".into()));
    }
    let now = chrono::Utc::now().timestamp();
    let mut registry = load(&state.config.data_dir)?;
    // Made before, and only the answer got lost. One that lets nobody in any more stays ended.
    let before = wish.and_then(|number| state.invite_notes.made_for(number)).and_then(|id| {
        registry.grants.iter().find(|grant| grant.id == id && grant.stands(now, Some(actor)) == Standpoint::Waiting).cloned()
    });
    let fresh = before.is_none();
    let grant = match before {
        Some(grant) => grant,
        None => {
            room_for_one_more(&registry, now, actor)?;
            if registry.grants.len() >= MAX_LISTED {
                return Err(AppError::Conflict("The list of invitations is full. Remove old ones first".into()));
            }
            let id = uuid::Uuid::new_v4().to_string();
            Grant {
                digest: digest(&secret_of(&state.config.jwt_secret, &id))?,
                id,
                created_by: actor,
                // Counted from now and not from before the wait.
                expires_at: end(request.expires_in_hours, request.forever, now)?.unwrap_or(FOREVER),
                consumed: false,
                revoked: false,
                uses,
                used: 0,
                role_id: request.role_id,
            }
        }
    };
    let Grant { id, expires_at, uses, role_id, .. } = grant.clone();
    if let Some(key) = &door_key {
        state.invite_door.add(&id, key, expires_at, uses == 1, actor)?;
    }
    if fresh {
        registry.grants.push(grant);
        save(&state.config.data_dir, &registry)?;
        let listed: std::collections::HashSet<&str> = registry.grants.iter().map(|grant| grant.id.as_str()).collect();
        state.invite_notes.made(&id, &named, wish, |id| listed.contains(id));
    }
    let token = secret_of(&state.config.jwt_secret, &id);
    let mut answer = json!({"id":id,"token":token,"expiresAt":expires_at,"uses":uses,"forever":expires_at >= FOREVER,"noLimit":uses == NO_LIMIT});
    if let Some(role) = role_id { answer["roleId"] = json!(role); }
    // Somebody may join while this waits for the door.
    drop(guard);
    if let Some(key) = &door_key {
        state.tailcat.invitations_changed();
        match state.tailcat.invited_address(key).await {
            Ok(at) => answer["door"] = json!(at),
            Err(error) => {
                // Nobody has it yet, and it would not get anybody in.
                let _guard = GRANTS.lock().await;
                take_back(&state, &id)?;
                return Err(AppError::ServiceUnavailable(format!("The way in from other homes did not open: {error}")));
            }
        }
    }
    Ok(Json(answer))
}
/// So many links can let somebody in at the same time.
fn room_for_one_more(registry: &Registry, now: i64, owner: i64) -> Result<()> {
    if registry.grants.iter().filter(|grant| grant.stands(now, Some(owner)) == Standpoint::Waiting).count() >= MAX_OPEN {
        return Err(AppError::Conflict("Too many open invitations. Take one back first".into()));
    }
    Ok(())
}
/// Why a good link lets nobody in at the moment.
fn joining_is_closed(state: &AppState) -> Result<bool> {
    Ok(super::auth::sign_up_rule(state)?.closed || state.seen_files.is_waiting())
}
async fn list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Result<Json<Value>> {
    let actor = owner(&state, &headers).await?;
    let (registry, notes) = {
        let _guard = GRANTS.lock().await;
        (load(&state.config.data_dir)?, state.invite_notes.all())
    };
    let now = chrono::Utc::now().timestamp();
    let from_afar = state.invite_door.invitations();
    let mut names = std::collections::HashMap::new();
    let mut invites = Vec::with_capacity(registry.grants.len());
    for grant in &registry.grants {
        let note = notes.as_ref().and_then(|notes| notes.of(&grant.id));
        let role_gone = match &grant.role_id {
            Some(role) => !super::server_center::community_role_exists(&state, role).await,
            None => false,
        };
        let same_key = digest(&secret_of(&state.config.jwt_secret, &grant.id)).is_ok_and(|digest| is_for(grant, &digest));
        let mut one = json!({
            "id": grant.id, "state": grant.stands(now, Some(actor)), "expiresAt": grant.expires_at, "forever": grant.expires_at >= FOREVER,
            "uses": grant.uses, "noLimit": grant.uses == NO_LIMIT, "used": grant.came_in(), "consumed": grant.consumed, "revoked": grant.revoked,
            "roleId": grant.role_id, "roleGone": role_gone, "fromAfar": from_afar.contains(&grant.id),
            // A link an older version made has a secret nobody knows any more; so has one from before the server's key was changed.
            "copy": if same_key { "ready" } else if note.is_some_and(|note| note.made_at > 0) { "key_changed" } else { "older" },
        });
        // Nothing is said about what is not known: a link an older version made, or notes that cannot be read.
        if let Some(note) = note {
            one["for"] = json!(note.for_whom);
            if note.made_at > 0 { one["madeAt"] = json!(note.made_at); }
            one["opened"] = json!(note.opened);
            if note.last_opened_at > 0 { one["lastOpenedAt"] = json!(note.last_opened_at); }
            let mut joined = Vec::with_capacity(note.joined.len());
            for person in &note.joined {
                if let std::collections::hash_map::Entry::Vacant(unknown) = names.entry(person.user_id) {
                    // Without a name: the account is gone.
                    unknown.insert(state.wdb.get_user(person.user_id as u64).await?.map(|user| user.username));
                }
                joined.push(json!({"userId": person.user_id, "at": person.at, "name": names[&person.user_id]}));
            }
            one["joined"] = json!(joined);
        }
        invites.push(one);
    }
    // The page counts with this clock: its own may be a day off.
    Ok(Json(json!({"invites": invites, "now": now, "joiningClosed": joining_is_closed(&state)?, "notesUnreadable": notes.is_none()})))
}
#[derive(Deserialize)]
struct Look {
    token: String,
}
/// What the friend's page asks before anybody types: does this link still work?
/// The secret comes in the body, so it stands in no log of addresses. Whoever does
/// not have one learns nothing, and nobody is asked who they are.
async fn look(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    Json(request): Json<Look>,
) -> Result<Json<Value>> {
    if !state.invite_notes.may_look(crate::login_guard::Source::home(&state, &headers, peer)) {
        return Err(AppError::TooManyRequests("Too many questions about invitations. Try again later".into()));
    }
    let Ok(hash) = digest(&request.token) else { return Ok(Json(json!({"state": "unknown"}))) };
    let found = {
        let _guard = GRANTS.lock().await;
        let found = load(&state.config.data_dir)?.grants.into_iter().find(|grant| is_for(grant, &hash));
        if let Some(grant) = &found { state.invite_notes.opened(&grant.id); }
        found
    };
    let Some(grant) = found else { return Ok(Json(json!({"state": "unknown"}))) };
    let stands = grant.stands(chrono::Utc::now().timestamp(), *state.owner_user_id.read().await);
    if stands == Standpoint::Waiting {
        if joining_is_closed(&state)? { return Ok(Json(json!({"state": "closed"}))); }
        // `handle_register` refuses it too: what the link was for is gone.
        if let Some(role) = &grant.role_id {
            if !super::server_center::community_role_exists(&state, role).await { return Ok(Json(json!({"state": "unknown"}))); }
        }
    }
    let mut answer = json!({"state": stands});
    if stands == Standpoint::RanOut { answer["ranOutAt"] = json!(grant.expires_at); }
    Ok(Json(answer))
}
/// The same link once more, for its owner.
async fn copy_again(State(state): State<Arc<AppState>>, headers: HeaderMap, RoutePath(id): RoutePath<String>) -> Result<Json<Value>> {
    let actor = owner(&state, &headers).await?;
    let _guard = GRANTS.lock().await;
    let registry = load(&state.config.data_dir)?;
    let grant = registry.grants.iter().find(|grant| grant.id == id).ok_or_else(unknown)?;
    if grant.stands(chrono::Utc::now().timestamp(), Some(actor)) != Standpoint::Waiting {
        return Err(AppError::Conflict("This invitation lets nobody in any more".into()));
    }
    let token = secret_of(&state.config.jwt_secret, &id);
    if !is_for(grant, &digest(&token)?) {
        return Err(AppError::Conflict("This link cannot be made again. Make a new one".into()));
    }
    Ok(Json(json!({"id": id, "token": token, "expiresAt": grant.expires_at, "uses": grant.uses})))
}
fn unknown() -> AppError {
    AppError::BadRequest("Unknown invitation".into())
}
async fn change(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    RoutePath(id): RoutePath<String>,
    Json(wanted): Json<Change>,
) -> Result<Json<Value>> {
    let actor = owner(&state, &headers).await?;
    let named = wanted.for_whom.as_deref().map(for_whom).transpose()?;
    let more = match wanted.places {
        Some(_) if wanted.no_limit => return Err(AppError::BadRequest("Choose a number of people or no limit".into())),
        Some(places) => Some(people(places)?),
        None => wanted.no_limit.then_some(NO_LIMIT),
    };
    let _guard = GRANTS.lock().await;
    if !state.is_owner(actor).await {
        return Err(AppError::Forbidden("Owner access required to manage invitations".into()));
    }
    let now = chrono::Utc::now().timestamp();
    let until = end(wanted.expires_in_hours, wanted.forever, now)?;
    let mut registry = load(&state.config.data_dir)?;
    let at = registry.grants.iter().position(|grant| grant.id == id).ok_or_else(unknown)?;
    let before = registry.grants[at].clone();
    if until.is_some() || more.is_some() || wanted.no_role {
        // Whoever owned the server before made it, or it was taken back: that is final.
        if before.revoked || before.created_by != actor {
            return Err(AppError::Conflict("This invitation was taken back. Make a new one".into()));
        }
        let mut next = before.clone();
        if let Some(until) = until { next.expires_at = until; }
        if let Some(more) = more {
            next.used = before.came_in();
            next.uses = next.used.saturating_add(more);
            next.consumed = next.used >= next.uses;
            // As an older version writes it.
            if next.uses == 1 { next.used = 0; }
        }
        if wanted.no_role { next.role_id = None; }
        let opens = next.stands(now, Some(actor)) == Standpoint::Waiting;
        if opens && before.stands(now, Some(actor)) != Standpoint::Waiting { room_for_one_more(&registry, now, actor)?; }
        // Its key to private access goes along. Before the save: a key without an
        // open invitation reaches nothing but the page for joining.
        if opens { state.invite_door.renew(&id, next.expires_at, next.uses == 1, actor)?; }
        registry.grants[at] = next;
        save(&state.config.data_dir, &registry)?;
        state.tailcat.invitations_changed();
    }
    if let Some(name) = named {
        state.invite_notes.is_for(&id, &name).map_err(|error| AppError::Internal(format!("The name on an invitation: {error}")))?;
    }
    Ok(Json(json!({"changed": id})))
}
/// Out of the list, for good. Only what lets nobody in any more.
async fn remove(State(state): State<Arc<AppState>>, headers: HeaderMap, RoutePath(id): RoutePath<String>) -> Result<Json<Value>> {
    let actor = owner(&state, &headers).await?;
    let _guard = GRANTS.lock().await;
    let mut registry = load(&state.config.data_dir)?;
    let at = registry.grants.iter().position(|grant| grant.id == id).ok_or_else(unknown)?;
    if registry.grants[at].stands(chrono::Utc::now().timestamp(), Some(actor)) == Standpoint::Waiting {
        return Err(AppError::Conflict("This invitation still lets somebody in. Take it back first".into()));
    }
    // Before the save, or a stop in between would open its key again.
    state.invite_door.forget(&id, registry.grants[at].revoked);
    registry.grants.remove(at);
    save(&state.config.data_dir, &registry)?;
    state.invite_notes.removed(&id);
    state.tailcat.invitations_changed();
    Ok(Json(json!({"removed": id})))
}
async fn revoke(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    RoutePath(id): RoutePath<String>,
) -> Result<Json<Value>> {
    owner(&state, &headers).await?;
    let _guard = GRANTS.lock().await;
    take_back(&state, &id)?;
    Ok(Json(json!({"revoked":id})))
}
/// For good: the door of private access notes it for itself, because this list forgets an
/// invitation whose time is up. Caller holds GRANTS.
fn take_back(state: &AppState, id: &str) -> Result<()> {
    let mut registry = load(&state.config.data_dir)?;
    let noted = state.invite_door.end(&[id]);
    match registry.grants.iter_mut().find(|g| g.id == id) {
        Some(grant) => {
            grant.revoked = true;
            save(&state.config.data_dir, &registry)?;
        }
        None if !matches!(noted, Ok(false)) => {}
        None => return Err(unknown()),
    }
    state.tailcat.invitations_changed();
    noted.map(|_| ())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn grant() -> Grant {
        Grant {
            id: "test".into(),
            digest: digest(&"ab".repeat(32)).unwrap(),
            created_by: 1,
            expires_at: 100,
            consumed: false,
            revoked: false,
            uses: 1,
            used: 0,
            role_id: None,
        }
    }
    /// A server without links for groups keeps a list that an older version reads.
    #[test]
    fn a_link_for_one_is_written_as_before_and_one_for_a_group_ends_with_its_last_use() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let mut single = grant();
        single.expires_at = chrono::Utc::now().timestamp() + 60;
        let group = Grant { id: "group".into(), digest: digest(&"cd".repeat(32)).unwrap(), uses: 2, role_id: Some("community-a".into()), ..single.clone() };
        save(root, &Registry { version: 1, grants: vec![single.clone()] }).unwrap();
        consume(root, &"ab".repeat(32)).unwrap();
        let text = fs::read_to_string(path(root)).unwrap();
        assert!(!text.contains("use") && !text.contains("role"), "{text}");
        save(root, &Registry { version: 1, grants: vec![single, group] }).unwrap();
        for _ in 0..2 {
            assert_eq!(find(root, &"cd".repeat(32)).unwrap().unwrap().role_id.as_deref(), Some("community-a"));
            consume(root, &"cd".repeat(32)).unwrap();
        }
        assert!(find(root, &"cd".repeat(32)).unwrap().is_none());
        assert!(consume(root, &"cd".repeat(32)).is_err());
    }
    #[test]
    fn rejects_expiry_boundary_wrong_token_and_revocation() {
        let mut g = grant();
        let hash = digest(&"ab".repeat(32)).unwrap();
        assert!(usable(&g, &hash, 99));
        assert!(!usable(&g, &hash, 100));
        assert!(!usable(&g, &digest(&"cd".repeat(32)).unwrap(), 0));
        g.revoked = true;
        assert!(!usable(&g, &hash, 0));
        g.revoked = false;
        g.consumed = true;
        assert!(!usable(&g, &hash, 0));
    }
    #[test]
    fn corruption_is_not_an_empty_registry() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        fs::write(path(root), "broken").unwrap();
        assert!(load(root).is_err());
    }
    #[test]
    fn consumption_survives_reload_and_never_stores_the_token() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let token = "ab".repeat(32);
        let mut g = grant();
        g.expires_at = chrono::Utc::now().timestamp() + 60;
        save(
            root,
            &Registry {
                version: 1,
                grants: vec![g],
            },
        )
        .unwrap();
        assert!(!fs::read_to_string(path(root)).unwrap().contains(&token));
        consume(root, &token).unwrap();
        assert!(load(root).unwrap().grants[0].consumed);
        assert!(consume(root, &token).is_err());
    }
}
