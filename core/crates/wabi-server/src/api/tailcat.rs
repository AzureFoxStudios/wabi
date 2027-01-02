//! Tailcat private-access addon routes (`/api/addons/tailcat/...`).
//!
//! Contract (docs/plans/2026-09-01-tailcat-private-access.md):
//! - turning ON requires an explicit `{confirm: true}` body (cognitive
//!   friction — plain-language consequences live in the admin panel UI);
//! - turning OFF is an instant kill-switch with no ceremony;
//! - registered members register their own client keys (self-service);
//!   guests and bots are refused (owner's answer 13, 2026-12-11), and only
//!   admins list/revoke keys;
//! - `/connect` is for registered members only: a guest or bot learns
//!   nothing from it, not even whether the pipe is enabled (the add-on list,
//!   `GET /api/addons` and `GET /api/addons/tailcat`, still shows any
//!   signed-in user whether private access is on). A registered
//!   member gets their dial address iff the pipe is enabled AND they hold a
//!   registered key — pipe possession is never auth.

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

use crate::adapter::WdbAdapter;
use crate::auth_extractor::AuthUser;
use crate::bot_registry::BotRegistry;
use crate::error::{AppError, Result};
use crate::state::AppState;

use super::admin::admin_auth;

/// Map an admin_auth rejection to the AppError with the same status code.
fn gate(resp: axum::response::Response) -> AppError {
    match resp.status() {
        axum::http::StatusCode::FORBIDDEN => AppError::Forbidden("Admin access required".into()),
        _ => AppError::Unauthorized("Authentication required".into()),
    }
}

/// What an account is, for private access. Only `Member` may use it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PrivateAccessStanding {
    Member,
    Guest,
    Bot,
    NoAccount,
    /// A member whose account is switched off (`is_active == false`).
    Inactive,
    Unknown,
}

/// Read an account's standing for private access. A password-less row is a
/// guest (as in `auth.rs` and `field.rs`); a lookup error is `Unknown`, which
/// the routes refuse with a server error rather than the members-only 403
/// (`member_gate`). A switched-off member is `Inactive`, read after the bot and guest checks (owner's answer P1).
pub(crate) async fn private_access_standing(
    wdb: &WdbAdapter,
    bots: &BotRegistry,
    user_id: i64,
) -> PrivateAccessStanding {
    use wabidb::engine::wabi_store::WabiStore;
    if user_id <= 0 {
        return PrivateAccessStanding::NoAccount;
    }
    let user_id = user_id as u64;
    if bots.is_bot(user_id).await {
        return PrivateAccessStanding::Bot;
    }
    match wdb.get_user(user_id).await {
        Ok(None) => PrivateAccessStanding::NoAccount,
        Err(_) => PrivateAccessStanding::Unknown,
        Ok(Some(user)) if user.password_hash.is_empty() => PrivateAccessStanding::Guest,
        Ok(Some(user)) if !user.is_active => PrivateAccessStanding::Inactive,
        Ok(Some(_)) => PrivateAccessStanding::Member,
    }
}

/// Private access is for registered members (owner's answer 13): guests and
/// bots are refused, whatever their token claims.
/// That is decided before any account read.
async fn require_member(state: &AppState, auth: &AuthUser) -> Result<()> {
    if auth.is_guest || auth.is_bot {
        return Err(members_only());
    }
    member_gate(private_access_standing(&state.wdb, &state.bot_registry, auth.user_id).await)
}

fn members_only() -> AppError {
    AppError::Forbidden("Private access is for registered members".into())
}

/// Only a member passes. An account that could not be read is refused too, but
/// as a server error: a real member is not told they are not one.
fn member_gate(standing: PrivateAccessStanding) -> Result<()> {
    match standing {
        PrivateAccessStanding::Member => Ok(()),
        PrivateAccessStanding::Unknown => Err(AppError::Internal(
            "private access: account could not be read".into(),
        )),
        PrivateAccessStanding::Guest
        | PrivateAccessStanding::Bot
        | PrivateAccessStanding::NoAccount
        | PrivateAccessStanding::Inactive => Err(members_only()),
    }
}

