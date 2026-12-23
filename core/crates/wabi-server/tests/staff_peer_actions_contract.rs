//! The owner's `staff_peer_actions` switch ("Admins can act on other
//! admins"): any admin reads it, only the owner changes it, turning it on
//! needs a password step-up minted in the last 120 seconds, the stored value
//! is built by the server, and a missing, unreadable or malformed value reads
//! as off. All accounts, tokens and files are fixtures.
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::{AppState, PeerAction},
    upload_registry::UploadKind,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

const PATH: &str = "/admin/policies/staff_peer_actions";

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "staff-peer-actions-contract-only".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test".into(),
            is_primary: true,
            server_role: ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: LoreAddonConfig::default(),
        })
        .await
        .unwrap(),
    )
}

/// Owner, two RBAC admins and a member.
async fn seed(state: &AppState) -> (u64, u64, u64, u64) {
    let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
    let admin_a = state.wdb.create_user("admin-a", None, "registered-test-hash").await.unwrap();
    let admin_b = state.wdb.create_user("admin-b", None, "registered-test-hash").await.unwrap();
    let member = state.wdb.create_user("member", None, "registered-test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    for admin in [admin_a, admin_b] {
        state
            .wdb
            .ingest_event(
                "rbac",
                "assign_role",
                &json!({
                    "userId": admin, "workspaceId": "default-workspace",
                    "role": "Admin", "assignedBy": owner,
                }),
            )
            .await
            .unwrap();
    }
    (owner, admin_a, admin_b, member)
}

fn app(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone()).with_state(state.clone())
}

/// A signed token with a known `jti` and an explicit `iat`.
fn token_at(state: &AppState, uid: u64, jti: &str, stepup: bool, iat: i64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: false,
            exp: now + 3600,
            iat,
            jti: jti.to_string(),
            stepup,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

/// A signed token issued a little in the past.
fn token(state: &AppState, uid: u64, jti: &str, stepup: bool) -> String {
    token_at(state, uid, jti, stepup, chrono::Utc::now().timestamp() - 10)
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    bearer: &str,
    stepup: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {bearer}"));
    if let Some(stepup) = stepup {
        req = req.header("x-stepup-token", stepup);
    }
    let response = app
        .clone()
        .oneshot(
            req.body(Body::from(body.map(|v| v.to_string()).unwrap_or_default()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({"body": String::from_utf8_lossy(&bytes)}));
    (status, value)
}

fn policy_bytes(dir: &Path) -> Option<Vec<u8>> {
    std::fs::read(dir.join("admin_policies.json")).ok()
}

fn stored(dir: &Path) -> Value {
    let bytes = policy_bytes(dir).expect("policy file exists");
    serde_json::from_slice::<Value>(&bytes).unwrap()["staff_peer_actions"].clone()
}

#[tokio::test]
async fn reader_reads_off_for_missing_corrupt_and_malformed_files() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    assert!(!state.admin_peer_actions_granted().await, "missing file is off");
    let path = tmp.path().join("admin_policies.json");
    for body in [
        "not-json".to_string(),
        "[]".to_string(),
        json!({"staff_peer_actions": {"adminsOnAdmins": "true"}}).to_string(),
        json!({"staff_peer_actions": {"adminsOnAdmins": 1}}).to_string(),
        json!({"staff_peer_actions": true}).to_string(),
        json!({"staff_peer_actions": {}}).to_string(),
        json!({"other": 1}).to_string(),
    ] {
        std::fs::write(&path, &body).unwrap();
        assert!(!state.admin_peer_actions_granted().await, "{body} must read as off");
    }
    std::fs::write(&path, json!({"staff_peer_actions": {"adminsOnAdmins": false}}).to_string())
        .unwrap();
    assert!(!state.admin_peer_actions_granted().await);
    std::fs::write(&path, json!({"staff_peer_actions": {"adminsOnAdmins": true}}).to_string())
        .unwrap();
    assert!(state.admin_peer_actions_granted().await);
}

#[tokio::test]
async fn get_returns_off_default_to_any_admin() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (_owner, _admin_a, admin_b, member) = seed(&state).await;
    let (status, body) =
        request(&app, "GET", PATH, &token(&state, admin_b, "b-get", false), None, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["config"]["adminsOnAdmins"], json!(false));
    let (status, _) =
        request(&app, "GET", PATH, &token(&state, member, "m-get", false), None, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(policy_bytes(tmp.path()).is_none(), "a read writes nothing");
}

#[tokio::test]
async fn non_owner_admin_cannot_change_switch_and_file_is_byte_identical() {
    for preexisting in [false, true] {
        let tmp = tempfile::TempDir::new().unwrap();
        if preexisting {
            std::fs::write(
                tmp.path().join("admin_policies.json"),
                json!({"translator_assist": {"communityTranslatorUrl": "", "label": ""}}).to_string(),
            )
            .unwrap();
        }
        let state = server(tmp.path()).await;
        let app = app(&state);
        let (_owner, admin_a, _admin_b, _member) = seed(&state).await;
        let bearer = token(&state, admin_a, "a-access", false);
        let stepup = token(&state, admin_a, "a-stepup", true);
        let before = policy_bytes(tmp.path());
        for (body, with_stepup) in [
            (json!({}), false),
            (json!({"adminsOnAdmins": true}), true),
            (json!({"adminsOnAdmins": false}), false),
        ] {
            let (status, reply) = request(
                &app,
                "POST",
                PATH,
                &bearer,
                with_stepup.then_some(stepup.as_str()),
                Some(body.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{body} -> {reply}");
            assert_eq!(policy_bytes(tmp.path()), before, "{body} wrote the file");
        }
        let (status, reply) =
            request(&app, "POST", PATH, &bearer, Some(&stepup), Some(json!("garbage"))).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "garbage body -> {reply}");
        assert_eq!(policy_bytes(tmp.path()), before);
        assert!(!state.admin_peer_actions_granted().await);
    }
}

#[tokio::test]
async fn owner_turning_on_needs_fresh_stepup() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, admin_a, _admin_b, _member) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    let on = json!({"adminsOnAdmins": true});

    let (status, _) = request(&app, "POST", PATH, &bearer, None, Some(on.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "no step-up header");
    assert!(policy_bytes(tmp.path()).is_none());

    let (status, _) = request(&app, "POST", PATH, &bearer, Some(&bearer), Some(on.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "access token is not a step-up");
    assert!(policy_bytes(tmp.path()).is_none());

    let stale = token_at(&state, owner, "o-stale", true, chrono::Utc::now().timestamp() - 300);
    let (status, reply) = request(&app, "POST", PATH, &bearer, Some(&stale), Some(on.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "stale step-up: {reply}");
    assert!(policy_bytes(tmp.path()).is_none());
    assert!(!state.admin_peer_actions_granted().await);

    let other = token(&state, admin_a, "a-fresh", true);
    let (status, reply) = request(&app, "POST", PATH, &bearer, Some(&other), Some(on.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "another account's step-up: {reply}");
    assert!(policy_bytes(tmp.path()).is_none());
    assert!(!state.admin_peer_actions_granted().await);

    let fresh = token(&state, owner, "o-fresh", true);
    let (status, reply) = request(&app, "POST", PATH, &bearer, Some(&fresh), Some(on)).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(reply["config"]["adminsOnAdmins"], json!(true));
    assert!(state.admin_peer_actions_granted().await);
}

#[tokio::test]
async fn owner_turning_off_needs_no_stepup() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, _admin_a, admin_b, _member) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    let fresh = token(&state, owner, "o-fresh", true);
    let (status, _) =
        request(&app, "POST", PATH, &bearer, Some(&fresh), Some(json!({"adminsOnAdmins": true})))
            .await;
    assert_eq!(status, StatusCode::OK);
    assert!(state.admin_peer_actions_granted().await);

    let (status, reply) =
        request(&app, "POST", PATH, &bearer, None, Some(json!({"adminsOnAdmins": true}))).await;
    assert_eq!(status, StatusCode::OK, "saving ON while ON needs no step-up: {reply}");
    assert!(state.admin_peer_actions_granted().await);

    let (status, reply) =
        request(&app, "POST", PATH, &bearer, None, Some(json!({"adminsOnAdmins": false}))).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert!(!state.admin_peer_actions_granted().await);
    let (status, body) =
        request(&app, "GET", PATH, &token(&state, admin_b, "b-get", false), None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["config"]["adminsOnAdmins"], json!(false));
}

#[tokio::test]
async fn stored_value_is_built_by_the_server() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, _admin_a, _admin_b, _member) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    let fresh = token(&state, owner, "o-fresh", true);
    for body in [
        json!({"adminsOnAdmins": true, "changedBy": 999}),
        json!({}),
        json!({"adminsOnAdmins": "true"}),
    ] {
        let (status, _) = request(&app, "POST", PATH, &bearer, Some(&fresh), Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(policy_bytes(tmp.path()).is_none(), "{body} wrote the file");
    }
    let (status, _) =
        request(&app, "POST", PATH, &bearer, Some(&fresh), Some(json!({"adminsOnAdmins": true})))
            .await;
    assert_eq!(status, StatusCode::OK);
    let value = stored(tmp.path());
    assert_eq!(value["adminsOnAdmins"], json!(true));
    assert_eq!(value["changedBy"], json!(owner));
    chrono::DateTime::parse_from_rfc3339(value["changedAt"].as_str().unwrap()).unwrap();
}

#[tokio::test]
async fn corrupt_file_save_is_503_and_unchanged() {
    let tmp = tempfile::TempDir::new().unwrap();
    std::fs::write(tmp.path().join("admin_policies.json"), "not-json").unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, _admin_a, _admin_b, _member) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    let (status, _) =
        request(&app, "POST", PATH, &bearer, None, Some(json!({"adminsOnAdmins": false}))).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(policy_bytes(tmp.path()).as_deref(), Some(&b"not-json"[..]));
    assert!(!state.admin_peer_actions_granted().await);
}

/// A server with `admin_user_ids` from the configuration file.
async fn configured_server(path: &Path, admin_user_ids: Vec<i64>) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "staff-peer-actions-contract-only".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test".into(),
            is_primary: true,
            server_role: ServerRole::Authority,
            authority_url: None,
            admin_user_ids,
            blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: LoreAddonConfig::default(),
        })
        .await
        .unwrap(),
    )
}

/// Writes the switch straight into the policy file (the owner's route is
/// covered above); `None` removes the file.
fn set_switch(dir: &Path, body: Option<&str>) {
    let path = dir.join("admin_policies.json");
    match body {
        Some(body) => std::fs::write(path, body).unwrap(),
        None => {
            let _ = std::fs::remove_file(path);
        }
    }
}

