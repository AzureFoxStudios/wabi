//! Owner's answer to question 2: when guest access closes (guest switch off,
//! invite only, closed, raid mode, an unreadable setting), every guest account
//! is signed out. Its tokens are revoked durably, its sockets are cut and its
//! refresh is refused, whether or not it had a socket open. Registered members
//! are not touched.
use std::{net::SocketAddr, path::Path, sync::Arc, time::Duration};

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

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

fn config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "guest-shutoff-test-only".into(),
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

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(AppState::new(config(path)).await.unwrap())
}

/// Store owners can finish before their disk workers release the advisory
/// lock; retry only that bounded drain (never unlink the lock file).
async fn reopen_server(path: &Path) -> Arc<AppState> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        match AppState::new(config(path)).await {
            Ok(state) => return Arc::new(state),
            Err(error)
                if error
                    .downcast_ref::<wabidb::error::WabiError>()
                    .is_some_and(|error| matches!(error, wabidb::error::WabiError::AlreadyRunning))
                    && tokio::time::Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(error) => panic!("reopen failed: {error:?}"),
        }
    }
}

/// A registered member and the owner.
async fn accounts(state: &AppState) -> (u64, u64) {
    let member = state.wdb.create_user("member", None, "registered-test-hash").await.unwrap();
    let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    (member, owner)
}

