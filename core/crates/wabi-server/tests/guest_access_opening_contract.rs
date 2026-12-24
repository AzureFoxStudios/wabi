//! The owner's answer G1: only the owner lets guests in, unless the owner turns
//! on "Admins can turn guest access on" (`guest_access_opening`). Any admin
//! still closes guest access. A setting that is missing, malformed or cannot
//! be read means the owner alone. All accounts are made up.
use std::{net::SocketAddr, path::Path, sync::Arc};

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

const JOINING: &str = "/admin/policies/auth_policy";
const SWITCH: &str = "/admin/policies/guest_access_opening";
const REFUSAL: &str = "Only the server owner can turn guest access on";

fn config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "guest-opening-test-only".into(),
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
    }
}

struct Server {
    dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: String,
    /// An admin by role, and one named in the server's configuration.
    admins: [String; 2],
    others: Vec<(&'static str, String)>,
}

impl Server {
    /// `saved`: what `admin_policies.json` holds, or no file.
    async fn start(saved: Option<&str>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut state = AppState::new(config(dir.path())).await.unwrap();
        let mut ids = Vec::new();
        for name in ["owner", "admin", "configured", "moderator", "member"] {
            ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
        }
        state.config.admin_user_ids = vec![ids[2] as i64];
        state.wdb.claim_owner(ids[0]).await.unwrap();
        *state.owner_user_id.write().await = Some(ids[0] as i64);
        for (id, role) in [(ids[1], "Admin"), (ids[3], "Moderator")] {
            let row = json!({"userId": id, "workspaceId": "default-workspace", "role": role, "assignedBy": ids[0]});
            state.wdb.ingest_event("rbac", "assign_role", &row).await.unwrap();
        }
        let guest = state.wdb.create_user("visitor", None, "").await.unwrap();
        if let Some(saved) = saved {
            std::fs::write(dir.path().join("admin_policies.json"), saved).unwrap();
        }
        let state = Arc::new(state);
        let app = create_api_router(state.clone()).with_state(state.clone());
        Server {
            owner: token(&state, ids[0], false),
            admins: [token(&state, ids[1], false), token(&state, ids[2], false)],
            others: vec![("moderator", token(&state, ids[3], false)), ("member", token(&state, ids[4], false)), ("guest", token(&state, guest, true))],
            dir,
            state,
            app,
        }
    }

    fn file(&self) -> Option<Vec<u8>> {
        std::fs::read(self.dir.path().join("admin_policies.json")).ok()
    }

    async fn post(&self, who: &str, path: &str, body: Value) -> (StatusCode, Value) {
        request(&self.app, Method::POST, path, who, body).await
    }

    /// The save must be refused with these words and change nothing.
    async fn refused(&self, who: &str, body: Value) {
        let before = self.file();
        let (status, answer) = self.post(who, JOINING, body.clone()).await;
        assert_eq!((status, answer["error"].as_str()), (StatusCode::FORBIDDEN, Some(REFUSAL)), "{body}: {answer}");
        assert_eq!(self.file(), before, "a refused save wrote the settings file");
    }

    async fn saved(&self, who: &str, body: Value) {
        let (status, answer) = self.post(who, JOINING, body.clone()).await;
        assert_eq!(status, StatusCode::OK, "{body}: {answer}");
    }

    async fn guest_gets_in(&self) -> bool {
        let (status, _) = self.post("", "/auth/guest", json!({"username": format!("g{}", uuid::Uuid::new_v4().simple())[..12].to_owned()})).await;
        status == StatusCode::OK
    }
}

fn token(state: &AppState, uid: u64, is_guest: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    let claims = JwtClaims {
        sub: uid.to_string(),
        username: format!("account-{uid}"),
        is_guest,
        exp: now + 3600,
        iat: now,
        jti: uuid::Uuid::new_v4().to_string(),
        stepup: false,
        token_type: "access".into(),
    };
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes())).unwrap()
}

async fn request(app: &Router, method: Method, path: &str, bearer: &str, body: Value) -> (StatusCode, Value) {
    let mut req = Request::builder().method(method).uri(path).header("content-type", "application/json");
    if !bearer.is_empty() {
        req = req.header("authorization", format!("Bearer {bearer}"));
    }
    let mut req = req.body(Body::from(body.to_string())).unwrap();
    // An address of its own for each call: no limit per address gets in the way.
    static NEXT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(1);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed).to_be_bytes();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::from(([10, 8, n[0], n[1]], 41000))));
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
}

fn joining(mode: &str, register: bool, guests: bool) -> Value {
    json!({"mode": mode, "allowGuest": guests, "allowRegister": register, "emailVerifyRequired": false})
}

#[tokio::test]
async fn an_admin_cannot_turn_guest_access_on_while_owner_only() {
    let s = Server::start(None).await;
    for admin in &s.admins {
        s.refused(admin, joining("open", true, true)).await;
        // Closed to accounts and open to guests is guest access too.
        s.refused(admin, joining("open", false, true)).await;
        assert!(!s.guest_gets_in().await);
    }
    s.saved(&s.owner, joining("open", true, true)).await;
    assert!(s.guest_gets_in().await);
}