const SWITCH_ON: &str = r#"{"staff_peer_actions":{"adminsOnAdmins":true}}"#;
const SWITCH_OFF_STATES: [Option<&str>; 3] = [
    None,
    Some("not-json"),
    Some(r#"{"staff_peer_actions":{"adminsOnAdmins":false}}"#),
];

/// Overwrites an account's stored role row with bytes that do not decode
/// (the rbac_roles key layout: workspace length, workspace, user id).
fn corrupt_role_row(state: &AppState, uid: u64) {
    let workspace = "default-workspace";
    let mut key = (workspace.len() as u64).to_le_bytes().to_vec();
    key.extend_from_slice(workspace.as_bytes());
    key.extend_from_slice(&uid.to_le_bytes());
    let projection = state.wdb.engine().projection_state();
    assert!(projection.get("rbac_roles", &key).is_some(), "the key layout matches the stored row");
    projection.insert("rbac_roles", key, b"not a role record".to_vec(), 0);
}

/// owner, stored admins A and B, moderators M and N, member U, an admin whose
/// role row does not decode, and configured admin C.
struct Matrix { owner: i64, a: i64, b: i64, m: i64, n: i64, u: i64, corrupt: i64, configured: i64 }

/// The configured admin is the eighth account created in a fresh store.
const MATRIX_CONFIGURED_ADMIN: i64 = 10;

async fn matrix(state: &AppState) -> Matrix {
    let mut ids = Vec::new();
    for name in ["owner", "admin-a", "admin-b", "mod-m", "mod-n", "member-u", "corrupt", "configured-c"] {
        ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
    }
    assert_eq!(ids[7] as i64, MATRIX_CONFIGURED_ADMIN, "the configured admin id is predicted from creation order");
    state.wdb.claim_owner(ids[0]).await.unwrap();
    *state.owner_user_id.write().await = Some(ids[0] as i64);
    for (id, role) in [(ids[1], "Admin"), (ids[2], "Admin"), (ids[3], "Moderator"), (ids[4], "Moderator"), (ids[6], "Admin")] {
        state
            .wdb
            .ingest_event(
                "rbac",
                "assign_role",
                &json!({"userId": id, "workspaceId": "default-workspace", "role": role, "assignedBy": ids[0]}),
            )
            .await
            .unwrap();
    }
    corrupt_role_row(state, ids[6]);
    let ids: Vec<i64> = ids.into_iter().map(|id| id as i64).collect();
    assert_eq!(state.staff_rank(ids[7]).await, Some(2));
    assert_eq!(state.staff_rank(ids[6]).await, None);
    Matrix { owner: ids[0], a: ids[1], b: ids[2], m: ids[3], n: ids[4], u: ids[5], corrupt: ids[6], configured: ids[7] }
}

const ACTIONS: [PeerAction; 3] = [PeerAction::DemoteAdmin, PeerAction::VoiceModeration, PeerAction::CommunityContent];

/// The peer-aware form: the strict answer first; past that only an admin on a
/// different admin (neither the owner) while the switch is on.
#[tokio::test]
async fn outranks_or_peer_matrix() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = configured_server(tmp.path(), vec![MATRIX_CONFIGURED_ADMIN]).await;
    let x = matrix(&state).await;

    for off in SWITCH_OFF_STATES {
        set_switch(tmp.path(), off);
        for action in ACTIONS {
            assert!(!state.outranks_or_peer(action, x.a, x.b).await, "{off:?} {action:?}: admin over admin");
            assert!(!state.outranks_or_peer(action, x.configured, x.a).await, "{off:?}: configured over admin");
            assert!(state.outranks_or_peer(action, x.a, x.m).await, "{off:?}: strict admin over moderator");
            assert!(state.outranks_or_peer(action, x.owner, x.a).await, "{off:?}: strict owner over admin");
        }
    }

    set_switch(tmp.path(), Some(SWITCH_ON));
    for action in ACTIONS {
        // The one thing the switch opens.
        assert!(state.outranks_or_peer(action, x.a, x.b).await, "{action:?}: admin A over admin B");
        assert!(state.outranks_or_peer(action, x.b, x.a).await, "{action:?}: admin B over admin A");
        assert!(state.outranks_or_peer(action, x.configured, x.a).await, "{action:?}: configured over stored");
        assert!(state.outranks_or_peer(action, x.a, x.configured).await, "{action:?}: stored over configured");
        // Never oneself, never the owner.
        assert!(!state.outranks_or_peer(action, x.a, x.a).await, "{action:?}: admin over itself");
        assert!(!state.outranks_or_peer(action, x.a, x.owner).await, "{action:?}: admin over the owner");
        assert!(!state.outranks_or_peer(action, x.owner, x.owner).await, "{action:?}: owner over itself");
        assert!(state.outranks_or_peer(action, x.owner, x.a).await, "{action:?}: owner over admin (strict)");
        // No other pair of ranks changes.
        assert!(!state.outranks_or_peer(action, x.m, x.n).await, "{action:?}: moderator over moderator");
        assert!(!state.outranks_or_peer(action, x.m, x.a).await, "{action:?}: moderator over admin");
        assert!(!state.outranks_or_peer(action, x.u, x.m).await, "{action:?}: member over moderator");
        assert!(!state.outranks_or_peer(action, x.m, x.owner).await, "{action:?}: moderator over owner");
        assert!(state.outranks_or_peer(action, x.a, x.m).await, "{action:?}: admin over moderator (strict)");
        assert!(state.outranks_or_peer(action, x.a, x.u).await, "{action:?}: admin over member (strict)");
        // An unreadable role is an unknown rank: it fails closed for an admin
        // and grants nothing as an actor; the owner's repair branch is kept.
        assert!(!state.outranks_or_peer(action, x.a, x.corrupt).await, "{action:?}: admin over corrupt row");
        assert!(!state.outranks_or_peer(action, x.corrupt, x.a).await, "{action:?}: corrupt row over admin");
        assert!(state.outranks_or_peer(action, x.owner, x.corrupt).await, "{action:?}: owner repairs corrupt row");
    }
}

/// The strict helpers ignore the switch.
#[tokio::test]
async fn outranks_is_unchanged_with_switch_on() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = configured_server(tmp.path(), vec![MATRIX_CONFIGURED_ADMIN]).await;
    let x = matrix(&state).await;
    set_switch(tmp.path(), Some(SWITCH_ON));
    assert!(state.admin_peer_actions_granted().await);
    let owner = Some(x.owner);
    for (actor, target) in [(x.a, x.b), (x.b, x.a), (x.configured, x.a), (x.a, x.configured), (x.m, x.n)] {
        assert!(!state.outranks(actor, target).await, "{actor} over {target}");
        assert!(!state.outranks_with_owner(owner, actor, target).await, "{actor} over {target}");
    }
    assert_eq!(state.staff_rank(x.a).await, Some(2));
    assert_eq!(state.staff_rank_with_owner(owner, x.b).await, Some(2));
    assert!(!state.outranks(x.a, x.corrupt).await);
    assert!(state.outranks(x.owner, x.corrupt).await, "the owner repair branch is kept");
    assert!(state.outranks(x.a, x.m).await);
}

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

/// The Socket.IO polling client of admin_role_contract.rs.
struct Client { app: Router, sid: String, events: Vec<Value> }
impl Client {
    async fn transport(app: &Router, method: Method, path: &str, body: String) -> String {
        let response = tokio::time::timeout(Duration::from_secs(3), app.clone().oneshot(Request::builder()
            .method(method).uri(path).header("content-type", "text/plain;charset=UTF-8").body(Body::from(body)).unwrap()))
            .await.expect("socket timeout").unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        String::from_utf8(to_bytes(response.into_body(), 1024 * 1024).await.unwrap().to_vec()).unwrap()
    }
    fn path(&self) -> String { format!("/socket.io/?EIO=4&transport=polling&sid={}", self.sid) }
    /// The `40…`/`44…` packet answering the connect POST. Pings that share or
    /// precede it are answered and events are kept (fixtures/socket_connect.rs).
    async fn namespace_answer(&mut self) -> String {
        socket_connect::within_connect_deadline(async {
            for _ in 0..20 {
                let batch =
                    Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
                let read = socket_connect::read_connect_batch(&batch, &mut self.events);
                for _ in 0..read.pings {
                    Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await;
                }
                if let Some(answer) = read.answer {
                    return answer;
                }
            }
            panic!("no namespace answer to the connect packet");
        })
        .await
    }
    async fn connect(app: &Router, token: &str) -> Self {
        let open = Self::transport(app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self { app: app.clone(), sid: handshake["sid"].as_str().unwrap().into(), events: vec![] };
        Self::transport(app, Method::POST, &client.path(), format!("40{}", json!({"token":token}))).await;
        let connected = client.namespace_answer().await;
        assert!(connected.starts_with("40"), "{connected}");
        client.emit("join", json!("test client")).await;
        client.event("init").await;
        client
    }
    async fn emit(&self, event: &str, payload: Value) {
        Self::transport(&self.app, Method::POST, &self.path(), format!("42{}", json!([event, payload]))).await;
    }
    async fn event(&mut self, name: &str) -> Value {
        for _ in 0..20 {
            if let Some(index) = self.events.iter().position(|event| event[0] == name) {
                return self.events.remove(index)[1].clone();
            }
            let batch = Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
            for packet in batch.split('\u{1e}') {
                if let Some(payload) = packet.strip_prefix("42") { self.events.push(serde_json::from_str(payload).unwrap()); }
                else if packet == "2" { Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await; }
            }
        }
        panic!("missing {name} event");
    }
    /// A round trip is an ordering barrier: a broadcast queued before it is
    /// observed here.
    async fn settle(&mut self) {
        self.emit("get-role-definitions", json!(null)).await;
        self.event("role-definitions-updated").await;
    }
}

fn http(method: &str, path: &str, bearer: &str, stepup: Option<&str>, body: Value) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {bearer}"));
    if let Some(stepup) = stepup {
        req = req.header("x-stepup-token", stepup);
    }
    req.body(Body::from(if body.is_null() { String::new() } else { body.to_string() })).unwrap()
}

async fn call(app: &Router, req: Request<Body>) -> (StatusCode, Value) {
    let response = app.clone().oneshot(req).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
}

fn applied(state: &AppState) -> u64 {
    state.wdb.engine().projection_state().applied_commit_seq()
}

const BROADCASTS: &[&str] = &[
    "user-banned", "user-unbanned", "channel-access-policy-updated", "message-edited", "message-updated",
    "role-updated", "user-role-updated", "server-center-updated",
];