fn token(state: &AppState, uid: u64, kind: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    let claims = JwtClaims {
        sub: uid.to_string(),
        username: format!("account-{uid}"),
        is_guest: false,
        exp: now + if kind == "refresh" { 30 * 86_400 } else { 3600 },
        iat: now,
        jti: uuid::Uuid::new_v4().to_string(),
        stepup: false,
        token_type: kind.into(),
    };
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn write_auth_policy(dir: &Path, policy: Value) {
    std::fs::write(
        dir.join("admin_policies.json"),
        serde_json::to_vec_pretty(&json!({ "auth_policy": policy })).unwrap(),
    )
    .unwrap();
}

fn open_policy() -> Value {
    json!({"mode": "open", "allowGuest": true, "allowRegister": true, "emailVerifyRequired": false})
}

fn app(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

async fn request(app: &Router, method: Method, path: &str, bearer: &str, body: Value) -> (StatusCode, Value) {
    let mut req = Request::builder().method(method).uri(path).header("content-type", "application/json");
    if !bearer.is_empty() {
        req = req.header("authorization", format!("Bearer {bearer}"));
    }
    let mut req = req.body(Body::from(body.to_string())).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo("127.0.0.1:41000".parse::<SocketAddr>().unwrap()));
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
}

/// A guest made through the real guest route: (user id, access, refresh).
async fn new_guest(app: &Router, name: &str) -> (u64, String, String) {
    let (status, body) = request(app, Method::POST, "/auth/guest", "", json!({"username": name})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    (
        body["user"]["id"].as_u64().unwrap(),
        body["accessToken"].as_str().unwrap().into(),
        body["refreshToken"].as_str().unwrap().into(),
    )
}

async fn refresh(app: &Router, refresh_token: &str) -> (StatusCode, Value) {
    request(app, Method::POST, "/auth/refresh", "", json!({"refreshToken": refresh_token})).await
}

fn claims_of(state: &AppState, token: &str) -> JwtClaims {
    let mut validation = jsonwebtoken::Validation::default();
    validation.validate_exp = false;
    jsonwebtoken::decode::<JwtClaims>(
        token,
        &jsonwebtoken::DecodingKey::from_secret(state.config.jwt_secret.as_bytes()),
        &validation,
    )
    .unwrap()
    .claims
}

async fn token_revoked(state: &AppState, token: &str) -> bool {
    let claims = claims_of(state, token);
    state.is_token_revoked(&claims.jti, claims.sub.parse().unwrap(), claims.iat).await
}

fn now_micros() -> i64 {
    chrono::Utc::now().timestamp_micros()
}

struct SocketClient {
    app: Router,
    sid: String,
    socket_id: String,
    events: Vec<Value>,
}

impl SocketClient {
    async fn transport(app: &Router, method: Method, path: &str, body: String) -> String {
        let response = tokio::time::timeout(
            Duration::from_secs(3),
            app.clone().oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("content-type", "text/plain;charset=UTF-8")
                    .body(Body::from(body))
                    .unwrap(),
            ),
        )
        .await
        .expect("socket transport timed out")
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        String::from_utf8(to_bytes(response.into_body(), 1024 * 1024).await.unwrap().to_vec()).unwrap()
    }

    fn path(&self) -> String {
        format!("/socket.io/?EIO=4&transport=polling&sid={}", self.sid)
    }

    async fn connect(app: &Router, token: &str) -> Self {
        let open = Self::transport(app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
        let open: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self {
            app: app.clone(),
            sid: open["sid"].as_str().unwrap().into(),
            socket_id: String::new(),
            events: vec![],
        };
        Self::transport(app, Method::POST, &client.path(), format!("40{}", json!({"token": token}))).await;
        let answer = socket_connect::within_connect_deadline(async {
            for _ in 0..20 {
                let batch = Self::transport(&client.app, Method::GET, &client.path(), String::new()).await;
                let read = socket_connect::read_connect_batch(&batch, &mut client.events);
                for _ in 0..read.pings {
                    Self::transport(&client.app, Method::POST, &client.path(), "3".into()).await;
                }
                if let Some(answer) = read.answer {
                    return answer;
                }
            }
            panic!("no namespace answer to the connect packet");
        })
        .await;
        assert!(answer.starts_with("40"), "{answer}");
        client.socket_id = socket_connect::accepted_socket_id(&answer).unwrap();
        client.emit("join", json!("client-supplied identity is ignored")).await;
        client.event("init").await;
        client
    }

    async fn emit(&self, name: &str, payload: Value) {
        Self::transport(&self.app, Method::POST, &self.path(), format!("42{}", json!([name, payload]))).await;
    }

    async fn event(&mut self, name: &str) -> Value {
        for _ in 0..20 {
            if let Some(index) = self.events.iter().position(|event| event[0] == name) {
                return self.events.remove(index)[1].clone();
            }
            let result = Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
            for packet in result.split('\u{1e}') {
                if let Some(event) = packet.strip_prefix("42") {
                    self.events.push(serde_json::from_str(event).unwrap());
                } else if packet == "2" {
                    Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await;
                }
            }
        }
        panic!("no {name} event");
    }

    async fn barrier(&mut self) {
        self.emit("get-role-definitions", json!(null)).await;
        self.event("role-definitions-updated").await;
    }
}

fn socket_live(state: &AppState, client: &SocketClient) -> bool {
    state
        .socket_io()
        .unwrap()
        .sockets()
        .iter()
        .any(|socket| socket.id.to_string() == client.socket_id)
}

#[tokio::test(flavor = "current_thread")]
async fn closing_guest_access_signs_out_guests_with_or_without_a_socket() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner) = accounts(&state).await;
    let app = app(&state);
    write_auth_policy(dir.path(), open_policy());
    let owner_token = token(&state, owner, "access");

    let (_a, a_access, a_refresh) = new_guest(&app, "guest-a").await;
    let (_b, b_access, _b_refresh) = new_guest(&app, "guest-b").await;
    let mut b_socket = SocketClient::connect(&app, &b_access).await;
    let member_access = token(&state, member, "access");
    let mut member_socket = SocketClient::connect(&app, &member_access).await;
    // Both guests are signed in before the change.
    assert_eq!(request(&app, Method::GET, "/user/me", &a_access, json!(null)).await.0, StatusCode::OK);

    let (status, body) = request(
        &app,
        Method::POST,
        "/admin/policies/auth_policy",
        &owner_token,
        json!({"mode": "open", "allowGuest": false, "allowRegister": true, "emailVerifyRequired": false}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // The guest with a socket is told and cut, without any sweep running.
    b_socket.event("auth-revoked").await;
    assert!(!socket_live(&state, &b_socket), "guest socket survived the close");
    // The guest without a socket is signed out too.
    let (status, body) = request(&app, Method::GET, "/user/me", &a_access, json!(null)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    let (status, body) = refresh(&app, &a_refresh).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    assert!(token_revoked(&state, &a_access).await);
    assert!(token_revoked(&state, &b_access).await);

    // The member is untouched.
    member_socket.barrier().await;
    assert!(socket_live(&state, &member_socket));
    assert!(!token_revoked(&state, &member_access).await);
    let (status, body) = refresh(&app, &token(&state, member, "refresh")).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Opening again does not bring the old guest session back: it was
    // revoked, not only refused while closed.
    write_auth_policy(dir.path(), open_policy());
    let (status, body) = refresh(&app, &a_refresh).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    assert_eq!(request(&app, Method::GET, "/user/me", &a_access, json!(null)).await.0, StatusCode::UNAUTHORIZED);
}

/// Every way guest access closes signs guests out; members keep refreshing.
#[tokio::test(flavor = "current_thread")]
async fn every_closed_variant_closes() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner) = accounts(&state).await;
    let app = app(&state);
    let owner_token = token(&state, owner, "access");
    let variants: [(&str, Box<dyn Fn()>); 4] = [
        ("invite", Box::new(|| write_auth_policy(dir.path(),
            json!({"mode": "invite", "allowGuest": true, "allowRegister": true, "emailVerifyRequired": false})))),
        ("closed", Box::new(|| write_auth_policy(dir.path(),
            json!({"mode": "closed", "allowGuest": true, "allowRegister": true, "emailVerifyRequired": false})))),
        ("raid", Box::new(|| {})),
        ("not json", Box::new(|| std::fs::write(dir.path().join("admin_policies.json"), b"not json").unwrap())),
    ];
    for (index, (label, close)) in variants.iter().enumerate() {
        write_auth_policy(dir.path(), open_policy());
        let mut req = Request::builder().method(Method::POST).uri("/auth/guest")
            .header("content-type", "application/json")
            .body(Body::from(json!({"username": format!("variant-{index}")}).to_string())).unwrap();
        // A distinct address per guest keeps the hourly guest limit out of it.
        req.extensions_mut().insert(ConnectInfo(format!("127.0.1.{index}:41000").parse::<SocketAddr>().unwrap()));
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{label}");
        let body: Value = serde_json::from_slice(&to_bytes(res.into_body(), 1 << 20).await.unwrap()).unwrap();
        let guest_refresh = body["refreshToken"].as_str().unwrap().to_owned();
        let guest_access = body["accessToken"].as_str().unwrap().to_owned();

        if *label == "raid" {
            let (status, reply) = request(&app, Method::PUT, "/server-center/raid-mode", &owner_token, json!({"minutes": 30})).await;
            assert_eq!(status, StatusCode::OK, "{reply}");
        } else {
            close();
        }
        wabi_server::guest_departure::enforce_guest_admission_at(&state, now_micros()).await;
        assert!(token_revoked(&state, &guest_access).await, "{label}: guest not signed out");
        let (status, reply) = refresh(&app, &guest_refresh).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{label}: {reply}");
        let (status, reply) = refresh(&app, &token(&state, member, "refresh")).await;
        assert_eq!(status, StatusCode::OK, "{label}: member refresh {reply}");
        if *label == "raid" {
            let (status, reply) = request(&app, Method::PUT, "/server-center/raid-mode", &owner_token, json!({"minutes": 0})).await;
            assert_eq!(status, StatusCode::OK, "{reply}");
        }
    }
}

/// While closed, a guest whose refresh token was never revoked is still
/// refused with the closing reason: the refresh route reads the setting.
#[tokio::test(flavor = "current_thread")]
async fn a_guest_refresh_names_the_closing() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _owner) = accounts(&state).await;
    let app = app(&state);
    write_auth_policy(dir.path(), open_policy());
    let (_guest, _access, guest_refresh) = new_guest(&app, "unrevoked").await;
    // Closed by hand, before any pass has signed the guest out.
    write_auth_policy(dir.path(),
        json!({"mode": "invite", "allowGuest": true, "allowRegister": true, "emailVerifyRequired": false}));
    let (status, reply) = refresh(&app, &guest_refresh).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{reply}");
    assert_eq!(reply["error"], "Guest access is closed on this server", "{reply}");
    let (status, reply) = refresh(&app, &token(&state, member, "refresh")).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
}

