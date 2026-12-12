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
/// is refused like every standing other than `Member`. A switched-off member
/// is `Inactive`, read after the bot and guest checks (owner's answer P1).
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
async fn require_member(state: &AppState, auth: &AuthUser) -> Result<()> {
    if auth.is_guest
        || auth.is_bot
        || private_access_standing(&state.wdb, &state.bot_registry, auth.user_id).await
            != PrivateAccessStanding::Member
    {
        return Err(AppError::Forbidden(
            "Private access is for registered members".into(),
        ));
    }
    Ok(())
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
    views
}

/// GET /api/addons/tailcat/status — admin-only snapshot.
async fn status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    admin_auth(&headers, &state).await.map_err(gate)?;
    let snap = state.tailcat.status().await;
    Ok(Json(json!({
        "enabled": snap.enabled,
        "running": snap.running,
        "address": snap.address,
        "pipePort": snap.pipe_port,
        "serverPort": snap.server_port,
        "binaryPath": snap.binary_path,
        "binaryVersion": snap.binary_version,
        "keys": key_views(&state, &snap.keys).await,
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
async fn connect_info(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
) -> Result<Json<ConnectInfo>> {
    require_member(&state, &auth).await?;
    let address = state.tailcat.address_for(auth.user_id).await;
    let registered = state
        .tailcat
        .keys()
        .iter()
        .any(|k| k.user_id == auth.user_id);
    let enabled = state.tailcat.status().await.enabled;
    let pipe_port = state.tailcat.pipe_port();
    Ok(Json(ConnectInfo {
        enabled,
        registered,
        address,
        pipe_port,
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