/// What the listener's account check answers for one key owner. The server
/// owner's devices stay on while the owner is banned by hand, switched off or
/// their account cannot be read (owner's answers P1 and N8 (a)); any other
/// account that cannot be read is left off and checked again.
pub(crate) fn private_access_verdict(
    standing: PrivateAccessStanding,
    is_owner: bool,
    banned: bool,
) -> wabi_tailcat::KeyOwnerVerdict {
    use wabi_tailcat::KeyOwnerVerdict::{Accepted, Refused, Unknown};
    use PrivateAccessStanding as Standing;
    match standing {
        Standing::Member | Standing::Inactive | Standing::Unknown if is_owner => Accepted,
        Standing::Member if banned => Refused("banned"),
        Standing::Member => Accepted,
        Standing::Inactive => Refused("inactive"),
        Standing::Guest => Refused("guest"),
        Standing::Bot => Refused("bot"),
        Standing::NoAccount => Refused("no_account"),
        Standing::Unknown => Unknown("the account could not be read".into()),
    }
}

/// Ask the private-access listener to work out its device list again; it
/// restarts only if the list changed. Call it right after each of these is
/// saved: a server ban, the lift of one, a move of the server ownership (the
/// owner is exempt from the ban rule). A channel ban or a timeout does not
/// count. Any new path that deletes a registered account, switches one off or
/// on, or makes an existing account a bot must call it too; none exists today.
///
/// It runs on its own task, so no lock the caller holds is held while the
/// add-on reads accounts. The handle may be dropped.
pub(crate) fn refresh_private_access(
    tailcat: &Arc<wabi_tailcat::TailcatManager>,
) -> tokio::task::JoinHandle<()> {
    let tailcat = tailcat.clone();
    // An invitation counts only while its maker owns the server.
    tailcat.invitations_changed();
    tokio::spawn(async move { tailcat.recheck_key_owners().await })
}