/// Wait for the startup pass that the socket layer spawns. Nothing in the
/// test runs a pass by hand.
async fn wait_until_revoked(state: &AppState, token: &str) -> bool {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if token_revoked(state, token).await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

/// A server restarted while closed signs its guests out at boot, through the
/// startup pass the socket layer starts, not a minute later.
#[tokio::test(flavor = "current_thread")]
async fn a_restart_while_closed_signs_out_at_boot() {
    let dir = tempfile::tempdir().unwrap();
    let (guest_access, member_access) = {
        let state = server(dir.path()).await;
        let (member, _owner) = accounts(&state).await;
        // No socket layer: nothing runs a pass in this process.
        let app = create_api_router(state.clone()).with_state(state.clone());
        write_auth_policy(dir.path(), open_policy());
        let (_guest, access, _refresh) = new_guest(&app, "restart").await;
        (access, token(&state, member, "access"))
    };
    write_auth_policy(dir.path(),
        json!({"mode": "open", "allowGuest": false, "allowRegister": true, "emailVerifyRequired": false}));
    let state = reopen_server(dir.path()).await;
    assert!(!token_revoked(&state, &guest_access).await, "precondition: still valid after restart");
    let _app = app(&state);
    assert!(wait_until_revoked(&state, &guest_access).await, "guest not signed out at boot");
    assert!(!token_revoked(&state, &member_access).await);
    // The revocation is durable: it survives another restart. The installed
    // Socket.IO handle refers back to the state; release it so the engine
    // closes.
    drop(_app);
    state.sio.write().unwrap().take();
    drop(state);
    let state = reopen_server(dir.path()).await;
    assert!(token_revoked(&state, &guest_access).await);
    assert!(!token_revoked(&state, &member_access).await);
}

/// While guest access is closed, the first pass runs beside the rest of the start and uses
/// the live connections. It used to get hold of them before they were set up, about once in
/// 400 starts: it crashed, and the server refused every backup until the next restart.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nobody_gets_the_live_connections_before_they_are_ready() {
    let dir = tempfile::tempdir().unwrap();
    write_auth_policy(dir.path(), json!({"mode": "closed", "allowGuest": false, "allowRegister": false, "emailVerifyRequired": false}));
    let state = server(dir.path()).await;
    let watched = state.clone();
    // Quicker than any task of the server: looks without a pause.
    let first_look = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        while std::time::Instant::now() < deadline {
            if let Some(io) = watched.socket_io() {
                return io.of("/").is_some();
            }
            std::hint::spin_loop();
        }
        panic!("the live connections were never handed out");
    });
    let _app = app(&state);
    assert!(first_look.join().unwrap(), "handed out before they were set up");
}

