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
    consumed: bool,
    revoked: bool,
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
        return Err(AppError::Forbidden(
            "Invitation is invalid, expired, revoked or already used".into(),
        ));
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
/// Caller holds GRANTS through policy evaluation and this commit.
pub(crate) fn consume(data: &str, token: &str) -> Result<()> {
    let hash = digest(token)?;
    let mut registry = load(data)?;
    let now = chrono::Utc::now().timestamp();
    let grant = registry
        .grants
        .iter_mut()
        .find(|grant| usable(grant, &hash, now))
        .ok_or_else(|| {
            AppError::Forbidden("Invitation is invalid, expired, revoked or already used".into())
        })?;
    grant.consumed = true;
    save(data, &registry)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    expires_in_hours: u32,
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
        .route("/share-addresses", get(share_addresses))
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
    let _guard = GRANTS.lock().await;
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
    registry.grants.push(Grant {
        id: id.clone(),
        digest: digest(&token)?,
        created_by: actor,
        expires_at: expires,
        consumed: false,
        revoked: false,
    });
    save(&state.config.data_dir, &registry)?;
    Ok(Json(
        json!({"id":id,"token":token,"expiresAt":expires,"uses":1}),
    ))
}
async fn list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Result<Json<Value>> {
    owner(&state, &headers).await?;
    let _guard = GRANTS.lock().await;
    let registry = load(&state.config.data_dir)?;
    Ok(Json(
        json!({"invites":registry.grants.iter().map(|g| json!({"id":g.id,"expiresAt":g.expires_at,"consumed":g.consumed,"revoked":g.revoked})).collect::<Vec<_>>()}),
    ))
}
async fn revoke(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    RoutePath(id): RoutePath<String>,
) -> Result<Json<Value>> {
    owner(&state, &headers).await?;
    let _guard = GRANTS.lock().await;
    let mut registry = load(&state.config.data_dir)?;
    let grant = registry
        .grants
        .iter_mut()
        .find(|g| g.id == id)
        .ok_or_else(|| AppError::BadRequest("Unknown invitation".into()))?;
    grant.revoked = true;
    save(&state.config.data_dir, &registry)?;
    Ok(Json(json!({"revoked":id})))
}
/// Where a guest on the same network might reach this server, for an owner
/// who opened Wabi on `localhost` and has no domain. These are candidates read
/// from this machine's own routing table: they are not a reachability promise,
/// and they never include a public address.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareAddresses {
    addresses: Vec<String>,
    /// The server only listens on loopback, so no other device can connect.
    loopback_only: bool,
    /// Inside a container the visible address is the container's, not the
    /// host computer's, so it is withheld rather than offered as a link.
    container: bool,
}
fn share_candidates(
    bind_host: &str,
    port: u16,
    outbound: Option<std::net::Ipv4Addr>,
    container: bool,
) -> ShareAddresses {
    let bind = bind_host.trim_matches(|c| c == '[' || c == ']');
    let loopback_only = bind.eq_ignore_ascii_case("localhost")
        || bind
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback());
    let addresses = match outbound {
        // is_private is exactly RFC1918: never advertise public, CGNAT,
        // link-local or loopback addresses as a LAN link.
        Some(address) if !loopback_only && !container && port != 0 && address.is_private() => {
            vec![format!("http://{address}:{port}")]
        }
        _ => vec![],
    };
    ShareAddresses {
        addresses,
        loopback_only,
        container,
    }
}
/// The IPv4 address this machine would use for outbound traffic. Connecting a
/// UDP socket only selects a route; no packet is sent (192.0.2.1 is TEST-NET-1).
fn outbound_ipv4() -> Option<std::net::Ipv4Addr> {
    let socket = std::net::UdpSocket::bind(("0.0.0.0", 0)).ok()?;
    socket.connect(("192.0.2.1", 9)).ok()?;
    match socket.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(address) => Some(address),
        std::net::IpAddr::V6(_) => None,
    }
}
fn in_container() -> bool {
    Path::new("/.dockerenv").exists() || Path::new("/run/.containerenv").exists()
}
async fn share_addresses(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<ShareAddresses>> {
    owner(&state, &headers).await?;
    Ok(Json(share_candidates(
        &state.config.host,
        state.config.port,
        outbound_ipv4(),
        in_container(),
    )))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn share_candidates_offer_only_a_reachable_private_address() {
        let lan = Some(std::net::Ipv4Addr::new(192, 168, 1, 42));
        assert_eq!(
            share_candidates("0.0.0.0", 3001, lan, false).addresses,
            ["http://192.168.1.42:3001"]
        );
        // A public or CGNAT route is not a LAN link.
        for public in [[8, 8, 8, 8], [100, 64, 1, 2], [169, 254, 1, 2]] {
            let address = Some(std::net::Ipv4Addr::from(public));
            assert!(share_candidates("0.0.0.0", 3001, address, false)
                .addresses
                .is_empty());
        }
        for bind in ["127.0.0.1", "localhost", "::1", "[::1]"] {
            let result = share_candidates(bind, 3001, lan, false);
            assert!(result.loopback_only && result.addresses.is_empty());
        }
        let contained = share_candidates("0.0.0.0", 3001, lan, true);
        assert!(contained.container && contained.addresses.is_empty());
        assert!(share_candidates("0.0.0.0", 3001, None, false)
            .addresses
            .is_empty());
    }
    fn grant() -> Grant {
        Grant {
            id: "test".into(),
            digest: digest(&"ab".repeat(32)).unwrap(),
            created_by: 1,
            expires_at: 100,
            consumed: false,
            revoked: false,
        }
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