#[tokio::test]
async fn admins_still_close_and_resave_without_opening() {
    let s = Server::start(None).await;
    let admin = &s.admins[0];
    s.saved(&s.owner, joining("open", true, true)).await;
    s.saved(admin, joining("open", true, true)).await;
    s.saved(admin, joining("open", false, true)).await;
    assert!(s.guest_gets_in().await, "no new accounts, guests as they were");
    s.saved(admin, joining("invite", true, false)).await;
    assert!(!s.guest_gets_in().await);
    s.refused(admin, joining("open", true, true)).await;
    s.saved(admin, joining("open", true, false)).await;
    s.refused(admin, joining("open", true, true)).await;
    assert!(!s.guest_gets_in().await);

    // "Invite only" with a stored yes for guests takes none, so leaving it with
    // that yes turns guests on.
    let s = Server::start(Some(&json!({"auth_policy": joining("invite", true, true)}).to_string())).await;
    s.refused(&s.admins[0], joining("open", true, true)).await;
    s.saved(&s.admins[0], joining("open", true, false)).await;

    // The notice for the guests inside still works for an admin, and taking it
    // back is turning guests on.
    let s = Server::start(Some(&json!({"auth_policy": joining("open", true, true)}).to_string())).await;
    let (status, body) = s.post(&s.admins[0], &format!("{JOINING}?guestDeparture=notice&graceMinutes=10"), joining("open", true, false)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    s.refused(&s.admins[0], joining("open", true, true)).await;
    s.saved(&s.owner, joining("open", true, true)).await;
    assert!(s.guest_gets_in().await);
}

#[tokio::test]
async fn a_missing_or_malformed_switch_keeps_opening_owner_only() {
    for saved in [
        None,
        Some(r#"{"guest_access_opening":true}"#),
        Some(r#"{"guest_access_opening":{"adminsMayOpen":"yes"}}"#),
        Some(r#"{"guest_access_opening":{"adminsMayOpen":1}}"#),
        Some(r#"{"guest_access_opening":{}}"#),
        // A stored join setting that does not read as a yes counts as closed.
        Some(r#"{"auth_policy":{"mode":"open","allowGuest":"yes"}}"#),
        Some(r#"{"auth_policy":{"mode":"verified","allowGuest":true}}"#),
        Some(r#"{"auth_policy":{"mode":"open","allowGuest":true,"emailVerifyRequired":true}}"#),
        Some(r#"{"auth_policy":[]}"#),
    ] {
        let s = Server::start(saved).await;
        s.refused(&s.admins[0], joining("open", true, true)).await;
        assert!(!s.state.admins_may_open_guest_access().await, "{saved:?}");
        s.saved(&s.owner, joining("open", true, true)).await;
        assert!(s.guest_gets_in().await, "{saved:?}");
    }
    for damaged in ["not json", "[]", "{\"auth_policy\":"] {
        let s = Server::start(Some(damaged)).await;
        assert!(!s.state.admins_may_open_guest_access().await);
        for who in [&s.owner, &s.admins[0]] {
            for path in [JOINING, SWITCH] {
                if path == SWITCH && who != &s.owner { continue; }
                let body = if path == SWITCH { json!({"adminsMayOpen": true}) } else { joining("open", true, true) };
                let (status, answer) = s.post(who, path, body).await;
                assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{damaged}: {answer}");
            }
        }
        assert_eq!(s.file().unwrap(), damaged.as_bytes());
    }
}

#[tokio::test]
async fn only_the_owner_changes_the_switch() {
    let s = Server::start(None).await;
    for admin in &s.admins {
        for body in [json!({"adminsMayOpen": true}), json!({"adminsMayOpen": false}), json!("nonsense")] {
            let (status, answer) = s.post(admin, SWITCH, body).await;
            assert_eq!((status, answer["error"].as_str()), (StatusCode::FORBIDDEN, Some("Only the server owner can change this setting")), "{answer}");
        }
    }
    for (who, token) in &s.others {
        let (status, answer) = s.post(token, SWITCH, json!({"adminsMayOpen": true})).await;
        assert_eq!((status, answer["error"].as_str()), (StatusCode::FORBIDDEN, Some("Admin access required")), "{who}: {answer}");
        assert_eq!(request(&s.app, Method::GET, SWITCH, token, Value::Null).await.0, StatusCode::FORBIDDEN, "{who}");
    }
    assert_eq!(s.file(), None, "a refused save wrote the settings file");
    for wrong in [json!({"adminsMayOpen": true, "extra": 1}), json!({"adminsMayOpen": "true"}), json!({})] {
        let (status, answer) = s.post(&s.owner, SWITCH, wrong.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{wrong}: {answer}");
    }

    let (status, answer) = s.post(&s.owner, SWITCH, json!({"adminsMayOpen": true})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let (status, answer) = request(&s.app, Method::GET, SWITCH, &s.admins[0], Value::Null).await;
    assert_eq!((status, &answer["config"]["adminsMayOpen"]), (StatusCode::OK, &json!(true)));
    s.saved(&s.admins[0], joining("open", true, true)).await;
    assert!(s.guest_gets_in().await);
    s.saved(&s.admins[0], joining("open", true, false)).await;
    let (status, _) = s.post(&s.owner, SWITCH, json!({"adminsMayOpen": false})).await;
    assert_eq!(status, StatusCode::OK);
    s.refused(&s.admins[0], joining("open", true, true)).await;
}

/// The first sign-in screen sends this body with the token the new owner got.
#[tokio::test]
async fn the_first_owner_can_turn_guests_on() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(dir.path())).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (status, account) = request(&app, Method::POST, "/auth/register", "", json!({"username": "first_owner", "password": "Local-fixture-only-3200!"})).await;
    assert_eq!(status, StatusCode::OK, "{account}");
    let (status, body) = request(&app, Method::POST, JOINING, account["accessToken"].as_str().unwrap(), joining("open", true, true)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = request(&app, Method::POST, "/auth/guest", "", json!({"username": "visitor"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}