/// A desktop-hosted server closes guest access even when the saved setting is
/// open: guests already on file are signed out at boot, members are not.
#[tokio::test(flavor = "current_thread")]
async fn a_desktop_hosted_server_signs_out_existing_guests_at_boot() {
    let dir = tempfile::tempdir().unwrap();
    let (guest_access, member_access) = {
        let state = server(dir.path()).await;
        let (member, _owner) = accounts(&state).await;
        let app = create_api_router(state.clone()).with_state(state.clone());
        write_auth_policy(dir.path(), open_policy());
        let (_guest, access, _refresh) = new_guest(&app, "desktop").await;
        (access, token(&state, member, "access"))
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let state = loop {
        match AppState::new_with_desktop_bootstrap(config(dir.path()), Some("desktop-bootstrap-test-capability-0123456789".into())).await {
            Ok(state) => break Arc::new(state),
            Err(error)
                if error
                    .downcast_ref::<wabidb::error::WabiError>()
                    .is_some_and(|error| matches!(error, wabidb::error::WabiError::AlreadyRunning))
                    && tokio::time::Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(error) => panic!("reopen failed: {error:?}"),
        }
    };
    assert!(!token_revoked(&state, &guest_access).await, "precondition: still valid after restart");
    let _app = app(&state);
    assert!(wait_until_revoked(&state, &guest_access).await, "guest not signed out on a desktop-hosted server");
    assert!(!token_revoked(&state, &member_access).await);
}

/// A guest whose account is made while guest access closes is refused, not
/// left signed in: the closing pass may have listed accounts just before this
/// one was created and then marked the closing done.
#[tokio::test(flavor = "current_thread")]
async fn a_guest_created_as_access_closes_is_refused_and_revoked() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _owner) = accounts(&state).await;
    write_auth_policy(dir.path(), open_policy());
    // The route checked admission while open, then made the account.
    let guest = state.wdb.create_user("late-guest", None, "").await.unwrap();
    let earlier = token(&state, guest, "access");
    // Guest access closes, and the closing pass finishes, before the route
    // reaches its post-create step.
    write_auth_policy(dir.path(),
        json!({"mode": "open", "allowGuest": false, "allowRegister": true, "emailVerifyRequired": false}));
    wabi_server::guest_departure::enforce_guest_admission_at(&state, now_micros()).await;
    let refusal = wabi_server::guest_departure::admit_new_guest(&state, guest as i64).await.unwrap();
    assert_eq!(refusal, Some("Guest access is disabled on this server"));
    assert!(token_revoked(&state, &earlier).await);
    assert!(!token_revoked(&state, &token(&state, member, "access")).await);
}