/// With the switch on, every action that stays the owner's on an admin is
/// still refused for admin A on admin B, with the existing refusal, and
/// writes and broadcasts nothing.
#[tokio::test]
async fn keep_strict_sites_refuse_a_peer_admin_with_switch_on() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let room = state.wdb.create_channel("peer room", ChannelKind::Text, owner, false).await.unwrap();
    for id in [owner, admin_a, admin_b, member] {
        state.wdb.add_channel_member(&room, id, MemberRole::Member).await.unwrap();
    }
    let b_message = state.wdb.send_message(&room, admin_b, "admin b wrote this", false, &[]).await.unwrap();
    state.upload_registry
        .record("peer.bin", "peer.bin", Some(room.clone()), Some(admin_b as i64), UploadKind::Attachment, 4)
        .await
        .unwrap();
    let owner_bearer = token(&state, owner, "o-access", false);
    let a_bearer = token(&state, admin_a, "a-access", false);
    let a_stepup = token(&state, admin_a, "a-stepup", true);
    let b_session = "b-session";
    let b_iat = chrono::Utc::now().timestamp() - 10;
    // The member reports admin B's message.
    let (status, body) = call(&app, http("POST", "/server-center/reports", &token(&state, member, "m-access", false), None,
        json!({"channelId": room, "messageId": b_message, "reason": "spam"}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let report_id = body["report"]["id"].as_str().unwrap().to_string();
    // The owner lists a community role and gives it to admin B.
    let role = format!("community-{}", uuid::Uuid::new_v4());
    let (status, body) = call(&app, http("PUT", "/server-center/community-roles", &owner_bearer, None, json!({
        "expectedRevision": 0,
        "roles": [{"id": role, "name": "Banana Jammers", "description": "", "selfAssignable": true}],
        "channelRoles": {},
    }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = call(&app, http("PUT", &format!("/server-center/members/{admin_b}/roles"), &owner_bearer, None,
        json!({"roleIds": [role]}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    set_switch(tmp.path(), Some(SWITCH_ON));
    assert!(state.admin_peer_actions_granted().await);
    let blacklist = state.get_blacklist().await.unwrap();
    let mut observer = Client::connect(&app, &token(&state, member, "m-socket", false)).await;
    observer.emit("join-channel", json!(room)).await;
    observer.event("channel-messages").await;
    observer.settle().await;
    observer.events.clear();
    let mut socket = Client::connect(&app, &a_bearer).await;
    let before = applied(&state);

    // Server ban, legacy remove-role, and editing admin B's message.
    socket.emit("admin-ban-user", json!({"targetUserId": admin_b, "reason": "x", "requestId": "ban"})).await;
    assert_eq!(socket.event("admin-ban-error").await["error"], "Only the server owner can ban another administrator");
    assert!(blacklist.is_user_banned(admin_b as i64).await.is_none());
    socket.emit("remove-role", json!({"targetUserId": admin_b, "roleName": "member"})).await;
    assert_eq!(socket.event("remove-role-error").await["error"], "Only the server owner can change another administrator's role");
    assert!(state.is_admin(admin_b as i64).await);
    socket.emit("edit-message", json!({"channelId": room, "messageId": b_message, "newText": "admin a rewrote it"})).await;
    assert_eq!(socket.event("edit-error").await["code"], "rank");
    assert_eq!(state.wdb.get_message_typed(&b_message).await.unwrap().unwrap().content, "admin b wrote this");

    // Password reset and sign-out, with admin A's own fresh step-up.
    let (status, body) = call(&app, http("POST", "/admin/users/reset-password", &a_bearer, Some(&a_stepup),
        json!({"targetUserId": admin_b, "newPassword": "attacker-chosen-pass-1"}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, body) = call(&app, http("POST", "/admin/revoke/user", &a_bearer, Some(&a_stepup),
        json!({"userId": admin_b}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(state.wdb.get_user(admin_b).await.unwrap().unwrap().password_hash, "registered-test-hash");
    assert!(!state.is_token_revoked(b_session, admin_b as i64, b_iat).await);

    // Report case action and case status about admin B.
    let (status, body) = call(&app, http("POST", &format!("/server-center/reports/{report_id}/action"), &a_bearer, None,
        json!({"kind": "server_ban", "reason": "x"}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(blacklist.is_user_banned(admin_b as i64).await.is_none());
    let (status, body) = call(&app, http("PUT", &format!("/server-center/reports/{report_id}/status"), &a_bearer, None,
        json!({"status": "dismissed", "resolution": "nothing here", "assignToMe": true}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, body) = call(&app, http("GET", "/server-center/reports", &owner_bearer, None, Value::Null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let report = body["reports"].as_array().unwrap().iter().find(|item| item["id"] == report_id.as_str()).unwrap().clone();
    assert_eq!(report["status"], "open", "{report}");
    assert_eq!(report["actions"], json!([]), "{report}");

    // Listed community roles.
    let (status, body) = call(&app, http("PUT", &format!("/server-center/members/{admin_b}/roles"), &a_bearer, None,
        json!({"roleIds": []}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, body) = call(&app, http("GET", "/server-center/role-holders", &owner_bearer, None, Value::Null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["holders"][admin_b.to_string()], json!([role]));

    // Revoking admin B's upload.
    let (status, body) = call(&app, http("POST", "/admin/uploads/revoke", &a_bearer, None, json!({"filename": "peer.bin"}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(!state.upload_registry.is_revoked("peer.bin").await);

    // Placing a payment block on admin B.
    for path in ["/payments/user-blocks", "/admin/payments/blocks"] {
        let (status, body) = call(&app, http("POST", path, &a_bearer, None, json!({"userId": admin_b, "reason": "x"}))).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {body}");
    }
    let blocks = |app: Router, bearer: String| async move {
        let (status, body) = call(&app, http("GET", "/payments/user-blocks", &bearer, None, Value::Null)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["blocks"].as_array().unwrap().iter().map(|b| b["userId"].as_i64().unwrap()).collect::<Vec<_>>()
    };
    assert!(blocks(app.clone(), owner_bearer.clone()).await.is_empty(), "a refused block wrote nothing");
    assert_eq!(applied(&state), before, "a refused action writes nothing");

    // Lifting the owner's payment block on admin B.
    let (status, body) = call(&app, http("POST", "/payments/user-blocks", &owner_bearer, None,
        json!({"userId": admin_b, "reason": "owner block"}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let before = applied(&state);
    for path in [format!("/payments/user-blocks/{admin_b}"), format!("/admin/payments/blocks/{admin_b}")] {
        let (status, body) = call(&app, http("DELETE", &path, &a_bearer, None, Value::Null)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {body}");
    }
    assert_eq!(blocks(app.clone(), owner_bearer.clone()).await, vec![admin_b as i64]);

    // Lifting a server ban on admin B.
    blacklist.add_user(admin_b as i64, "owner ban", None).await.unwrap();
    socket.emit("admin-unban-user", json!({"targetUserId": admin_b, "requestId": "unban"})).await;
    assert_eq!(socket.event("admin-unban-error").await["error"], "Only the server owner can lift a ban on an administrator");
    assert!(blacklist.is_user_banned(admin_b as i64).await.is_some());
    assert_eq!(applied(&state), before, "a refused action writes nothing");

    observer.settle().await;
    assert!(
        !observer.events.iter().any(|event| BROADCASTS.iter().any(|name| event[0] == *name)),
        "a refused action is not broadcast: {:?}",
        observer.events
    );
    assert!(state.admin_peer_actions_granted().await, "the switch stayed on throughout");
}

/// Lifting a server ban on an admin is the owner's alone, switch on or off,
/// with the same refusal as before; the owner can still lift it, and an
/// admin still lifts a ban on a member.
#[tokio::test]
async fn unban_of_admin_is_owner_only_inline() {
    for switch in [None, Some(SWITCH_ON)] {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = server(tmp.path()).await;
        let (owner, admin_a, admin_b, member) = seed(&state).await;
        let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
        set_switch(tmp.path(), switch);
        let banned_member = state.wdb.create_user("banned-member", None, "registered-test-hash").await.unwrap();
        let blacklist = state.get_blacklist().await.unwrap();
        for id in [admin_b, banned_member] {
            blacklist.add_user(id as i64, "fixture ban", None).await.unwrap();
        }
        let mut observer = Client::connect(&app, &token(&state, member, "m-socket", false)).await;
        observer.settle().await;
        observer.events.clear();
        let mut admin = Client::connect(&app, &token(&state, admin_a, "a-socket", false)).await;

        admin.emit("admin-unban-user", json!({"targetUserId": admin_b, "requestId": "peer"})).await;
        let error = admin.event("admin-unban-error").await;
        assert_eq!(error["error"], "Only the server owner can lift a ban on an administrator", "{switch:?}");
        assert_eq!(error["requestId"], "peer");
        assert_eq!(error["targetUserId"], admin_b);
        assert!(blacklist.is_user_banned(admin_b as i64).await.is_some(), "{switch:?}");
        observer.settle().await;
        assert!(!observer.events.iter().any(|event| event[0] == "user-unbanned"), "{switch:?}");

        admin.emit("admin-unban-user", json!({"targetUserId": banned_member, "requestId": "member"})).await;
        assert_eq!(admin.event("admin-unban-success").await["targetUserId"], banned_member);
        assert!(blacklist.is_user_banned(banned_member as i64).await.is_none());

        let mut owner_socket = Client::connect(&app, &token(&state, owner, "o-socket", false)).await;
        owner_socket.emit("admin-unban-user", json!({"targetUserId": admin_b, "requestId": "owner"})).await;
        assert_eq!(owner_socket.event("admin-unban-success").await["targetUserId"], admin_b);
        assert!(blacklist.is_user_banned(admin_b as i64).await.is_none(), "{switch:?}");
    }
}

// ─── Demotion and community voice moderation (switch ON) ────────────────────

/// A community voice channel with a process-unique id (media replay is
/// process-wide), as in realtime_security_contract.rs.
async fn unique_voice_channel(state: &Arc<AppState>, name: &str, owner: u64) -> String {
    let channel_id = format!("voice-fixture-{}", uuid::Uuid::new_v4());
    let mut channel = wabidb::domain::Channel::new(&channel_id, name, owner);
    channel.channel_kind = ChannelKind::Voice;
    let engine = state.wdb.engine();
    engine.get_or_create_stream_key(&channel_id).await.unwrap();
    engine
        .run_command(wabidb::sequencer::types::CommandCommit {
            caller_user_id: owner,
            caller_device_id: "fixture".into(),
            command_name: "unique_voice_channel_fixture".into(),
            idempotency_key: None,
            room_owner_precondition: None,
            essential: true,
            response_tx: tokio::sync::oneshot::channel().0,
            events: vec![wabidb::sequencer::types::EventToWrite {
                stream_id: channel_id.clone(),
                event_type: "channel_created".into(),
                stream_kind: 6,
                record_kind: wabidb::format::record::RecordKind::Event,
                plaintext: serde_json::to_vec(&channel).unwrap(),
            }],
        })
        .await
        .unwrap();
    assert_eq!(state.wdb.get_channel(&channel_id).await.unwrap().unwrap().channel_kind, ChannelKind::Voice);
    channel_id
}

async fn admin_account(state: &AppState, name: &str, role: &str, owner: u64) -> u64 {
    let uid = state.wdb.create_user(name, None, "registered-test-hash").await.unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId": uid, "workspaceId": "default-workspace", "role": role, "assignedBy": owner}),
        )
        .await
        .unwrap();
    uid
}

impl Client {
    async fn assign(&mut self, target: u64, role: &str, expected: &str) -> Value {
        let request = uuid::Uuid::new_v4().to_string();
        self.emit("assign-role", json!({"targetUserId": target, "roleName": role, "requestId": request})).await;
        let result = self.outcome("assign-role-success", "assign-role-error", expected).await;
        assert_eq!(result["requestId"], request.as_str());
        result
    }
    /// Waits for either `ok` or `err` and asserts that `expected` came, so a
    /// refusal where success is expected fails with the refusal shown.
    async fn outcome(&mut self, ok: &str, err: &str, expected: &str) -> Value {
        for _ in 0..20 {
            if let Some(index) = self.events.iter().position(|event| event[0] == ok || event[0] == err) {
                let event = self.events.remove(index);
                assert_eq!(event[0], expected, "{event}");
                return event[1].clone();
            }
            let batch = Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
            for packet in batch.split('\u{1e}') {
                if let Some(payload) = packet.strip_prefix("42") { self.events.push(serde_json::from_str(payload).unwrap()); }
                else if packet == "2" { Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await; }
            }
        }
        panic!("missing {ok} or {err} event");
    }
    async fn join_voice(&mut self, room: &str) {
        self.emit("voice-channel-join", json!({"channelId": room})).await;
        assert_eq!(self.event("voice-channel-admitted").await["channelId"], room);
    }
    fn saw(&self, name: &str) -> bool {
        self.events.iter().any(|event| event[0] == name)
    }
}

fn stored_role(role: Option<String>) -> String {
    role.unwrap_or_default()
}

/// With the switch on an admin demotes a different admin to Member or
/// Moderator, and the change is recorded as that admin's. With it off,
/// missing or unreadable the same request is refused and writes nothing.
#[tokio::test]
async fn switch_on_admin_demotes_peer_admin_attributed() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, _member) = seed(&state).await;
    let admin_c = admin_account(&state, "admin-c", "Admin", owner).await;
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut socket = Client::connect(&app, &token(&state, admin_a, "a-socket", false)).await;

    for off in SWITCH_OFF_STATES {
        set_switch(tmp.path(), off);
        let before = applied(&state);
        let refused = socket.assign(admin_b, "member", "assign-role-error").await;
        assert_eq!(refused["error"], "Only the server owner can change another administrator's role", "{off:?}");
        assert!(state.is_admin(admin_b as i64).await, "{off:?}");
        assert_eq!(applied(&state), before, "{off:?}: a refused demotion writes nothing");
    }

    set_switch(tmp.path(), Some(SWITCH_ON));
    let done = socket.assign(admin_b, "member", "assign-role-success").await;
    assert_eq!(done["targetUserId"], admin_b);
    assert!(!state.is_admin(admin_b as i64).await);
    assert_eq!(stored_role(state.wdb.get_user_role("default-workspace", admin_b).await.unwrap()), "Member");
    let (status, stats) = call(&app, http("GET", "/admin/stats", &token(&state, owner, "o-stats", false), None, Value::Null)).await;
    assert_eq!(status, StatusCode::OK, "{stats}");
    assert!(
        stats["recentAudit"].as_array().unwrap().iter().any(|row| row["action"] == "role_assigned"
            && row["targetUser"] == "admin-b"
            && row["performedBy"] == "admin-a"
            && row["details"] == "Assigned Member role"),
        "the demotion is recorded as admin A's: {}",
        stats["recentAudit"]
    );

    let done = socket.assign(admin_c, "mod", "assign-role-success").await;
    assert_eq!(done["targetUserId"], admin_c);
    assert_eq!(stored_role(state.wdb.get_user_role("default-workspace", admin_c).await.unwrap()), "Moderator");
    assert_eq!(state.staff_rank(admin_c as i64).await, Some(1));
}

/// Pins, switch on: nobody but the owner makes an admin, the owner's role and
/// a configured admin's role cannot be changed this way, and the old
/// remove-role command still refuses an admin target. Nothing is written or
/// broadcast.
#[tokio::test]
async fn switch_on_admin_still_cannot_make_admin_or_touch_owner_or_configured_admin() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = configured_server(tmp.path(), vec![MATRIX_CONFIGURED_ADMIN]).await;
    let x = matrix(&state).await;
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    set_switch(tmp.path(), Some(SWITCH_ON));
    let mut observer = Client::connect(&app, &token(&state, x.u as u64, "u-socket", false)).await;
    observer.settle().await;
    observer.events.clear();
    let mut socket = Client::connect(&app, &token(&state, x.a as u64, "a-socket", false)).await;
    let before = applied(&state);

    for target in [x.u, x.m] {
        let refused = socket.assign(target as u64, "Admin", "assign-role-error").await;
        assert_eq!(refused["error"], "Only the server owner can make an administrator", "target {target}");
    }
    // Re-granting Admin to a peer admin is refused too (by rank before the
    // switch existed, by the grant ceiling once the peer check passes).
    socket.assign(x.b as u64, "Admin", "assign-role-error").await;
    let refused = socket.assign(x.owner as u64, "member", "assign-role-error").await;
    assert_eq!(refused["error"], "The server owner's role cannot be changed");
    for role in ["member", "mod"] {
        let refused = socket.assign(x.configured as u64, role, "assign-role-error").await;
        assert_eq!(
            refused["error"],
            "This member is a configured administrator. Change the server configuration to remove administrator access."
        );
    }
    socket.emit("remove-role", json!({"targetUserId": x.b, "roleName": "member"})).await;
    assert_eq!(socket.event("remove-role-error").await["error"], "Only the server owner can change another administrator's role");

    assert_eq!(applied(&state), before, "a refused role change writes nothing");
    assert!(state.is_admin(x.b).await && state.is_admin(x.configured).await && state.is_owner(x.owner).await);
    assert!(!state.is_admin(x.u).await && !state.is_admin(x.m).await);
    observer.settle().await;
    assert!(
        !observer.events.iter().any(|event| event[0] == "role-updated" || event[0] == "user-role-updated"),
        "a refused role change is not broadcast: {:?}",
        observer.events
    );
}

/// Switch on, community voice: an admin mutes, deafens, kicks and moves a
/// different admin. The owner stays out of reach, and a moderator gains
/// nothing over another moderator.
#[tokio::test(flavor = "current_thread")]
async fn switch_on_admin_mutes_deafens_kicks_and_moves_peer_admin() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, _member) = seed(&state).await;
    let moderator = admin_account(&state, "mod-m", "Moderator", owner).await;
    let peer_moderator = admin_account(&state, "mod-n", "Moderator", owner).await;
    let room = unique_voice_channel(&state, "peer voice", owner).await;
    let other = unique_voice_channel(&state, "peer voice two", owner).await;
    for channel in [&room, &other] {
        for uid in [owner, admin_a, admin_b, moderator, peer_moderator] {
            state.wdb.add_channel_member(channel, uid, MemberRole::Member).await.unwrap();
        }
    }
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    set_switch(tmp.path(), Some(SWITCH_ON));
    let mut owner_c = Client::connect(&app, &token(&state, owner, "o-socket", false)).await;
    let mut a_c = Client::connect(&app, &token(&state, admin_a, "a-socket", false)).await;
    let mut b_c = Client::connect(&app, &token(&state, admin_b, "b-socket", false)).await;
    let mut mod_c = Client::connect(&app, &token(&state, moderator, "m-socket", false)).await;
    let mut peer_mod_c = Client::connect(&app, &token(&state, peer_moderator, "n-socket", false)).await;
    for client in [&mut owner_c, &mut a_c, &mut b_c, &mut peer_mod_c] {
        client.join_voice(&room).await;
    }

    // Refused: the owner as target, and a moderator on a peer moderator.
    let before = applied(&state);
    for (command, error) in [("voice-mute", "voice-mute-error"), ("voice-deafen", "voice-deafen-error")] {
        a_c.emit(command, json!({"channelId": room, "targetUserId": owner})).await;
        assert!(a_c.event(error).await["error"].as_str().unwrap().contains("lower rank"), "{command} on the owner");
    }
    a_c.emit("voice-channel-kick", json!({"channelId": room, "targetUserId": format!("user-{owner}")})).await;
    assert_eq!(a_c.event("voice-channel-kick-error").await["error"], "You can only kick members of lower rank");
    a_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{owner}"), "toChannelId": other})).await;
    assert!(a_c.event("move-user-to-voice-channel-error").await["error"].as_str().unwrap().contains("lower rank"));
    mod_c.emit("voice-channel-kick", json!({"channelId": room, "targetUserId": format!("user-{peer_moderator}")})).await;
    assert_eq!(mod_c.event("voice-channel-kick-error").await["error"], "You can only kick members of lower rank");
    assert_eq!(applied(&state), before, "a refused action writes nothing");
    assert!(!state.wdb.is_user_muted(&room, owner).await.unwrap() && !state.wdb.is_user_deafened(&room, owner).await.unwrap());
    for client in [&mut owner_c, &mut peer_mod_c] {
        client.settle().await;
        for name in ["voice-self-kicked", "voice-self-moved", "voice-user-muted", "voice-user-deafened"] {
            assert!(!client.saw(name), "a refused action reached {name}: {:?}", client.events);
        }
    }

    // Allowed: admin A on admin B.
    a_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{admin_b}"), "toChannelId": other})).await;
    assert_eq!(a_c.outcome("breakout-user-moved", "move-user-to-voice-channel-error", "breakout-user-moved").await["toChannelId"], other.as_str());
    assert_eq!(b_c.event("voice-self-moved").await["toChannelId"], other.as_str());
    a_c.emit("voice-channel-kick", json!({"channelId": other, "targetUserId": format!("user-{admin_b}")})).await;
    a_c.settle().await;
    assert!(!a_c.saw("voice-channel-kick-error"), "{:?}", a_c.events);
    assert_eq!(b_c.event("voice-self-kicked").await["channelId"], other.as_str());
    a_c.emit("voice-mute", json!({"channelId": room, "targetUserId": admin_b})).await;
    assert_eq!(a_c.outcome("voice-user-muted", "voice-mute-error", "voice-user-muted").await["dbUserId"], admin_b);
    assert!(state.wdb.is_user_muted(&room, admin_b).await.unwrap());
    a_c.emit("voice-deafen", json!({"channelId": room, "targetUserId": admin_b})).await;
    assert_eq!(a_c.outcome("voice-user-deafened", "voice-deafen-error", "voice-user-deafened").await["dbUserId"], admin_b);
    assert!(state.wdb.is_user_deafened(&room, admin_b).await.unwrap());
}

/// Switch on: an admin lifts a voice mute or deafen on a different admin only
/// when it is attributed to someone other than the current owner.
#[tokio::test(flavor = "current_thread")]
async fn switch_on_peer_lift_only_for_non_owner_placed() {
    use wabidb::projections::voice_restrictions::{encode_key, DEAFENS, MUTES};
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, _member) = seed(&state).await;
    let admin_c = admin_account(&state, "admin-c", "Admin", owner).await;
    let room = unique_voice_channel(&state, "peer lift", owner).await;
    for uid in [owner, admin_a, admin_b, admin_c] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    set_switch(tmp.path(), Some(SWITCH_ON));
    let mut owner_c = Client::connect(&app, &token(&state, owner, "o-socket", false)).await;
    let mut a_c = Client::connect(&app, &token(&state, admin_a, "a-socket", false)).await;
    let mut b_c = Client::connect(&app, &token(&state, admin_b, "b-socket", false)).await;
    let mut c_c = Client::connect(&app, &token(&state, admin_c, "c-socket", false)).await;
    for client in [&mut owner_c, &mut a_c, &mut b_c, &mut c_c] {
        client.join_voice(&room).await;
    }

    let cases = [
        ("voice-mute", "voice-user-muted", "voice-unmute", "voice-unmute-error", "voice-user-unmuted",
            "The server owner placed this mute; only the owner can lift it",
            "This mute has no recorded placer; only the server owner can lift it"),
        ("voice-deafen", "voice-user-deafened", "voice-undeafen", "voice-undeafen-error", "voice-user-undeafened",
            "The server owner placed this deafen; only the owner can lift it",
            "This deafen has no recorded placer; only the server owner can lift it"),
    ];
    let restricted = |state: Arc<AppState>, room: String, place: &'static str| async move {
        if place == "voice-mute" {
            state.wdb.is_user_muted(&room, admin_b).await.unwrap()
        } else {
            state.wdb.is_user_deafened(&room, admin_b).await.unwrap()
        }
    };
    for (place, placed, lift, error, lifted, refusal, _) in cases {
        // The current owner's restriction stays the owner's to lift.
        owner_c.emit(place, json!({"channelId": room, "targetUserId": admin_b})).await;
        assert_eq!(owner_c.event(placed).await["dbUserId"], admin_b);
        a_c.settle().await;
        a_c.events.clear();
        b_c.settle().await;
        b_c.events.clear();
        let before = applied(&state);
        a_c.emit(lift, json!({"channelId": room, "targetUserId": admin_b})).await;
        assert_eq!(a_c.event(error).await["error"], refusal, "{lift} of the owner's {place}");
        assert!(restricted(state.clone(), room.clone(), place).await);
        assert_eq!(applied(&state), before, "a refused lift writes nothing");
        b_c.settle().await;
        assert!(!b_c.saw(lifted), "a refused lift was broadcast");
        owner_c.emit(lift, json!({"channelId": room, "targetUserId": admin_b})).await;
        assert_eq!(owner_c.event(lifted).await["dbUserId"], admin_b);

        // Another admin's restriction, and one admin B placed on itself, can be lifted.
        for placer in [&mut c_c, &mut b_c] {
            placer.emit(place, json!({"channelId": room, "targetUserId": admin_b})).await;
            assert_eq!(placer.event(placed).await["dbUserId"], admin_b);
            a_c.settle().await;
            a_c.events.clear();
            a_c.emit(lift, json!({"channelId": room, "targetUserId": admin_b})).await;
            assert_eq!(a_c.outcome(lifted, error, lifted).await["dbUserId"], admin_b);
            assert!(!restricted(state.clone(), room.clone(), place).await);
        }

        // A restriction admin C placed on admin B: B's own lift is refused,
        // and the refusal does not cite rank, since admin A of B's rank may lift it.
        c_c.settle().await;
        c_c.events.clear();
        c_c.emit(place, json!({"channelId": room, "targetUserId": admin_b})).await;
        assert_eq!(c_c.event(placed).await["dbUserId"], admin_b);
        b_c.settle().await;
        b_c.events.clear();
        b_c.emit(lift, json!({"channelId": room, "targetUserId": admin_b})).await;
        let text = b_c.event(error).await["error"].as_str().unwrap().to_string();
        assert!(!text.contains("higher rank") && !text.contains("lower rank"),
            "self-{lift} refusal must not cite rank while a peer may lift: {text}");
        assert!(restricted(state.clone(), room.clone(), place).await);
        a_c.settle().await;
        a_c.events.clear();
        a_c.emit(lift, json!({"channelId": room, "targetUserId": admin_b})).await;
        assert_eq!(a_c.outcome(lifted, error, lifted).await["dbUserId"], admin_b);
        assert!(!restricted(state.clone(), room.clone(), place).await);
    }

    // An unattributed restriction (written before actor metadata) is not
    // shown to be non-owner, so the peer lift refuses it.
    let ps = state.wdb.engine().projection_state();
    let seq = ps.applied_commit_seq();
    ps.insert(MUTES, encode_key(&room, admin_b), serde_json::to_vec(&json!({"channel_id": room, "user_id": admin_b,
        "muted_by_user_id": 0, "until_micros": i64::MAX, "set_at_micros": 0})).unwrap(), seq);
    ps.insert(DEAFENS, encode_key(&room, admin_b), serde_json::to_vec(&json!({"channel_id": room, "user_id": admin_b,
        "deafened_by_user_id": 0, "set_at_micros": 0})).unwrap(), seq);
    a_c.settle().await;
    a_c.events.clear();
    for (_, _, lift, error, _, _, unattributed) in cases {
        a_c.emit(lift, json!({"channelId": room, "targetUserId": admin_b})).await;
        assert_eq!(a_c.event(error).await["error"], unattributed, "{lift} of an unattributed restriction");
    }
    assert!(state.wdb.is_user_muted(&room, admin_b).await.unwrap() && state.wdb.is_user_deafened(&room, admin_b).await.unwrap());
    assert_eq!(applied(&state), seq);
}

/// Switch on: placing a new voice mute or deafen over one the current owner
/// placed on an admin is refused, both for a peer admin and for the admin
/// itself, so the owner's restriction cannot be re-attributed and then lifted.
#[tokio::test(flavor = "current_thread")]
async fn switch_on_remute_cannot_launder_owner_placed_restriction() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, _member) = seed(&state).await;
    let room = unique_voice_channel(&state, "launder", owner).await;
    for uid in [owner, admin_a, admin_b] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    set_switch(tmp.path(), Some(SWITCH_ON));
    let mut owner_c = Client::connect(&app, &token(&state, owner, "o-socket", false)).await;
    let mut a_c = Client::connect(&app, &token(&state, admin_a, "a-socket", false)).await;
    let mut b_c = Client::connect(&app, &token(&state, admin_b, "b-socket", false)).await;
    for client in [&mut owner_c, &mut a_c, &mut b_c] {
        client.join_voice(&room).await;
    }

    for (place, placed, place_error, lift, lift_error, lifted) in [
        ("voice-mute", "voice-user-muted", "voice-mute-error", "voice-unmute", "voice-unmute-error", "voice-user-unmuted"),
        ("voice-deafen", "voice-user-deafened", "voice-deafen-error", "voice-undeafen", "voice-undeafen-error", "voice-user-undeafened"),
    ] {
        let restricted = || {
            let (state, room) = (state.clone(), room.clone());
            async move {
                if place == "voice-mute" {
                    state.wdb.is_user_muted(&room, admin_b).await.unwrap()
                } else {
                    state.wdb.is_user_deafened(&room, admin_b).await.unwrap()
                }
            }
        };
        owner_c.emit(place, json!({"channelId": room, "targetUserId": admin_b})).await;
        assert_eq!(owner_c.event(placed).await["dbUserId"], admin_b);
        // A peer admin re-placing, then the admin itself re-placing; each
        // then tries to lift.
        for actor in [&mut a_c, &mut b_c] {
            actor.settle().await;
            actor.events.clear();
            let before = applied(&state);
            actor.emit(place, json!({"channelId": room, "targetUserId": admin_b})).await;
            assert_eq!(actor.outcome(placed, place_error, place_error).await["error"],
                "A restriction the owner placed is changed only by the owner", "re-{place} over the owner's");
            actor.emit(lift, json!({"channelId": room, "targetUserId": admin_b})).await;
            actor.outcome(lifted, lift_error, lift_error).await;
            assert_eq!(applied(&state), before, "a refused re-{place} or {lift} writes nothing");
            assert!(restricted().await, "the owner's {place} must survive");
        }
        owner_c.settle().await;
        assert!(!owner_c.saw(lifted), "a refused lift was broadcast");
        owner_c.emit(lift, json!({"channelId": room, "targetUserId": admin_b})).await;
        assert_eq!(owner_c.outcome(lifted, lift_error, lifted).await["dbUserId"], admin_b);
        assert!(!restricted().await);
    }
}

/// Switch off or on: an admin cannot place a voice mute or deafen on itself
/// over one someone else placed, which would re-attribute it to the admin
/// and let it lift that restriction alone.
#[tokio::test(flavor = "current_thread")]
async fn self_replace_cannot_launder_restriction_placed_by_another() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, _member) = seed(&state).await;
    let room = unique_voice_channel(&state, "self launder", owner).await;
    for uid in [owner, admin_a, admin_b] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut b_c = Client::connect(&app, &token(&state, admin_b, "b-socket", false)).await;
    b_c.join_voice(&room).await;

    for switch in [None, Some(SWITCH_ON)] {
        set_switch(tmp.path(), switch);
        for (place, placed, place_error, lift, lift_error, lifted) in [
            ("voice-mute", "voice-user-muted", "voice-mute-error", "voice-unmute", "voice-unmute-error", "voice-user-unmuted"),
            ("voice-deafen", "voice-user-deafened", "voice-deafen-error", "voice-undeafen", "voice-undeafen-error", "voice-user-undeafened"),
        ] {
            // Admin A's restriction on admin B (placed under the switch, or
            // while B ranked lower).
            if place == "voice-mute" {
                state.wdb.mute_user(&room, admin_a, admin_b, i64::MAX).await.unwrap();
            } else {
                state.wdb.deafen_user(&room, admin_a, admin_b).await.unwrap();
            }
            let restricted = || {
                let (state, room) = (state.clone(), room.clone());
                async move {
                    if place == "voice-mute" {
                        state.wdb.is_user_muted(&room, admin_b).await.unwrap()
                    } else {
                        state.wdb.is_user_deafened(&room, admin_b).await.unwrap()
                    }
                }
            };
            b_c.settle().await;
            b_c.events.clear();
            let before = applied(&state);
            b_c.emit(place, json!({"channelId": room, "targetUserId": admin_b})).await;
            assert_eq!(b_c.outcome(placed, place_error, place_error).await["error"],
                "A restriction someone else placed on you is changed only by a higher rank", "self re-{place} ({switch:?})");
            b_c.emit(lift, json!({"channelId": room, "targetUserId": admin_b})).await;
            b_c.outcome(lifted, lift_error, lift_error).await;
            assert_eq!(applied(&state), before, "a refused self re-{place} or {lift} writes nothing ({switch:?})");
            assert!(restricted().await, "admin A's {place} must survive ({switch:?})");
            if place == "voice-mute" {
                state.wdb.unmute_user(&room, owner, admin_b).await.unwrap();
            } else {
                state.wdb.undeafen_user(&room, owner, admin_b).await.unwrap();
            }
        }
    }
}

/// Switch on: an admin auto-assigns, moves into and closes breakout rooms
/// holding a different admin; the owner inside a room still blocks closing.
#[tokio::test(flavor = "current_thread")]
async fn switch_on_close_breakouts_with_peer_admin_inside() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, _member) = seed(&state).await;
    let mut parents = Vec::new();
    for name in ["peer breakouts", "auto breakouts", "owner breakouts"] {
        let parent = unique_voice_channel(&state, name, owner).await;
        for uid in [owner, admin_a, admin_b] {
            state.wdb.add_channel_member(&parent, uid, MemberRole::Member).await.unwrap();
        }
        parents.push(parent);
    }
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    set_switch(tmp.path(), Some(SWITCH_ON));
    let mut owner_c = Client::connect(&app, &token(&state, owner, "o-socket", false)).await;
    let mut a_c = Client::connect(&app, &token(&state, admin_a, "a-socket", false)).await;
    let mut b_c = Client::connect(&app, &token(&state, admin_b, "b-socket", false)).await;

    async fn create(creator: &mut Client, parent: &str, auto_assign: bool) -> Vec<String> {
        creator.emit("create-breakout-rooms", json!({"parentChannelId": parent, "roomCount": 2, "autoAssign": auto_assign})).await;
        let rooms = loop {
            let rooms = creator.event("breakout-rooms-created").await;
            if rooms["parentChannelId"] == parent { break rooms; }
        };
        rooms["rooms"].as_array().unwrap().iter().map(|room| room["id"].as_str().unwrap().to_string()).collect()
    }

    // Move admin B into admin A's breakout, then close it with B inside.
    b_c.join_voice(&parents[0]).await;
    let rooms = create(&mut a_c, &parents[0], false).await;
    a_c.emit("move-user-to-breakout", json!({"parentChannelId": parents[0], "targetUserId": format!("user-{admin_b}"),
        "toChannelId": rooms[0]})).await;
    assert_eq!(a_c.outcome("breakout-user-moved", "breakout-rooms-error", "breakout-user-moved").await["toChannelId"], rooms[0].as_str());
    assert_eq!(b_c.event("voice-self-moved").await["toChannelId"], rooms[0].as_str());
    a_c.emit("close-breakout-rooms", json!({"parentChannelId": parents[0]})).await;
    let closed = a_c.outcome("breakout-rooms-closed", "breakout-rooms-error", "breakout-rooms-closed").await;
    assert_eq!(closed["parentChannelId"], parents[0].as_str());
    assert_eq!(b_c.event("voice-self-moved").await["toChannelId"], parents[0].as_str());
    for room in &rooms {
        assert!(state.wdb.get_channel(room).await.unwrap().is_none());
    }

    // Auto-assign takes admin B along, and leaves the owner where it is.
    b_c.join_voice(&parents[1]).await;
    owner_c.join_voice(&parents[1]).await;
    owner_c.settle().await;
    owner_c.events.clear();
    let rooms = create(&mut a_c, &parents[1], true).await;
    a_c.settle().await;
    b_c.settle().await;
    assert!(b_c.saw("voice-self-moved"), "auto-assign left admin B behind: {:?}", a_c.events);
    let moved = b_c.event("voice-self-moved").await;
    assert!(rooms.iter().any(|room| moved["toChannelId"] == room.as_str()), "{moved}");
    owner_c.settle().await;
    assert!(!owner_c.saw("voice-self-moved"), "auto-assign moved the owner");
    a_c.events.clear();
    a_c.emit("close-breakout-rooms", json!({"parentChannelId": parents[1]})).await;
    let closed = a_c.outcome("breakout-rooms-closed", "breakout-rooms-error", "breakout-rooms-closed").await;
    assert_eq!(closed["parentChannelId"], parents[1].as_str());

    // The owner inside an admin's breakouts still blocks closing.
    let rooms = create(&mut a_c, &parents[2], false).await;
    owner_c.join_voice(&rooms[0]).await;
    owner_c.settle().await;
    owner_c.events.clear();
    a_c.settle().await;
    a_c.events.clear();
    a_c.emit("close-breakout-rooms", json!({"parentChannelId": parents[2]})).await;
    let error = a_c.event("breakout-rooms-error").await;
    assert!(error["error"].as_str().unwrap().contains("outranks"), "{error}");
    owner_c.settle().await;
    assert!(!owner_c.saw("voice-self-moved") && !owner_c.saw("breakout-rooms-closed"), "{:?}", owner_c.events);
    for room in &rooms {
        assert!(state.wdb.get_channel(room).await.unwrap().is_some(), "a refused close deleted {room}");
    }
}

// ─── Community content (switch ON) ──────────────────────────────────────────

/// A one-slide deck update, as in workspace_contract.rs.
fn deck_update() -> String {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use yrs::{Map, ReadTxn, Transact};
    let mut options = yrs::Options::default();
    options.offset_kind = yrs::OffsetKind::Utf16;
    let doc = yrs::Doc::with_options(options);
    let title = doc.get_or_insert_text("title");
    doc.get_or_insert_text("body");
    let data = doc.get_or_insert_map("data");
    {
        use yrs::Text;
        let mut tx = doc.transact_mut();
        title.insert(&mut tx, 0, "Admin deck");
        data.insert(&mut tx, "schema", yrs::Any::from_json("1").unwrap());
        let slides = json!({uuid::Uuid::new_v4().to_string(): {"title": "Agenda", "body": "Visible slide", "position": 0}});
        data.insert(&mut tx, "slides", yrs::Any::from_json(&slides.to_string()).unwrap());
    }
    let update = doc.transact().encode_state_as_update_v1(&yrs::StateVector::default());
    STANDARD.encode(update)
}

/// The owner enables presentations; `presenter` creates a deck and shares it
/// with `viewer` directly, so a presentation of it with no channel is
/// readable by `viewer`. Returns the deck id and its sequence.
async fn present_deck(state: &AppState, app: &Router, owner: u64, presenter: u64, viewer: u64) -> (String, Value) {
    let (status, body) = call(app, http("PUT", "/workspace/capabilities", &token(state, owner, "o-caps", false), None,
        json!({"sheets": false, "present": true}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let deck = uuid::Uuid::new_v4().to_string();
    let bearer = token(state, presenter, "deck", false);
    let (status, created) = call(app, http("POST", "/workspace/artifacts", &bearer, None,
        json!({"id": deck, "kind": "present", "format": "native", "mode": "live", "update": deck_update()}))).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let (status, shared) = call(app, http("POST", &format!("/workspace/artifacts/{deck}/access"), &bearer, None, json!({
        "expectedRevision": created["meta"]["accessRevision"], "grants": {viewer.to_string(): "viewer"},
        "channelId": null, "channelRole": "viewer", "mode": "live",
    }))).await;
    assert_eq!(status, StatusCode::OK, "{shared}");
    (deck, shared["meta"]["sequence"].clone())
}

async fn start_presentation(app: &Router, bearer: &str, deck: &str, sequence: &Value, channel: Option<&str>) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    let (status, body) = call(app, http("POST", "/workspace/presentations", bearer, None,
        json!({"id": id, "artifactId": deck, "channelId": channel, "sourceSequence": sequence}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    id
}

/// The presentation as `bearer` reads it (generation and sequence for a control).
async fn presentation(app: &Router, bearer: &str, id: &str) -> Value {
    let (status, body) = call(app, http("GET", &format!("/workspace/presentations/{id}"), bearer, None, Value::Null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

async fn present_action(app: &Router, bearer: &str, id: &str, current: &Value, mut action: Value) -> (StatusCode, Value) {
    action["generation"] = current["generation"].clone();
    action["sequence"] = current["sequence"].clone();
    call(app, http("POST", &format!("/workspace/presentations/{id}"), bearer, None, action)).await
}

fn presentation_ended(state: &AppState, id: &str) -> bool {
    state.wdb.workspace_get(&format!("session:{id}")).unwrap().unwrap().value["ended"] == json!(true)
}

impl Client {
    async fn join_channel(&mut self, channel: &str) {
        self.emit("join-channel", json!(channel)).await;
        assert_eq!(self.event("channel-messages").await["channelId"], channel);
    }
}

const CONTENT_BROADCASTS: &[&str] = &["message-deleted", "message-pinned", "message-edited", "message-updated"];

/// Switch on: an admin deletes and pins a different admin's community
/// message and ends their channel presentation. The owner's content, DMs and
/// groups, editing, album items and channel-less presentations stay out of
/// reach, and a refusal writes and broadcasts nothing.
#[tokio::test(flavor = "current_thread")]
async fn switch_on_peer_content_actions() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let room = state.wdb.create_channel("peer content", ChannelKind::Text, owner, false).await.unwrap();
    let board = state.wdb.create_channel("peer board", ChannelKind::Forum, owner, false).await.unwrap();
    for channel in [&room, &board] {
        for id in [owner, admin_a, admin_b, member] {
            state.wdb.add_channel_member(channel, id, MemberRole::Member).await.unwrap();
        }
    }
    let group = format!("group-{}", uuid::Uuid::new_v4());
    state.wdb.create_group(&group, "peer group", admin_b, &[admin_a, admin_b]).await.unwrap();
    let b_message = state.wdb.send_message(&room, admin_b, "admin b wrote this", false, &[]).await.unwrap();
    let b_pinned = state.wdb.send_message(&room, admin_b, "admin b pin me", false, &[]).await.unwrap();
    let owner_message = state.wdb.send_message(&room, owner, "the owner wrote this", false, &[]).await.unwrap();
    let b_group_message = state.wdb.send_message(&group, admin_b, "admin b in the group", false, &[]).await.unwrap();
    let thread = state.wdb.create_forum_thread(&board, "admin b post", admin_b, Some("admin b title"), None, Some("General")).await.unwrap();
    let work = state.wdb.upload_gallery_work(&board, "admin b work", "caption", "/uploads/b-work.png", "image/png", "General", false, admin_b)
        .await.unwrap();
    let owner_album = state.wdb.create_album("channel", &board, "owner album", owner).await.unwrap();
    state.upload_registry
        .record("peer-b.png", "peer-b.png", Some(board.clone()), Some(admin_b as i64), UploadKind::Attachment, 4)
        .await
        .unwrap();
    let item = state.wdb.add_item(&owner_album, "/uploads/peer-b.png", "peer-b.png", None, None, None, admin_b).await.unwrap();
    let (deck, sequence) = present_deck(&state, &app, owner, admin_b, admin_a).await;
    let b_bearer = token(&state, admin_b, "b-access", false);
    let a_bearer = token(&state, admin_a, "a-access", false);
    let in_channel = start_presentation(&app, &b_bearer, &deck, &sequence, Some(&room)).await;
    let no_channel = start_presentation(&app, &b_bearer, &deck, &sequence, None).await;
    let handed_off = start_presentation(&app, &b_bearer, &deck, &sequence, Some(&room)).await;
    let current = presentation(&app, &b_bearer, &handed_off).await;
    let (status, body) = present_action(&app, &b_bearer, &handed_off, &current, json!({"action": "handoff", "targetUserId": owner})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["controller"], owner);

    let mut observer = Client::connect(&app, &token(&state, member, "m-socket", false)).await;
    observer.join_channel(&room).await;
    let mut socket = Client::connect(&app, &token(&state, admin_a, "a-socket", false)).await;
    socket.join_channel(&room).await;
    socket.join_channel(&group).await;

    // Pins live in the session cache, which state.wdb.send_message does not
    // fill; seed it as the socket send path would, so a pin is observable.
    {
        let mut session = state.session_messages.write().await;
        for (channel, id, text) in [(&room, &b_pinned, "admin b pin me"), (&group, &b_group_message, "admin b in the group")] {
            session.entry(channel.clone()).or_default().push(json!({
                "id": id, "userId": format!("user-{admin_b}"), "text": text, "isPinned": false,
            }));
        }
    }
    let cached_pin = |channel: String, id: String| {
        let state = state.clone();
        async move {
            let session = state.session_messages.read().await;
            session.get(&channel).unwrap().iter().find(|m| m["id"] == id.as_str()).unwrap()["isPinned"].clone()
        }
    };

    // Pinning in a group is unchanged: allowed for an admin participant, off
    // and on. Each toggle flips the pin, so it reads pinned, then unpinned.
    for (switch, expected) in [(None, true), (Some(SWITCH_ON), false)] {
        set_switch(tmp.path(), switch);
        socket.emit("toggle-pin-message", json!({"channelId": group, "messageId": b_group_message})).await;
        let pinned = socket.outcome("message-pinned", "pin-error", "message-pinned").await;
        assert_eq!(pinned["messageId"], b_group_message.as_str(), "{switch:?}");
        assert_eq!(pinned["isPinned"], expected, "{switch:?}: {pinned}");
        assert_eq!(cached_pin(group.clone(), b_group_message.clone()).await, expected, "{switch:?}");
    }
    assert!(state.admin_peer_actions_granted().await);

    // Still refused with the switch on.
    let no_channel_now = presentation(&app, &a_bearer, &no_channel).await;
    let handed_off_now = presentation(&app, &a_bearer, &handed_off).await;
    observer.settle().await;
    observer.events.clear();
    let before = applied(&state);
    socket.emit("delete-message", json!({"channelId": room, "messageId": owner_message})).await;
    let refused = socket.outcome("message-deleted", "delete-error", "delete-error").await;
    assert_eq!(refused["error"], "You can only delete messages of members of lower rank");
    socket.emit("toggle-pin-message", json!({"channelId": room, "messageId": owner_message})).await;
    let refused = socket.outcome("message-pinned", "pin-error", "pin-error").await;
    assert_eq!(refused["error"], "You can only pin messages of members of lower rank");
    socket.emit("delete-message", json!({"channelId": group, "messageId": b_group_message})).await;
    let refused = socket.outcome("message-deleted", "delete-error", "delete-error").await;
    assert_eq!(refused["error"], "Cannot delete others' messages");
    socket.emit("edit-message", json!({"channelId": room, "messageId": b_message, "newText": "admin a rewrote it"})).await;
    assert_eq!(socket.outcome("message-edited", "edit-error", "edit-error").await["code"], "rank");
    let (status, body) = call(&app, http("PUT", &format!("/forum/{board}/threads/{thread}/posts/{thread}"), &a_bearer, None,
        json!({"body": "admin a rewrote it", "title": "admin b title", "tags": [], "category": "General"}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, body) = call(&app, http("PUT", &format!("/gallery/{board}/works/{work}"), &a_bearer, None,
        json!({"title": "admin a work", "caption": "caption", "category": "General", "isWip": false}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, body) = call(&app, http("DELETE", &format!("/albums/{owner_album}/items/{item}"), &a_bearer, None, Value::Null)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    for (id, current) in [(&no_channel, &no_channel_now), (&handed_off, &handed_off_now)] {
        let (status, body) = present_action(&app, &a_bearer, id, current, json!({"action": "end"})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert!(!presentation_ended(&state, id));
    }
    assert_eq!(applied(&state), before, "a refused action writes nothing");
    assert!(!state.wdb.get_message_typed(&owner_message).await.unwrap().unwrap().is_deleted);
    assert!(!state.wdb.get_message_typed(&b_group_message).await.unwrap().unwrap().is_deleted);
    assert_eq!(state.wdb.get_message_typed(&b_message).await.unwrap().unwrap().content, "admin b wrote this");
    assert_eq!(state.wdb.get_forum_post(&board, &thread, &thread).await.unwrap().unwrap().body, "admin b post");
    assert_eq!(state.wdb.get_gallery_work(&board, &work).await.unwrap().unwrap().title, "admin b work");
    assert_eq!(state.wdb.list_items(&owner_album).await.unwrap().len(), 1);
    observer.settle().await;
    assert!(
        !observer.events.iter().any(|event| CONTENT_BROADCASTS.iter().any(|name| event[0] == *name)),
        "a refused action is not broadcast: {:?}",
        observer.events
    );

    // Allowed with the switch on: admin A on admin B's community content.
    socket.emit("delete-message", json!({"channelId": room, "messageId": b_message})).await;
    let deleted = socket.outcome("message-deleted", "delete-error", "message-deleted").await;
    assert_eq!(deleted["messageId"], b_message.as_str());
    assert!(state.wdb.get_message_typed(&b_message).await.unwrap().unwrap().is_deleted);
    socket.emit("toggle-pin-message", json!({"channelId": room, "messageId": b_pinned})).await;
    let pinned = socket.outcome("message-pinned", "pin-error", "message-pinned").await;
    assert_eq!(pinned["messageId"], b_pinned.as_str());
    assert_eq!(pinned["isPinned"], true, "admin A pinned admin B's message: {pinned}");
    assert_eq!(cached_pin(room.clone(), b_pinned.clone()).await, true);
    let current = presentation(&app, &a_bearer, &in_channel).await;
    let (status, body) = present_action(&app, &a_bearer, &in_channel, &current, json!({"action": "end"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(presentation_ended(&state, &in_channel));
}

/// Switch on: an admin deletes a different admin's forum post, gallery work,
/// feedback on a gallery work and album in a community channel. With the
/// switch off each is refused as before; with it on, the owner's post, work,
/// feedback and album stay out of reach and editing stays refused.
#[tokio::test(flavor = "current_thread")]
async fn switch_on_admin_deletes_peer_admin_forum_gallery_feedback_album() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let board = state.wdb.create_channel("peer delete board", ChannelKind::Forum, owner, false).await.unwrap();
    for id in [owner, admin_a, admin_b, member] {
        state.wdb.add_channel_member(&board, id, MemberRole::Member).await.unwrap();
    }
    let thread = state.wdb.create_forum_thread(&board, "admin b post", admin_b, Some("admin b title"), None, Some("General")).await.unwrap();
    let owner_thread = state.wdb.create_forum_thread(&board, "owner post", owner, Some("owner title"), None, Some("General")).await.unwrap();
    let work = state.wdb.upload_gallery_work(&board, "admin b work", "caption", "/uploads/b-work.png", "image/png", "General", false, admin_b)
        .await.unwrap();
    let owner_work = state.wdb.upload_gallery_work(&board, "owner work", "caption", "/uploads/o-work.png", "image/png", "General", false, owner)
        .await.unwrap();
    let feedback = state.wdb.add_gallery_feedback(&board, &owner_work, "admin b feedback", 10.0, 10.0, admin_b).await.unwrap();
    let owner_feedback = state.wdb.add_gallery_feedback(&board, &work, "owner feedback", 20.0, 20.0, owner).await.unwrap();
    let b_album = state.wdb.create_album("channel", &board, "admin b album", admin_b).await.unwrap();
    let owner_album = state.wdb.create_album("channel", &board, "owner album", owner).await.unwrap();
    let a_bearer = token(&state, admin_a, "a-access", false);
    let feedback_live = |work: String, id: String| {
        let state = state.clone();
        let board = board.clone();
        async move {
            state.wdb.list_gallery_feedback(&board, &work).await.unwrap().iter().any(|f| f.feedback_id == id && !f.is_deleted)
        }
    };
    let album_live = |id: String| {
        let state = state.clone();
        let board = board.clone();
        async move { state.wdb.list_albums("channel", &board).await.unwrap().iter().any(|album| album.album_id == id) }
    };
    let peer_paths = [
        format!("/forum/{board}/threads/{thread}/posts/{thread}"),
        format!("/gallery/{board}/works/{owner_work}/feedback/{feedback}"),
        format!("/gallery/{board}/works/{work}"),
        format!("/albums/{b_album}"),
    ];

    // Switch off: refused as before, nothing written.
    set_switch(tmp.path(), None);
    let before = applied(&state);
    for path in &peer_paths {
        let (status, body) = call(&app, http("DELETE", path, &a_bearer, None, Value::Null)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "switch off {path}: {body}");
    }
    assert_eq!(applied(&state), before, "a refused action writes nothing");

    set_switch(tmp.path(), Some(SWITCH_ON));
    assert!(state.admin_peer_actions_granted().await);
    // The owner's post, work, feedback and album stay out of reach, and
    // editing admin B's content stays refused (owner decision 2026-12-09).
    for path in [
        format!("/forum/{board}/threads/{owner_thread}/posts/{owner_thread}"),
        format!("/gallery/{board}/works/{work}/feedback/{owner_feedback}"),
        format!("/gallery/{board}/works/{owner_work}"),
        format!("/albums/{owner_album}"),
    ] {
        let (status, body) = call(&app, http("DELETE", &path, &a_bearer, None, Value::Null)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "owner content {path}: {body}");
    }
    let (status, body) = call(&app, http("PUT", &format!("/forum/{board}/threads/{thread}/posts/{thread}"), &a_bearer, None,
        json!({"body": "admin a rewrote it", "title": "admin b title", "tags": [], "category": "General"}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, body) = call(&app, http("PUT", &format!("/gallery/{board}/works/{work}"), &a_bearer, None,
        json!({"title": "admin a work", "caption": "caption", "category": "General", "isWip": false}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(applied(&state), before, "a refused action writes nothing");

    // Allowed: admin A deletes admin B's post, feedback, work and album.
    for path in &peer_paths {
        let (status, body) = call(&app, http("DELETE", path, &a_bearer, None, Value::Null)).await;
        assert!(status.is_success(), "{path}: {status} {body}");
    }
    assert!(state.wdb.get_forum_post(&board, &thread, &thread).await.unwrap().unwrap().is_deleted);
    assert!(!feedback_live(owner_work.clone(), feedback.clone()).await);
    assert!(state.wdb.get_gallery_work(&board, &work).await.unwrap().unwrap().is_deleted);
    assert!(!album_live(b_album.clone()).await);
    // The owner's content is untouched.
    assert!(!state.wdb.get_forum_post(&board, &owner_thread, &owner_thread).await.unwrap().unwrap().is_deleted);
    assert!(!state.wdb.get_gallery_work(&board, &owner_work).await.unwrap().unwrap().is_deleted);
    assert!(album_live(owner_album.clone()).await);
}

const PEER_SITE_BROADCASTS: &[&str] = &[
    "message-deleted", "message-pinned", "role-updated", "user-role-updated", "voice-user-muted",
    "voice-user-unmuted", "breakout-rooms-closed", "voice-self-kicked", "voice-self-moved",
    "voice-user-deafened", "voice-user-undeafened", "breakout-user-moved",
];

/// With the switch off, missing, unreadable or holding a non-bool, every peer
/// site refuses admin A on admin B with the refusal it gave before the switch
/// existed, and writes and broadcasts nothing; admin A's strict powers over
/// a member are unchanged.
#[tokio::test(flavor = "current_thread")]
async fn peer_sites_unchanged_when_off_missing_or_corrupt() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let room = state.wdb.create_channel("peer off", ChannelKind::Text, owner, false).await.unwrap();
    let board = state.wdb.create_channel("peer off board", ChannelKind::Forum, owner, false).await.unwrap();
    let voice = unique_voice_channel(&state, "peer off voice", owner).await;
    let other = unique_voice_channel(&state, "peer off other", owner).await;
    for channel in [&room, &board, &voice, &other] {
        for id in [owner, admin_a, admin_b, member] {
            state.wdb.add_channel_member(channel, id, MemberRole::Member).await.unwrap();
        }
    }
    let b_message = state.wdb.send_message(&room, admin_b, "admin b wrote this", false, &[]).await.unwrap();
    let thread = state.wdb.create_forum_thread(&board, "admin b post", admin_b, Some("admin b title"), None, Some("General")).await.unwrap();
    let work = state.wdb.upload_gallery_work(&board, "admin b work", "caption", "/uploads/b-work.png", "image/png", "General", false, admin_b)
        .await.unwrap();
    let b_album = state.wdb.create_album("channel", &board, "admin b album", admin_b).await.unwrap();
    let (deck, sequence) = present_deck(&state, &app, owner, admin_b, admin_a).await;
    let a_bearer = token(&state, admin_a, "a-access", false);
    let session = start_presentation(&app, &token(&state, admin_b, "b-access", false), &deck, &sequence, Some(&room)).await;

    let mut a_c = Client::connect(&app, &token(&state, admin_a, "a-socket", false)).await;
    let mut b_c = Client::connect(&app, &token(&state, admin_b, "b-socket", false)).await;
    let mut observer = Client::connect(&app, &token(&state, member, "m-socket", false)).await;
    a_c.join_channel(&room).await;
    observer.join_channel(&room).await;
    for client in [&mut a_c, &mut b_c, &mut observer] {
        client.join_voice(&voice).await;
    }
    // Admin B mutes and deafens itself (admin-placed restrictions) and opens
    // breakout rooms.
    b_c.emit("voice-mute", json!({"channelId": voice, "targetUserId": admin_b})).await;
    assert_eq!(b_c.outcome("voice-user-muted", "voice-mute-error", "voice-user-muted").await["dbUserId"], admin_b);
    b_c.emit("voice-deafen", json!({"channelId": voice, "targetUserId": admin_b})).await;
    assert_eq!(b_c.outcome("voice-user-deafened", "voice-deafen-error", "voice-user-deafened").await["dbUserId"], admin_b);
    b_c.emit("create-breakout-rooms", json!({"parentChannelId": voice, "roomCount": 2, "autoAssign": false})).await;
    let breakout = b_c.event("breakout-rooms-created").await["rooms"][0]["id"].as_str().unwrap().to_string();
    // The self-mute took B off the room; B rejoins so a move has someone to move.
    b_c.join_voice(&voice).await;

    let forbidden = |body: &Value| body["error"].as_str().map(str::to_string).unwrap_or_else(|| body.to_string());
    for (round, switch) in [
        None,
        Some(r#"{"staff_peer_actions":{"adminsOnAdmins":false}}"#),
        Some("not-json"),
        Some(r#"{"staff_peer_actions":{"adminsOnAdmins":"yes"}}"#),
    ]
    .into_iter()
    .enumerate()
    {
        set_switch(tmp.path(), switch);
        assert!(!state.admin_peer_actions_granted().await, "{switch:?}");
        let current = presentation(&app, &a_bearer, &session).await;
        for client in [&mut a_c, &mut b_c, &mut observer] {
            client.settle().await;
            client.events.clear();
        }
        let before = applied(&state);

        for role in ["member", "mod"] {
            let refused = a_c.assign(admin_b, role, "assign-role-error").await;
            assert_eq!(refused["error"], "Only the server owner can change another administrator's role", "{switch:?} {role}");
        }
        a_c.emit("voice-mute", json!({"channelId": voice, "targetUserId": admin_b})).await;
        assert_eq!(a_c.outcome("voice-user-muted", "voice-mute-error", "voice-mute-error").await["error"],
            "You can only mute members of lower rank", "{switch:?}");
        a_c.emit("voice-channel-kick", json!({"channelId": voice, "targetUserId": format!("user-{admin_b}")})).await;
        assert_eq!(a_c.event("voice-channel-kick-error").await["error"], "You can only kick members of lower rank", "{switch:?}");
        a_c.emit("close-breakout-rooms", json!({"parentChannelId": voice})).await;
        let error = a_c.outcome("breakout-rooms-closed", "breakout-rooms-error", "breakout-rooms-error").await;
        assert!(error["error"].as_str().unwrap().contains("outranks"), "{switch:?}: {error}");
        a_c.emit("voice-unmute", json!({"channelId": voice, "targetUserId": admin_b})).await;
        assert_eq!(a_c.outcome("voice-user-unmuted", "voice-unmute-error", "voice-unmute-error").await["error"],
            "You can only unmute members of lower rank", "{switch:?}");
        a_c.emit("voice-deafen", json!({"channelId": voice, "targetUserId": admin_b})).await;
        assert_eq!(a_c.outcome("voice-user-deafened", "voice-deafen-error", "voice-deafen-error").await["error"],
            "You can only deafen members of lower rank", "{switch:?}");
        a_c.emit("voice-undeafen", json!({"channelId": voice, "targetUserId": admin_b})).await;
        assert_eq!(a_c.outcome("voice-user-undeafened", "voice-undeafen-error", "voice-undeafen-error").await["error"],
            "You can only undeafen members of lower rank", "{switch:?}");
        let relocation = "Voice relocation requires current channel access and permission to move this member of lower rank";
        a_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{admin_b}"), "toChannelId": other})).await;
        assert_eq!(a_c.outcome("breakout-user-moved", "move-user-to-voice-channel-error", "move-user-to-voice-channel-error").await["error"],
            relocation, "{switch:?}");
        a_c.emit("move-user-to-breakout", json!({"parentChannelId": voice, "targetUserId": format!("user-{admin_b}"),
            "toChannelId": breakout})).await;
        assert_eq!(a_c.outcome("breakout-user-moved", "breakout-rooms-error", "breakout-rooms-error").await["error"],
            relocation, "{switch:?}");
        a_c.emit("delete-message", json!({"channelId": room, "messageId": b_message})).await;
        assert_eq!(a_c.outcome("message-deleted", "delete-error", "delete-error").await["error"],
            "You can only delete messages of members of lower rank", "{switch:?}");
        a_c.emit("toggle-pin-message", json!({"channelId": room, "messageId": b_message})).await;
        assert_eq!(a_c.outcome("message-pinned", "pin-error", "pin-error").await["error"],
            "You can only pin messages of members of lower rank", "{switch:?}");
        let (status, body) = call(&app, http("DELETE", &format!("/forum/{board}/threads/{thread}/posts/{thread}"), &a_bearer, None, Value::Null)).await;
        assert_eq!((status, forbidden(&body).as_str()),
            (StatusCode::FORBIDDEN, "Only the author, or staff who outrank the author, can delete this post"), "{switch:?}");
        for path in [format!("/gallery/{board}/works/{work}"), format!("/albums/{b_album}")] {
            let (status, body) = call(&app, http("DELETE", &path, &a_bearer, None, Value::Null)).await;
            assert_eq!((status, forbidden(&body).as_str()),
                (StatusCode::FORBIDDEN, "Only the author or a moderator of higher rank can change this content"), "{switch:?} {path}");
        }
        let (status, body) = present_action(&app, &a_bearer, &session, &current, json!({"action": "end"})).await;
        assert_eq!((status, forbidden(&body).as_str()), (StatusCode::FORBIDDEN, "Only the current presenter can control slides"), "{switch:?}");

        assert_eq!(applied(&state), before, "{switch:?}: a refused action writes nothing");
        assert!(state.is_admin(admin_b as i64).await);
        assert!(state.wdb.is_user_muted(&voice, admin_b).await.unwrap());
        assert!(state.wdb.is_user_deafened(&voice, admin_b).await.unwrap(), "{switch:?}");
        assert!(!state.wdb.get_message_typed(&b_message).await.unwrap().unwrap().is_deleted);
        assert!(!state.wdb.get_forum_post(&board, &thread, &thread).await.unwrap().unwrap().is_deleted);
        assert!(!state.wdb.get_gallery_work(&board, &work).await.unwrap().unwrap().is_deleted);
        assert!(state.wdb.list_albums("channel", &board).await.unwrap().iter().any(|album| album.album_id == b_album));
        assert!(!presentation_ended(&state, &session));
        // Auto-assigning a fresh parent where admin B sits leaves B behind.
        let parent = unique_voice_channel(&state, &format!("peer off auto {round}"), owner).await;
        for id in [owner, admin_a, admin_b, member] {
            state.wdb.add_channel_member(&parent, id, MemberRole::Member).await.unwrap();
        }
        b_c.join_voice(&parent).await;
        a_c.emit("create-breakout-rooms", json!({"parentChannelId": parent, "roomCount": 2, "autoAssign": true})).await;
        let created = a_c.event("breakout-rooms-created").await;
        assert_eq!(created["parentChannelId"], parent.as_str(), "{switch:?}");
        // Only a refusal answers the creator here; a granted move sends it
        // nothing, so this wait times out.
        assert_eq!(a_c.event("breakout-rooms-error").await["error"], relocation, "{switch:?}");
        for client in [&mut b_c, &mut observer] {
            client.settle().await;
            assert!(
                !client.events.iter().any(|event| PEER_SITE_BROADCASTS.iter().any(|name| event[0] == *name)),
                "{switch:?}: a refused action is broadcast: {:?}",
                client.events
            );
        }
        b_c.join_voice(&voice).await;

        // Admin A's strict powers over a member are unchanged.
        let fresh = state.wdb.create_user(&format!("member-{round}"), None, "registered-test-hash").await.unwrap();
        for channel in [&room, &voice] {
            state.wdb.add_channel_member(channel, fresh, MemberRole::Member).await.unwrap();
        }
        let fresh_message = state.wdb.send_message(&room, fresh, "a member wrote this", false, &[]).await.unwrap();
        a_c.emit("delete-message", json!({"channelId": room, "messageId": fresh_message})).await;
        a_c.outcome("message-deleted", "delete-error", "message-deleted").await;
        assert!(state.wdb.get_message_typed(&fresh_message).await.unwrap().unwrap().is_deleted);
        let mut fresh_c = Client::connect(&app, &token(&state, fresh, "f-socket", false)).await;
        fresh_c.join_voice(&voice).await;
        a_c.emit("voice-channel-kick", json!({"channelId": voice, "targetUserId": format!("user-{fresh}")})).await;
        assert_eq!(fresh_c.event("voice-self-kicked").await["channelId"], voice.as_str(), "{switch:?}");
        a_c.settle().await;
        assert!(!a_c.saw("voice-channel-kick-error"), "{switch:?}: {:?}", a_c.events);
    }
}

/// A non-owner, or a caller with no token, is refused before the body is
/// parsed: whatever the body's shape or content type, the answer is the
/// same refusal and the file is not touched. The owner's bad bodies are
/// still rejected as before.
#[tokio::test]
async fn non_owner_is_refused_before_body_is_parsed() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, admin_a, _admin_b, member) = seed(&state).await;
    let bearer = token(&state, admin_a, "a-access", false);
    let stepup = token(&state, admin_a, "a-stepup", true);
    let before = policy_bytes(tmp.path());
    let raw = |auth: Option<&str>, content_type: Option<&str>, body: &str| {
        let mut req = Request::builder().method("POST").uri(PATH);
        if let Some(auth) = auth {
            req = req.header("authorization", format!("Bearer {auth}"));
        }
        if let Some(content_type) = content_type {
            req = req.header("content-type", content_type);
        }
        req.body(Body::from(body.to_string())).unwrap()
    };
    for body in [json!("garbage"), json!([1, 2]), json!(null), json!(42)] {
        let (status, reply) =
            request(&app, "POST", PATH, &bearer, Some(&stepup), Some(body.clone())).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body} -> {reply}");
        assert_eq!(policy_bytes(tmp.path()), before, "{body} wrote the file");
    }
    for (content_type, body) in [
        (Some("application/json"), "{not json"),
        (Some("application/json"), ""),
        (None, r#"{"adminsOnAdmins": true}"#),
        (Some("text/plain"), r#"{"adminsOnAdmins": true}"#),
    ] {
        let (status, reply) = call(&app, raw(Some(&bearer), content_type, body)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{content_type:?} {body} -> {reply}");
        let (status, reply) = call(&app, raw(None, content_type, body)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "no token {content_type:?} {body} -> {reply}");
        assert_eq!(policy_bytes(tmp.path()), before, "{body} wrote the file");
    }
    let (status, reply) = call(&app, raw(None, Some("application/json"), "\"garbage\"")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "no token garbage -> {reply}");
    // A member is refused as a non-admin, also before the body is parsed.
    let member_bearer = token(&state, member, "m-access", false);
    let member_stepup = token(&state, member, "m-stepup", true);
    for body in [json!("garbage"), json!([1, 2]), json!(42)] {
        let (status, reply) =
            request(&app, "POST", PATH, &member_bearer, Some(&member_stepup), Some(body.clone())).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "member {body} -> {reply}");
        assert_eq!(policy_bytes(tmp.path()), before, "member {body} wrote the file");
    }
    assert!(!state.admin_peer_actions_granted().await);

    // The owner gets the request parser's own rejections, as before.
    let owner_bearer = token(&state, owner, "o-access", false);
    for (content_type, body, expected) in [
        (Some("application/json"), "\"garbage\"", StatusCode::UNPROCESSABLE_ENTITY),
        (Some("application/json"), "{not json", StatusCode::BAD_REQUEST),
        (None, r#"{"adminsOnAdmins": false}"#, StatusCode::UNSUPPORTED_MEDIA_TYPE),
        (Some("text/plain"), r#"{"adminsOnAdmins": false}"#, StatusCode::UNSUPPORTED_MEDIA_TYPE),
    ] {
        let (status, reply) = call(&app, raw(Some(&owner_bearer), content_type, body)).await;
        assert_eq!(status, expected, "owner {content_type:?} {body} -> {reply}");
        assert_eq!(policy_bytes(tmp.path()), before, "owner {body} wrote the file");
    }
    // Another key keeps the parser's rejections for an admin too.
    let other = Request::builder()
        .method("POST")
        .uri("/admin/policies/auth_policy")
        .header("authorization", format!("Bearer {bearer}"))
        .body(Body::from(r#"{"mode": "open"}"#))
        .unwrap();
    let (status, reply) = call(&app, other).await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "other key -> {reply}");
    assert!(!state.admin_peer_actions_granted().await);
}

/// Wiki pages are a strict site: with the switch on, an admin still cannot
/// delete another admin's page, while higher rank still reaches lower.
#[tokio::test]
async fn wiki_page_deletion_stays_strict_between_admins_with_switch_on() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let wiki = state.wdb.create_channel("peer wiki", ChannelKind::Wiki, owner, false).await.unwrap();
    for id in [owner, admin_a, admin_b, member] {
        state.wdb.add_channel_member(&wiki, id, MemberRole::Member).await.unwrap();
    }
    let b_page = state.wdb.create_wiki_page(&wiki, "admin b page", "body", admin_b, "", "", 0).await.unwrap();
    let member_page = state.wdb.create_wiki_page(&wiki, "member page", "body", member, "", "", 0).await.unwrap();
    set_switch(tmp.path(), Some(SWITCH_ON));
    assert!(state.admin_peer_actions_granted().await);
    let delete = |page: String, bearer: String| {
        let state = state.clone();
        let app = app.clone();
        let wiki = wiki.clone();
        async move {
            let stamp = state.wdb.get_wiki_page(&wiki, &page).await.unwrap().unwrap().updated_at_micros;
            call(&app, http("DELETE", &format!("/wiki/{wiki}/pages/{page}?expectedUpdatedAtMicros={stamp}"), &bearer, None, Value::Null)).await
        }
    };
    let deleted = |page: String| {
        let state = state.clone();
        let wiki = wiki.clone();
        async move { state.wdb.get_wiki_page(&wiki, &page).await.unwrap().unwrap().is_deleted }
    };

    let before = applied(&state);
    let (status, body) = delete(b_page.clone(), token(&state, admin_a, "a-access", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "admin A deleted admin B's page with the switch on: {body}");
    assert!(body.to_string().contains("Only the author or a moderator of higher rank"), "{body}");
    assert_eq!(applied(&state), before, "a refused wiki delete wrote something");
    assert!(!deleted(b_page.clone()).await);

    let (status, body) = delete(member_page.clone(), token(&state, admin_a, "a-access-2", false)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(deleted(member_page).await);
    let (status, body) = delete(b_page.clone(), token(&state, owner, "o-access", false)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(deleted(b_page).await);
}

/// With the switch on an admin times out and channel-bans another admin from a
/// report and ends either, but not what the owner placed or what has no
/// recorded placer. Server bans stay the owner's.
#[tokio::test]
async fn switch_on_admin_times_out_and_channel_bans_peer_admin_but_not_owner_placed() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let room = state.wdb.create_channel("peer room", ChannelKind::Text, owner, false).await.unwrap();
    for id in [owner, admin_a, admin_b, member] {
        state.wdb.add_channel_member(&room, id, MemberRole::Member).await.unwrap();
    }
    let moderator = state.wdb.create_user("mod", None, "registered-test-hash").await.unwrap();
    state.wdb.add_channel_member(&room, moderator, MemberRole::Member).await.unwrap();
    state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": moderator, "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": owner})).await.unwrap();
    let message = state.wdb.send_message(&room, admin_b, "admin b wrote this", false, &[]).await.unwrap();
    let (a, o, m) = (token(&state, admin_a, "a", false), token(&state, owner, "o", false), token(&state, moderator, "m", false));
    let (status, body) = call(&app, http("POST", "/server-center/reports", &token(&state, member, "u", false), None,
        json!({"channelId": room, "messageId": message, "reason": "spam"}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let path = format!("/server-center/reports/{}/action", body["report"]["id"].as_str().unwrap());
    let act = |bearer: &str, body: Value| {
        let (app, request) = (app.clone(), http("POST", &path, bearer, None, body));
        async move { call(&app, request).await }
    };
    let (timeout, lift) = (|minutes: u32| json!({"kind": "channel_timeout", "minutes": minutes, "reason": "cool off"}), json!({"kind": "lift_channel_timeout", "reason": "over"}));
    let (ban, unban) = (json!({"kind": "channel_ban", "reason": "x"}), json!({"kind": "lift_channel_ban", "reason": "x"}));
    let list = state.get_blacklist().await.unwrap();
    let b = admin_b as i64;
    const OWNERS: &str = "Only the owner can lift or replace a restriction the owner placed on an administrator";
    const NOBODY: &str = "This restriction has no recorded placer; only the owner can lift or replace it";
    const STRICT: &str = "Only the owner can restrict another administrator";

    // Off, and unreadable: as before.
    for switch in [None, Some("not json")] {
        set_switch(tmp.path(), switch);
        let (status, body) = act(&a, timeout(10)).await;
        assert_eq!((status, body["error"].as_str()), (StatusCode::FORBIDDEN, Some(STRICT)));
        assert!(list.is_channel_timed_out(&room, b).await.is_none());
    }
    set_switch(tmp.path(), Some(SWITCH_ON));
    let (status, body) = act(&a, timeout(10)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((&body["action"]["actorUserId"], &body["action"]["outcome"]), (&json!(admin_a), &json!("applied")));
    assert!(list.is_channel_timed_out(&room, b).await.is_some());
    let (status, body) = act(&a, lift.clone()).await;
    assert_eq!((status, &body["liftedCount"]), (StatusCode::OK, &json!(1)), "{body}");
    assert!(list.is_channel_timed_out(&room, b).await.is_none());
    assert_eq!(act(&a, ban.clone()).await.0, StatusCode::OK);
    assert!(list.is_channel_banned(&room, b).await.is_some());
    assert_eq!(act(&a, unban.clone()).await.0, StatusCode::OK);

    // The owner's timeout and ban stay as they are.
    assert_eq!(act(&o, timeout(60)).await.0, StatusCode::OK);
    let placed = list.is_channel_timed_out(&room, b).await.unwrap().expires_at;
    for body in [lift.clone(), timeout(1)] {
        let (status, reply) = act(&a, body).await;
        assert_eq!((status, reply["error"].as_str()), (StatusCode::FORBIDDEN, Some(OWNERS)));
        assert_eq!(list.is_channel_timed_out(&room, b).await.unwrap().expires_at, placed);
    }
    assert_eq!(act(&o, ban.clone()).await.0, StatusCode::OK);
    for body in [unban.clone(), ban.clone()] {
        let (status, reply) = act(&a, body).await;
        assert_eq!((status, reply["error"].as_str()), (StatusCode::FORBIDDEN, Some(OWNERS)));
    }
    assert!(list.is_channel_banned(&room, b).await.is_some());
    assert_eq!(act(&o, unban.clone()).await.0, StatusCode::OK);
    assert_eq!(act(&o, lift.clone()).await.0, StatusCode::OK);

    // One the admin placed next to one the owner placed: all or nothing.
    let other = state.wdb.create_channel("other room", ChannelKind::Text, owner, false).await.unwrap();
    assert_eq!(act(&a, timeout(10)).await.0, StatusCode::OK);
    list.restrict_channel(&other, b, "by hand", Some(chrono::Utc::now().timestamp() as u64 + 600)).await.unwrap();
    let (status, reply) = act(&a, lift.clone()).await;
    assert_eq!((status, reply["error"].as_str()), (StatusCode::FORBIDDEN, Some(NOBODY)));
    assert!(list.is_channel_timed_out(&room, b).await.is_some() && list.is_channel_timed_out(&other, b).await.is_some());
    assert_eq!(act(&o, lift.clone()).await.1["liftedCount"], 2);
    list.restrict_channel(&room, b, "by hand", None).await.unwrap();
    let (status, reply) = act(&a, unban.clone()).await;
    assert_eq!((status, reply["error"].as_str()), (StatusCode::FORBIDDEN, Some(NOBODY)));
    assert_eq!(act(&o, unban).await.0, StatusCode::OK);

    // An owner's timeout that lands during an admin's lift survives it.
    for _ in 0..20 {
        assert_eq!(act(&o, timeout(60)).await.0, StatusCode::OK);
        let (_, placed) = tokio::join!(act(&a, lift.clone()), act(&o, timeout(120)));
        assert_eq!(placed.0, StatusCode::OK);
        assert!(list.is_channel_timed_out(&room, b).await.is_some(), "an admin ended the owner's timeout");
    }
    let (status, reply) = act(&a, json!({"kind": "server_ban", "reason": "x"})).await;
    assert_eq!((status, reply["error"].as_str()), (StatusCode::FORBIDDEN, Some(STRICT)));
    assert!(list.is_user_banned(b).await.is_none());
    assert_eq!(act(&m, timeout(10)).await.0, StatusCode::FORBIDDEN);
}

/// A mute one admin gives another in a voice room also stops their writing there.
#[tokio::test]
async fn switch_on_peer_admin_voice_mute_also_stops_writes_in_that_channel() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let room = state.wdb.create_channel("voice", ChannelKind::Voice, owner, false).await.unwrap();
    for id in [owner, admin_a, admin_b, member] {
        state.wdb.add_channel_member(&room, id, MemberRole::Member).await.unwrap();
    }
    set_switch(tmp.path(), Some(SWITCH_ON));
    let (a, b) = (token(&state, admin_a, "a", false), token(&state, admin_b, "b", false));
    let mut socket = Client::connect(&app, &a).await;
    socket.emit("voice-mute", json!({"channelId": room, "targetUserId": admin_b})).await;
    socket.settle().await;
    assert!(state.wdb.is_user_muted(&room, admin_b).await.unwrap(), "{:?}", socket.events);
    let page = |bearer: &str| http("POST", &format!("/wiki/{room}/pages"), bearer, None, json!({"title": "x", "body": "y"}));
    let (status, body) = call(&app, page(&b)).await;
    assert_eq!((status, &body["code"]), (StatusCode::FORBIDDEN, &json!("muted")), "{body}");
    assert_eq!(call(&app, page(&a)).await.0, StatusCode::OK);
    assert_eq!(call(&app, http("GET", &format!("/wiki/{room}/pages"), &b, None, Value::Null)).await.0, StatusCode::OK);
}
