//! One-use admission grants, deliberately not account/admin bearer tokens.
//! Persist only SHA-256 digests. Corrupt grant state fails closed. Consumption
//! is durable before account creation; a failed creation may burn a grant, but
//! must never make it reusable after a crash.
use crate::{
    error::{AppError, Result},
    state::AppState,
};
use axum::{
    extract::{Path as RoutePath, State},
    http::HeaderMap,
    routing::{delete, get},
    Json, Router,
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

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
/// The most people one link lets in.
const MAX_USES: u32 = 500;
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
fn usable(grant: &Grant, digest: &str, now: i64) -> bool {
    // Constant-time equality of fixed-size digests; no plaintext secrets on disk.
    let equal = grant.digest.len() == digest.len()
        && grant
            .digest
            .bytes()
            .zip(digest.bytes())
            .fold(0u8, |d, (a, b)| d | (a ^ b))
            == 0;
    equal && !grant.consumed && !grant.revoked && now < grant.expires_at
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
/// Caller holds GRANTS through policy evaluation and this commit.
pub(crate) fn consume(data: &str, token: &str) -> Result<()> {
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
    save(data, &registry)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    expires_in_hours: u32,
    /// How many people it lets in: 1 when it is left out.
    #[serde(default = "one")]
    uses: u32,
    /// The listed role each of them gets.
    #[serde(default)]
    role_id: Option<String>,
    /// The public half of a key that came with the invitation. Whoever holds the
    /// private half can reach what joining needs over private access, from
    /// anywhere. The private half never comes here.
    #[serde(default)]
    door_key: Option<String>,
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
        .route("/{id}", delete(revoke))
        .with_state(state)
}
async fn create(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<Create>,
) -> Result<Json<Value>> {
    let actor = owner(&state, &headers).await?;
    if !(1..=168).contains(&request.expires_in_hours) {
        return Err(AppError::BadRequest(
            "Invitation lifetime must be 1–168 hours".into(),
        ));
    }
    if !(1..=MAX_USES).contains(&request.uses) {
        return Err(AppError::BadRequest("An invitation lets in 1 to 500 people".into()));
    }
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
    registry.grants.retain(|g| g.expires_at > now);
    if registry.grants.len() >= 1000 {
        return Err(AppError::BadRequest(
            "Too many unexpired invitations".into(),
        ));
    }
    let mut secret = [0_u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut secret);
    let token = hex::encode(secret);
    let id = uuid::Uuid::new_v4().to_string();
    let expires = now + i64::from(request.expires_in_hours) * 3600;
    if let Some(key) = &door_key {
        state.invite_door.add(&id, key, expires, request.uses == 1, actor)?;
    }
    registry.grants.push(Grant {
        id: id.clone(),
        digest: digest(&token)?,
        created_by: actor,
        expires_at: expires,
        consumed: false,
        revoked: false,
        uses: request.uses,
        used: 0,
        role_id: request.role_id.clone(),
    });
    save(&state.config.data_dir, &registry)?;
    let mut answer = json!({"id":id,"token":token,"expiresAt":expires,"uses":request.uses});
    if let Some(role) = request.role_id { answer["roleId"] = json!(role); }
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
async fn list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Result<Json<Value>> {
    owner(&state, &headers).await?;
    let _guard = GRANTS.lock().await;
    let registry = load(&state.config.data_dir)?;
    Ok(Json(
        json!({"invites":registry.grants.iter().map(|g| json!({"id":g.id,"expiresAt":g.expires_at,"consumed":g.consumed,"revoked":g.revoked,
            "uses":g.uses,"used":if g.uses == 1 { u32::from(g.consumed) } else { g.used },"roleId":g.role_id})).collect::<Vec<_>>()}),
    ))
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
        None => return Err(AppError::BadRequest("Unknown invitation".into())),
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