/// Allowed twin: a guest created while guest access stays open is admitted.
#[tokio::test(flavor = "current_thread")]
async fn a_guest_created_while_open_is_admitted() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let _ = accounts(&state).await;
    write_auth_policy(dir.path(), open_policy());
    let guest = state.wdb.create_user("on-time-guest", None, "").await.unwrap();
    let refusal = wabi_server::guest_departure::admit_new_guest(&state, guest as i64).await.unwrap();
    assert_eq!(refusal, None);
}

/// Allowed twin: with guest access open nothing is touched.
#[tokio::test(flavor = "current_thread")]
async fn open_guest_access_touches_nobody() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _owner) = accounts(&state).await;
    let app = app(&state);
    write_auth_policy(dir.path(), open_policy());
    let (_guest, access, guest_refresh) = new_guest(&app, "stays").await;
    let mut socket = SocketClient::connect(&app, &access).await;
    assert_eq!(wabi_server::guest_departure::enforce_guest_admission_at(&state, now_micros()).await, 0);
    socket.barrier().await;
    assert!(socket_live(&state, &socket));
    assert!(!token_revoked(&state, &access).await);
    let (status, reply) = refresh(&app, &guest_refresh).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let (status, reply) = refresh(&app, &token(&state, member, "refresh")).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
}

const CLOSED_TO_GUESTS: &str = r#"{"mode": "open", "allowGuest": false, "allowRegister": true, "emailVerifyRequired": false}"#;

/// A server open to guests, with one guest inside on a live connection.
struct Visit {
    dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: String,
    guest: SocketClient,
    refresh: String,
}

async fn visit() -> Visit {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner) = accounts(&state).await;
    // Before the live connections: they begin with a look whether guests may be here at all.
    write_auth_policy(dir.path(), open_policy());
    let app = app(&state);
    let (_, access, refresh) = new_guest(&app, "visitor").await;
    let guest = SocketClient::connect(&app, &access).await;
    let owner = token(&state, owner, "access");
    Visit { dir, state, app, owner, guest, refresh }
}