#[derive(Debug, Deserialize)]
struct EnableRequest {
    confirm: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterKeyRequest {
    public_key: String,
    label: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectInfo {
    enabled: bool,
    registered: bool,
    address: Option<String>,
    /// The port clients dial THROUGH the pipe (the forwarder port, not the
    /// public server port) — e.g. http://server.tailcat:<pipePort>.
    pipe_port: u16,
    /// The address that stands in this server's invitations. Somebody who came with one
    /// compares it: then the address above leads to the server that invited them.
    #[serde(skip_serializing_if = "Option::is_none")]
    invited_address: Option<String>,
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/status", get(status))
        .route("/audit", get(audit_tail))
        .route("/enable", post(enable))
        .route("/disable", post(disable))
        .route("/keys", get(list_keys).post(register_key))
        .route("/keys/{key_id}", delete(revoke_key))
        .route("/connect", get(connect_info))
        .route("/port", put(set_port))
        .route("/keys/{key_id}/access", put(set_key_access))
        .with_state(state)
}

// Storage keeps its existing snake_case format; HTTP clients use camelCase.
// `ownerAccess` is computed for the response only; nothing stored changes.
fn key_view(record: &wabi_tailcat::MemberKeyRecord, owner_access: &str) -> serde_json::Value {
    json!({"id":record.id,"userId":record.user_id,"publicKey":record.public_key,
        "label":record.label,"createdAt":record.created_at,"allowed":record.allowed,
        "ownerAccess":owner_access})
}

/// Admin key views: each says whether its holder may use private access
/// ("member", "guest", "bot", "no_account", "banned", "inactive" or
/// "unknown"); one account read
/// per holder.
async fn key_views(
    state: &AppState,
    keys: &[wabi_tailcat::MemberKeyRecord],
) -> Vec<serde_json::Value> {
    let mut access = std::collections::HashMap::new();
    let mut views = Vec::with_capacity(keys.len());
    for record in keys {
        if !access.contains_key(&record.user_id) {
            let standing = state.tailcat.key_owner_access(record.user_id).await;
            access.insert(record.user_id, standing);
        }
        views.push(key_view(record, access[&record.user_id]));
    }
    // An account that cannot be read is shown as unknown and stays out until it
    // can be: make that true for a listener that started before it broke.
    if access.values().any(|standing| *standing == "unknown") {
        refresh_private_access(&state.tailcat);
    }
    views
}

/// GET /api/addons/tailcat/status — admin-only snapshot.
async fn status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    admin_auth(&headers, &state).await.map_err(gate)?;
    let snap = state.tailcat.status().await;
    if snap.keys_unreadable {
        refresh_private_access(&state.tailcat);
    }
    let (invited_running, invited_error) = state.tailcat.invited_status();
    Ok(Json(json!({
        "enabled": snap.enabled,
        "running": snap.running,
        "invitedRunning": invited_running,
        "invitedError": invited_error,
        "address": snap.address,
        "pipePort": snap.pipe_port,
        "serverPort": snap.server_port,
        "binaryPath": snap.binary_path,
        "binaryVersion": snap.binary_version,
        "keys": key_views(&state, &snap.keys).await,
        "keysUnreadable": snap.keys_unreadable,
        "lastError": snap.last_error,
        "startedAt": snap.started_at,
    })))
}

/// GET /api/addons/tailcat/audit — admin-only audit tail (who/what/when).
async fn audit_tail(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    admin_auth(&headers, &state).await.map_err(gate)?;
    Ok(Json(json!({ "entries": state.tailcat.audit_tail(50) })))
}

/// POST /api/addons/tailcat/enable — admin + explicit confirm.
async fn enable(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Option<Json<EnableRequest>>,
) -> Result<Json<serde_json::Value>> {
    admin_auth(&headers, &state).await.map_err(gate)?;
    let confirmed = body
        .and_then(|Json(req)| (req.confirm).then_some(()))
        .is_some();
    if !confirmed {
        return Err(AppError::BadRequest(
            "Explicit confirmation required: POST {\"confirm\": true}".into(),
        ));
    }
    let actor = admin_auth(&headers, &state).await.map_err(gate)?;
    let snap = state
        .tailcat
        .set_enabled(true, actor)
        .await
        .map_err(|e| AppError::Internal(e.to_string()))?;
    Ok(Json(
        json!({ "enabled": snap.enabled, "running": snap.running, "address": snap.address, "lastError": snap.last_error }),
    ))
}

/// POST /api/addons/tailcat/disable — instant kill-switch, no confirm.
async fn disable(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    let actor = admin_auth(&headers, &state).await.map_err(gate)?;
    let snap = state
        .tailcat
        .set_enabled(false, actor)
        .await
        .map_err(|e| AppError::Internal(e.to_string()))?;
    Ok(Json(
        json!({ "enabled": snap.enabled, "running": snap.running }),
    ))
}

/// GET /api/addons/tailcat/keys — admin-only list.
async fn list_keys(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    admin_auth(&headers, &state).await.map_err(gate)?;
    let keys = state.tailcat.keys();
    Ok(Json(json!({ "keys": key_views(&state, &keys).await })))
}

/// POST /api/addons/tailcat/keys — a registered member registers their own
/// client key. Guests and bots are refused before anything is stored. A key
/// another account already holds gives 409 with
/// `wabi_tailcat::DEVICE_KEY_HELD`, the same whoever holds it; nothing is
/// stored. Any other refusal (such as a malformed key) is a 400.
async fn register_key(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Json(req): Json<RegisterKeyRequest>,
) -> Result<Json<serde_json::Value>> {
    require_member(&state, &auth).await?;
    if wabi_tailcat::device_key(&req.public_key).is_ok_and(|key| state.invite_door.knows(&key)) {
        return Err(AppError::BadRequest(
            "This key came with an invitation. A device needs its own".into(),
        ));
    }
    let record = state
        .tailcat
        .register_key(auth.user_id, req.public_key, req.label)
        .await
        .map_err(|e| {
            let message = e.to_string();
            if message == wabi_tailcat::DEVICE_KEY_HELD {
                AppError::Conflict(message)
            } else {
                AppError::BadRequest(message)
            }
        })?;
    let owner_access = state.tailcat.key_owner_access(record.user_id).await;
    Ok(Json(key_view(&record, owner_access)))
}

/// DELETE /api/addons/tailcat/keys/{key_id} — admin-only revocation of the
/// admin's own key or the key of an account it strictly outranks.
async fn revoke_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(key_id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    let actor = admin_auth(&headers, &state).await.map_err(gate)?;
    state.tailcat.check_keys_readable().map_err(key_change_error)?;
    let result = if state.is_owner(actor).await {
        state.tailcat.revoke_key(&key_id, actor).await
    } else {
        let owners = state
            .tailcat
            .key_owner(&key_id)
            .map(|owner| std::collections::BTreeSet::from([owner]))
            .ok_or_else(|| AppError::BadRequest(format!("no such key: {key_id}")))?;
        // Forgetting a blocked key lets it be registered again unblocked, so
        // it counts as lifting the block.
        let blocked = state
            .tailcat
            .keys()
            .iter()
            .any(|k| k.id == key_id && !k.allowed);
        may_change_keys(&state, actor, &owners, blocked).await?;
        state
            .tailcat
            .revoke_key_for(&key_id, &owners, !blocked, actor)
            .await
    };
    result.map_err(key_change_error)?;
    Ok(Json(json!({ "revoked": key_id })))
}

/// GET /api/addons/tailcat/connect — connection info for registered
/// members. Guests and bots are refused before any read, so they learn
/// neither `enabled`, `registered` nor `pipePort`.
///
/// Somebody who has just joined asks again once they came in with their own
/// device: then the invitation's key may end.
async fn connect_info(
    auth: AuthUser,
    peer: Option<axum::Extension<axum::extract::ConnectInfo<std::net::SocketAddr>>>,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<ConnectInfo>> {
    require_member(&state, &auth).await?;
    if peer.is_some_and(|peer| state.tailcat.came_as_member(&headers, &peer.0.0)) {
        state.invite_door.came_by_own_device(auth.user_id);
    }
    let address = state.tailcat.address_for(auth.user_id).await;
    let registered = state
        .tailcat
        .has_registered_key(auth.user_id)
        .await
        .map_err(|e| AppError::Internal(e.to_string()))?;
    let enabled = state.tailcat.status().await.enabled;
    let pipe_port = state.tailcat.pipe_port();
    Ok(Json(ConnectInfo {
        enabled,
        registered,
        address,
        pipe_port,
        invited_address: state.tailcat.address_in_invitations(),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PortRequest {
    pipe_port: u16,
}
async fn set_port(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PortRequest>,
) -> Result<Json<serde_json::Value>> {
    let actor = admin_auth(&headers, &state).await.map_err(gate)?;
    let snap = state
        .tailcat
        .set_pipe_port(req.pipe_port, actor)
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?;
    Ok(Json(
        json!({"pipePort":snap.pipe_port,"serverPort":snap.server_port}),
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeyAccessRequest {
    allowed: bool,
}
async fn set_key_access(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(key_id): Path<String>,
    Json(req): Json<KeyAccessRequest>,
) -> Result<Json<serde_json::Value>> {
    let actor = admin_auth(&headers, &state).await.map_err(gate)?;
    state.tailcat.check_keys_readable().map_err(key_change_error)?;
    let result = if state.is_owner(actor).await {
        state.tailcat.set_key_allowed(&key_id, req.allowed, actor).await
    } else {
        let owners = state
            .tailcat
            .key_identity_owners(&key_id)
            .ok_or_else(|| AppError::BadRequest("No such device key".into()))?;
        may_change_keys(&state, actor, &owners, req.allowed).await?;
        state
            .tailcat
            .set_key_allowed_for(&key_id, req.allowed, &owners, actor)
            .await
    };
    result.map_err(key_change_error)?;
    Ok(Json(json!({"allowed":req.allowed})))
}

/// A non-owner admin changes a device key only when every account it touches
/// is itself or strictly outranked, and never lifts a block on its own key,
/// nor forgets its own blocked key (registering it again would lift the
/// block): who placed a block is not recorded, so that fails closed.
async fn may_change_keys(
    state: &AppState,
    actor: i64,
    owners: &std::collections::BTreeSet<i64>,
    re_allow: bool,
) -> Result<()> {
    for &owner in owners {
        if owner == actor {
            if re_allow {
                return Err(AppError::Forbidden(
                    "Ask the server owner to re-allow your own device".into(),
                ));
            }
        } else if !state.outranks(actor, owner).await {
            return Err(AppError::Forbidden(
                "You can only change device keys of members of lower rank".into(),
            ));
        }
    }
    Ok(())
}

fn key_change_error(e: anyhow::Error) -> AppError {
    let message = e.to_string();
    if message == wabi_tailcat::KEYS_CHANGED {
        AppError::Conflict(message)
    } else {
        AppError::BadRequest(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wabi_tailcat::KeyOwnerVerdict::{Accepted, Refused, Unknown};
    use PrivateAccessStanding as Standing;

    #[test]
    fn owner_keys_stay_on_when_only_the_owner_read_failed() {
        for (standing, is_owner, banned, expected) in [
            (Standing::Unknown, true, false, Accepted),
            (Standing::Member, true, true, Accepted),
            (Standing::Inactive, true, false, Accepted),
            (Standing::Member, false, false, Accepted),
            (Standing::Member, false, true, Refused("banned")),
            (Standing::Inactive, false, false, Refused("inactive")),
            (Standing::Guest, true, false, Refused("guest")),
            (Standing::Bot, true, false, Refused("bot")),
            (Standing::NoAccount, true, false, Refused("no_account")),
        ] {
            assert_eq!(
                private_access_verdict(standing, is_owner, banned),
                expected,
                "{standing:?} owner={is_owner} banned={banned}"
            );
        }
        for banned in [false, true] {
            assert!(matches!(
                private_access_verdict(Standing::Unknown, false, banned),
                Unknown(_)
            ));
        }
    }

    #[tokio::test]
    async fn unreadable_account_is_refused_with_a_server_error_not_members_only() {
        use axum::response::IntoResponse;
        assert!(member_gate(Standing::Member).is_ok());
        for (standing, status, members_only) in [
            (Standing::Guest, 403, true),
            (Standing::Bot, 403, true),
            (Standing::NoAccount, 403, true),
            (Standing::Inactive, 403, true),
            (Standing::Unknown, 500, false),
        ] {
            let response = member_gate(standing).unwrap_err().into_response();
            assert_eq!(response.status().as_u16(), status, "{standing:?}");
            let body = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
            let text = String::from_utf8_lossy(&body);
            assert_eq!(text.contains("registered members"), members_only, "{standing:?}");
        }
    }

    #[tokio::test]
    async fn private_access_standing_reads_each_kind_of_account() {
        use wabidb::engine::wabi_store::WabiStore;
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::new(crate::config::ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: dir.path().to_string_lossy().into_owned(),
            uploads_dir: dir.path().join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "private-access-standing-only".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test".into(),
            is_primary: true,
            server_role: crate::config::ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: dir.path().join("blacklist").to_string_lossy().into_owned(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: crate::config::LoreAddonConfig::default(),
        })
        .await
        .unwrap();
        let member = state.wdb.create_user("standing-member", None, "hash").await.unwrap();
        let guest = state.wdb.create_user("standing-guest", None, "").await.unwrap();
        let bot = state.wdb.create_user("standing-bot", None, "hash").await.unwrap();
        state.bot_registry.create(bot).await.unwrap();
        let off = state.wdb.create_user("standing-off", None, "hash").await.unwrap();
        let projection = state.wdb.engine().projection_state();
        let key = off.to_be_bytes();
        let mut record =
            wabidb::projections::users::decode_record(&projection.get("users", &key).unwrap())
                .unwrap();
        record.is_active = false;
        projection.insert(
            "users",
            key.to_vec(),
            wabidb::projections::users::encode_record(&record),
            state.wdb.engine().barrier().current(),
        );
        // A row that does not decode: a real failed read of that account.
        let broken = state.wdb.create_user("standing-broken", None, "hash").await.unwrap();
        projection.insert(
            "users",
            broken.to_be_bytes().to_vec(),
            b"not a user record".to_vec(),
            state.wdb.engine().barrier().current(),
        );
        for (id, expected) in [
            (0, Standing::NoAccount),
            (987_654, Standing::NoAccount),
            (member as i64, Standing::Member),
            (guest as i64, Standing::Guest),
            (bot as i64, Standing::Bot),
            (off as i64, Standing::Inactive),
            (broken as i64, Standing::Unknown),
        ] {
            assert_eq!(
                private_access_standing(&state.wdb, &state.bot_registry, id).await,
                expected,
                "account {id}"
            );
        }
    }
}