impl Visit {
    async fn close(&self, query: &str) -> Value {
        let (status, body) = request(&self.app, Method::POST, &format!("/admin/policies/auth_policy{query}"),
            &self.owner, serde_json::from_str(CLOSED_TO_GUESTS).unwrap()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }
    async fn raid(&self, body: Value) -> Value {
        let (status, body) = request(&self.app, Method::PUT, "/server-center/raid-mode", &self.owner, body).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }
    /// The guest was cut off, and was not told of any notice first.
    async fn signed_out_at_once(&mut self, case: &str) {
        self.guest.event("auth-revoked").await;
        assert!(!self.guest.events.iter().any(|event| event[0] == "guest-access-closing"), "{case}");
        assert_eq!(refresh(&self.app, &self.refresh).await.0, StatusCode::UNAUTHORIZED, "{case}");
    }
}

/// Minutes from now until the time a guest was told.
fn minutes_left(told: &Value) -> f64 {
    let at = chrono::DateTime::parse_from_rfc3339(told["signOutAt"].as_str().unwrap()).unwrap();
    (at.timestamp_micros() - now_micros()) as f64 / 60_000_000.0
}

#[tokio::test(flavor = "current_thread")]
async fn notice_choice_warns_then_signs_out_after_grace() {
    let mut v = visit().await;
    let body = v.close("?guestDeparture=notice&graceMinutes=15").await;
    assert_eq!((&body["guestDeparture"]["mode"], &body["guestDeparture"]["graceMinutes"]), (&json!("notice"), &json!(15)));
    assert!(body["config"].get("guestDeparture").is_none(), "the choice is not stored: {body}");
    let told = v.guest.event("guest-access-closing").await;
    assert_eq!((&told["registration"], &told["signOutAt"]), (&json!("open"), &body["guestDeparture"]["signOutAt"]));
    assert!((14.5..=15.0).contains(&minutes_left(&told)), "{told}");
    // It stays signed in, but nobody new comes in as a guest.
    assert!(socket_live(&v.state, &v.guest));
    assert_eq!(refresh(&v.app, &v.refresh).await.0, StatusCode::OK);
    assert_eq!(request(&v.app, Method::POST, "/auth/guest", "", json!({"username": "late"})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(wabi_server::guest_departure::enforce_guest_admission_at(&v.state, now_micros() + 14 * 60_000_000).await, 0);
    assert!(socket_live(&v.state, &v.guest));
    wabi_server::guest_departure::enforce_guest_admission_at(&v.state, now_micros() + 16 * 60_000_000).await;
    v.guest.event("auth-revoked").await;
    assert_eq!(refresh(&v.app, &v.refresh).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test(flavor = "current_thread")]
async fn raid_start_takes_its_own_choice() {
    let mut v = visit().await;
    assert_eq!(v.raid(json!({"minutes": 30})).await["guestDeparture"], json!({"mode": "sign_out_now"}));
    v.signed_out_at_once("raid without a choice").await;

    let mut v = visit().await;
    let body = v.raid(json!({"minutes": 30, "guestDeparture": {"mode": "notice", "graceMinutes": 5}})).await;
    assert_eq!((&body["guestDeparture"]["mode"], &body["guestDeparture"]["graceMinutes"]), (&json!("notice"), &json!(5)));
    let told = v.guest.event("guest-access-closing").await;
    assert_eq!(told["registration"], "invite");
    assert!((4.5..=5.0).contains(&minutes_left(&told)), "{told}");
    // Somebody asks for "now" while the notice runs.
    assert_eq!(v.close("?guestDeparture=sign_out_now").await["guestDeparture"], json!({"mode": "sign_out_now"}));
    v.guest.event("auth-revoked").await;
}

/// Guests are welcome again when raid mode ends, so nobody is told of a later time.
#[tokio::test(flavor = "current_thread")]
async fn a_notice_ends_before_raid_mode_does() {
    for (raid, told) in [(30, 29), (60, 30), (31, 30), (2, 1)] {
        let mut v = visit().await;
        let body = v.raid(json!({"minutes": raid, "guestDeparture": {"mode": "notice", "graceMinutes": 30}})).await;
        assert_eq!(body["guestDeparture"]["graceMinutes"], json!(told), "{raid}");
        let event = v.guest.event("guest-access-closing").await;
        assert_eq!(event["signOutAt"], body["guestDeparture"]["signOutAt"]);
        assert!(event["signOutAt"].as_str().map(chrono::DateTime::parse_from_rfc3339).unwrap().unwrap()
            < chrono::DateTime::parse_from_rfc3339(body["until"].as_str().unwrap()).unwrap());
    }
    let mut v = visit().await;
    assert_eq!(v.raid(json!({"minutes": 1, "guestDeparture": {"mode": "notice", "graceMinutes": 5}})).await["guestDeparture"], json!({"mode": "sign_out_now"}));
    v.signed_out_at_once("one minute of raid mode").await;
}

/// A new visit would be refused, so a guest who reloads or loses its connection
/// while the notice runs goes on with the old one.
#[tokio::test(flavor = "current_thread")]
async fn a_guest_who_is_away_during_a_notice_can_come_back() {
    let mut v = visit().await;
    v.close("?guestDeparture=notice&graceMinutes=60").await;
    let first = v.guest.event("guest-access-closing").await;
    let gone = v.guest.socket_id.clone();
    SocketClient::transport(&v.app, Method::POST, &v.guest.path(), "41".into()).await;
    while wabi_server::socketio::shared_connected_users().read().await.contains_key(&gone) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    let state = wabi_server::socketio::SioState {
        app: v.state.clone(),
        connected_users: Default::default(),
        voice_channels: Default::default(),
        group_call_sessions: Default::default(),
        breakout_rooms: Default::default(),
        roster_cache: Default::default(),
        event_budgets: Default::default(),
    };
    let later = now_micros() + 10 * 60_000_000;
    assert_eq!(wabi_server::socketio::reap_disconnected_guests_at(&state, later).await, 0, "the sweep keeps it too");
    let (status, body) = refresh(&v.app, &v.refresh).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mut back = SocketClient::connect(&v.app, body["token"].as_str().unwrap()).await;
    assert_eq!(back.event("guest-access-closing").await["signOutAt"], first["signOutAt"]);
    // Whoever is away when it ends is gone for good.
    SocketClient::transport(&v.app, Method::POST, &back.path(), "41".into()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let end = now_micros() + 61 * 60_000_000;
    wabi_server::guest_departure::enforce_guest_admission_at(&v.state, end).await;
    assert_eq!(wabi_server::socketio::reap_disconnected_guests_at(&state, end).await, 1);
    assert_eq!(refresh(&v.app, &v.refresh).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test(flavor = "current_thread")]
async fn of_two_notices_the_earlier_time_counts_and_the_admin_is_told_which() {
    let mut v = visit().await;
    v.close("?guestDeparture=notice&graceMinutes=60").await;
    v.guest.event("guest-access-closing").await;
    let body = v.raid(json!({"minutes": 240, "guestDeparture": {"mode": "notice", "graceMinutes": 5}})).await;
    let told = v.guest.event("guest-access-closing").await;
    assert!((4.5..=5.0).contains(&minutes_left(&told)), "{told}");
    assert_eq!(body["guestDeparture"]["signOutAt"], told["signOutAt"]);
    let body = v.close("?guestDeparture=notice&graceMinutes=30").await;
    assert_eq!(body["guestDeparture"]["signOutAt"], told["signOutAt"], "the later choice changes nothing, and says so");
    // Only a longer raid mode: nobody was asked about guests, so nothing is said or done to them.
    let body = v.raid(json!({"minutes": 1440})).await;
    assert!(body.get("guestDeparture").is_none(), "{body}");
    assert!(socket_live(&v.state, &v.guest));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_admins_closing_at_once_give_the_earlier_time() {
    for _ in 0..20 {
        let v = visit().await;
        let choice = |minutes: u32| json!({"minutes": 240, "guestDeparture": {"mode": "notice", "graceMinutes": minutes}});
        let (_, short, _) = tokio::join!(v.close("?guestDeparture=notice&graceMinutes=60"), v.raid(choice(15)), v.close("?guestDeparture=notice&graceMinutes=30"));
        assert_eq!(short["guestDeparture"]["graceMinutes"], json!(15));
        let clock = format!("{:?}", v.state.guest_departure_clock.lock().await);
        let at = chrono::DateTime::parse_from_rfc3339(short["guestDeparture"]["signOutAt"].as_str().unwrap()).unwrap();
        assert!(clock.contains(&at.timestamp_micros().to_string()), "{clock}, {short}");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn malformed_choice_signs_out_at_once_and_still_closes() {
    for query in ["?guestDeparture=later", "?guestDeparture=notice", "?guestDeparture=notice&graceMinutes=0",
        "?guestDeparture=notice&graceMinutes=61", "?guestDeparture=notice&graceMinutes=x", "?graceMinutes=15"] {
        let mut v = visit().await;
        let body = v.close(query).await;
        assert_eq!((&body["guestDeparture"], &body["config"]["allowGuest"]), (&json!({"mode": "sign_out_now"}), &json!(false)), "{query}");
        v.signed_out_at_once(query).await;
    }
    for choice in [json!({"mode": "notice", "graceMinutes": "15"}), json!("notice"), json!({})] {
        let mut v = visit().await;
        let body = v.raid(json!({"minutes": 30, "guestDeparture": choice})).await;
        assert_eq!((&body["active"], &body["guestDeparture"]), (&json!(true), &json!({"mode": "sign_out_now"})), "{choice}");
        v.signed_out_at_once("raid").await;
    }
}

#[tokio::test(flavor = "current_thread")]
async fn a_notice_is_never_extended_and_ends_when_guests_are_welcome_again() {
    let mut v = visit().await;
    v.close("?guestDeparture=notice&graceMinutes=15").await;
    let first = v.guest.event("guest-access-closing").await["signOutAt"].clone();
    v.raid(json!({"minutes": 30, "guestDeparture": {"mode": "notice", "graceMinutes": 60}})).await;
    assert_eq!(v.guest.event("guest-access-closing").await["signOutAt"], first);
    v.raid(json!({"minutes": 0})).await;
    assert_eq!(v.guest.event("guest-access-closing").await["signOutAt"], first, "guests are still turned off");
    let (status, _) = request(&v.app, Method::POST, "/admin/policies/auth_policy", &v.owner, open_policy()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v.guest.event("guest-access-closing").await["signOutAt"], Value::Null, "the notice is taken back");
    assert_eq!(wabi_server::guest_departure::enforce_guest_admission_at(&v.state, now_micros() + 90 * 60_000_000).await, 0);
    assert!(socket_live(&v.state, &v.guest));
}

/// The notice lives in memory: a server that comes back closed signs guests out.
#[tokio::test(flavor = "current_thread")]
async fn a_notice_ends_on_restart() {
    let dir = tempfile::tempdir().unwrap();
    let refresh_token = {
        let state = server(dir.path()).await;
        let (_, owner) = accounts(&state).await;
        // No socket layer: its live connections would keep the engine open.
        let app = create_api_router(state.clone()).with_state(state.clone());
        write_auth_policy(dir.path(), open_policy());
        let (_, _, refresh_token) = new_guest(&app, "restart").await;
        let (status, body) = request(&app, Method::POST, "/admin/policies/auth_policy?guestDeparture=notice&graceMinutes=60",
            &token(&state, owner, "access"), serde_json::from_str(CLOSED_TO_GUESTS).unwrap()).await;
        assert_eq!((status, &body["guestDeparture"]["graceMinutes"]), (StatusCode::OK, &json!(60)));
        assert_eq!(refresh(&app, &refresh_token).await.0, StatusCode::OK);
        refresh_token
    };
    let state = reopen_server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(wabi_server::guest_departure::enforce_guest_admission(&state).await, 1);
    assert_eq!(refresh(&app, &refresh_token).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test(flavor = "current_thread")]
async fn choice_only_applies_when_guests_were_open() {
    let mut v = visit().await;
    v.close("").await;
    v.signed_out_at_once("no choice").await;
    let body = v.close("?guestDeparture=notice&graceMinutes=15").await;
    assert!(body.get("guestDeparture").is_none(), "{body}");
    assert_eq!(refresh(&v.app, &v.refresh).await.0, StatusCode::UNAUTHORIZED, "a late notice brings nobody back");
}
