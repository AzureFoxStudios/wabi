//! Signing out ends that sign-in on the server (owner's fifth reply, answer 8).
//!
//! `POST /auth/logout` with a token of a sign-in ends the whole sign-in: its
//! refresh token is refused, every socket opened with any of its access tokens
//! closes, and other sign-ins of the same account keep working. An access
//! token that has already expired (up to 31 days) can still end its own
//! sign-in. Older tokens without a sign-in id keep today's rule: a currently
//! valid one revokes only itself.
//!
//! The owner's tool that signs out one session by its id does the same
//! (owner's tenth reply, S2), after the owner typed the password again.
use std::{path::Path, sync::Arc, time::Duration};

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    push_store::PushSubscriptionRecord,
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

const SECRET: &str = "single-device-signout-test-only";

async fn server(path: &Path) -> Arc<AppState> {
    std::fs::create_dir_all(path).unwrap();
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: SECRET.into(),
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

fn app(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

async fn member(state: &AppState, name: &str) -> u64 {
    let hash = bcrypt::hash("pw", 4).unwrap();
    state.wdb.create_user(name, None, &hash).await.unwrap()
}

async fn call(app: &Router, method: Method, path: &str, bearer: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path);
    if let Some(token) = bearer {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let body = match body {
        Some(body) => {
            request = request.header("content-type", "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    let response = tokio::time::timeout(Duration::from_secs(5), app.clone().oneshot(request.body(body).unwrap()))
        .await
        .expect("request timed out")
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

struct Pair {
    access: String,
    refresh: String,
}

async fn login(app: &Router, name: &str) -> Pair {
    let (status, body) = call(app, Method::POST, "/auth/login", None, Some(json!({"username": name, "password": "pw"}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    Pair {
        access: body["accessToken"].as_str().unwrap().into(),
        refresh: body["refreshToken"].as_str().unwrap().into(),
    }
}

async fn refresh(app: &Router, token: &str) -> (StatusCode, Value) {
    call(app, Method::POST, "/auth/refresh", None, Some(json!({"refreshToken": token}))).await
}

async fn logout(app: &Router, token: &str) -> (StatusCode, Value) {
    call(app, Method::POST, "/auth/logout", Some(token), None).await
}

async fn me(app: &Router, token: &str) -> StatusCode {
    call(app, Method::GET, "/user/me", Some(token), None).await.0
}

fn claims_of(token: &str) -> JwtClaims {
    let mut validation = jsonwebtoken::Validation::default();
    validation.validate_exp = false;
    jsonwebtoken::decode::<JwtClaims>(token, &jsonwebtoken::DecodingKey::from_secret(SECRET.as_bytes()), &validation)
        .unwrap()
        .claims
}

fn sign(claims: &JwtClaims) -> String {
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), claims, &jsonwebtoken::EncodingKey::from_secret(SECRET.as_bytes()))
        .unwrap()
}

fn sign_in_key(token: &str) -> String {
    let jti = claims_of(token).jti;
    let (sign_in, _) = jti.split_once('.').expect("token carries a sign-in id");
    format!("signin:{sign_in}")
}

fn seq(state: &AppState) -> u64 {
    state.wdb.engine().projection_state().applied_commit_seq()
}

fn socket_open(state: &AppState, socket_id: &str) -> bool {
    state.socket_io().unwrap().sockets().iter().any(|socket| socket.id.to_string() == socket_id)
}

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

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

    async fn namespace(app: &Router, token: &str) -> (Self, String) {
        let open = Self::transport(app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
        let open: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self {
            app: app.clone(),
            sid: open["sid"].as_str().unwrap().into(),
            socket_id: String::new(),
            events: vec![],
        };
        Self::transport(app, Method::POST, &client.path(), format!("40{}", json!({"token": token}))).await;
        let result = client.namespace_answer().await;
        if let Some(socket_id) = socket_connect::accepted_socket_id(&result) {
            client.socket_id = socket_id;
        }
        (client, result)
    }

    async fn namespace_answer(&mut self) -> String {
        socket_connect::within_connect_deadline(async {
            for _ in 0..20 {
                let batch = Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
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
        let (mut client, result) = Self::namespace(app, token).await;
        assert!(result.starts_with("40"), "{result}");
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
}

async fn canary(state: &AppState, uid: u64, content: &str) {
    state
        .socket_io()
        .unwrap()
        .to(format!("user-{uid}"))
        .emit("private-canary", &json!({"content": content}))
        .await
        .unwrap();
}

#[tokio::test]
async fn signing_out_one_sign_in_closes_its_tabs_and_leaves_other_devices() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let uid = member(&state, "member").await;
    let app = app(&state);
    let a1 = login(&app, "member").await;
    let b = login(&app, "member").await;
    let (status, renewed) = refresh(&app, &a1.refresh).await;
    assert_eq!(status, StatusCode::OK, "{renewed}");
    let a2 = Pair {
        access: renewed["accessToken"].as_str().unwrap().into(),
        refresh: renewed["refreshToken"].as_str().unwrap().into(),
    };
    let mut tab1 = SocketClient::connect(&app, &a1.access).await;
    let mut tab2 = SocketClient::connect(&app, &a2.access).await;
    let mut dev_b = SocketClient::connect(&app, &b.access).await;
    canary(&state, uid, "before").await;
    for client in [&mut tab1, &mut tab2, &mut dev_b] {
        assert_eq!(client.event("private-canary").await["content"], "before");
    }

    let (status, body) = logout(&app, &a2.access).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"success": true}));
    assert!(!socket_open(&state, &tab1.socket_id), "a tab opened with an older token of the sign-in closes");
    assert!(!socket_open(&state, &tab2.socket_id));
    tab1.event("auth-revoked").await;
    tab2.event("auth-revoked").await;
    assert!(socket_open(&state, &dev_b.socket_id), "another device stays");
    canary(&state, uid, "after").await;
    assert_eq!(dev_b.event("private-canary").await["content"], "after");

    assert_eq!(refresh(&app, &a2.refresh).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(refresh(&app, &a1.refresh).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(me(&app, &b.access).await, StatusCode::OK, "no sign-out everywhere");
    assert_eq!(refresh(&app, &b.refresh).await.0, StatusCode::OK, "no sign-out everywhere");
    assert_eq!(me(&app, &a1.access).await, StatusCode::UNAUTHORIZED);
    assert_eq!(me(&app, &a2.access).await, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn an_expired_access_token_still_ends_its_own_sign_in() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    member(&state, "member").await;
    let app = app(&state);
    let a = login(&app, "member").await;
    let other = login(&app, "member").await;
    let tab = SocketClient::connect(&app, &a.access).await;
    let keep = SocketClient::connect(&app, &other.access).await;
    let mut expired = claims_of(&a.access);
    expired.exp = chrono::Utc::now().timestamp() - 600;
    let (status, body) = logout(&app, &sign(&expired)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!socket_open(&state, &tab.socket_id));
    assert!(socket_open(&state, &keep.socket_id));
    assert_eq!(refresh(&app, &a.refresh).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(me(&app, &other.access).await, StatusCode::OK);
}

#[tokio::test]
async fn signing_out_twice_writes_once() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    member(&state, "member").await;
    let app = app(&state);
    let a = login(&app, "member").await;
    assert_eq!(logout(&app, &a.access).await.0, StatusCode::OK);
    let after_first = seq(&state);
    let (status, body) = logout(&app, &a.access).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"success": true}));
    assert_eq!(seq(&state), after_first, "an ended sign-in is not written again");
    assert!(state.revocations.read().await.jtis.contains_key(&sign_in_key(&a.access)));
}

#[tokio::test]
async fn sign_in_logout_holds_behind_pause_and_fails_closed_when_fenced() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let uid = member(&state, "member").await as i64;
    let app = app(&state);

    let held = login(&app, "member").await;
    let key = sign_in_key(&held.access);
    let before = state.wdb.engine().applied_commit_seq();
    let paused = state.instance_operations.quiesce().await.unwrap();
    let request_app = app.clone();
    let token = held.access.clone();
    let caller = tokio::spawn(async move { logout(&request_app, &token).await });
    tokio::time::timeout(Duration::from_secs(3), async {
        while state.instance_operations.waiting_operations() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!caller.is_finished());
    assert_eq!(state.wdb.engine().applied_commit_seq(), before);
    assert!(!state.revocations.read().await.jtis.contains_key(&key));
    drop(paused);
    let (status, body) = tokio::time::timeout(Duration::from_secs(3), caller).await.unwrap().unwrap();
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(state.wdb.engine().applied_commit_seq(), before + 1);
    assert!(state.revocations.read().await.jtis.contains_key(&key));

    let fenced = login(&app, "member").await;
    let claims = claims_of(&fenced.access);
    let before = state.wdb.engine().applied_commit_seq();
    state.wdb.engine().fence_local_writer().await.unwrap();
    let (status, body) = logout(&app, &fenced.access).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_ne!(body.get("success"), Some(&json!(true)));
    assert_eq!(state.wdb.engine().applied_commit_seq(), before);
    assert!(!state.revocations.read().await.jtis.contains_key(&sign_in_key(&fenced.access)));
    assert!(!state.is_token_revoked(&claims.jti, uid, claims.iat).await, "the token still works in memory");
}

#[tokio::test]
async fn refused_and_old_style_logouts_keep_todays_rules() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let uid = member(&state, "member").await;
    let app = app(&state);
    let now = chrono::Utc::now().timestamp();
    let plain = |exp: i64| JwtClaims {
        sub: uid.to_string(),
        username: "member".into(),
        is_guest: false,
        exp,
        iat: now - 60,
        jti: uuid::Uuid::new_v4().to_string(),
        stepup: false,
        token_type: "access".into(),
    };

    // An old-style token revokes only itself; another old-style socket stays.
    let own = plain(now + 3600);
    let sibling = plain(now + 3600);
    let own_socket = SocketClient::connect(&app, &sign(&own)).await;
    let sibling_socket = SocketClient::connect(&app, &sign(&sibling)).await;
    assert_eq!(logout(&app, &sign(&own)).await.0, StatusCode::OK);
    assert!(!socket_open(&state, &own_socket.socket_id));
    assert!(socket_open(&state, &sibling_socket.socket_id));
    assert!(state.is_token_revoked(&own.jti, uid as i64, own.iat).await);
    assert_eq!(me(&app, &sign(&sibling)).await, StatusCode::OK);

    let before = seq(&state);
    // An expired old-style token is refused and ends nothing.
    assert_eq!(logout(&app, &sign(&plain(now - 600))).await.0, StatusCode::UNAUTHORIZED);

    let pair = login(&app, "member").await;
    let base = claims_of(&pair.access);
    let before = before.max(seq(&state));
    let mut refresh_bearer = base.clone();
    refresh_bearer.token_type = "refresh".into();
    let mut stepup_bearer = base.clone();
    stepup_bearer.stepup = true;
    let mut too_old = base.clone();
    too_old.exp = now - 32 * 24 * 3600;
    let mut no_user = base.clone();
    no_user.sub = "0".into();
    let mut negative_iat = base.clone();
    negative_iat.iat = -1;
    for refused in [&refresh_bearer, &stepup_bearer, &too_old, &no_user, &negative_iat] {
        assert_eq!(logout(&app, &sign(refused)).await.0, StatusCode::UNAUTHORIZED, "{:?}", refused);
    }
    // The real refresh token as the Bearer is refused too.
    assert_eq!(logout(&app, &pair.refresh).await.0, StatusCode::UNAUTHORIZED);
    // A token signed with another secret is refused.
    let forged = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &base, &jsonwebtoken::EncodingKey::from_secret(b"other-secret")).unwrap();
    assert_eq!(logout(&app, &forged).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(seq(&state), before, "a refused sign-out writes nothing");
    assert!(!state.revocations.read().await.jtis.contains_key(&sign_in_key(&pair.access)));
    assert_eq!(me(&app, &pair.access).await, StatusCode::OK);
}

#[tokio::test]
async fn a_sign_in_under_an_account_cut_off_is_still_ended_once() {
    // The account floor alone does not count as ended: a password change can
    // continue a sign-in above it (see the test below).
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let uid = member(&state, "member").await as i64;
    let app = app(&state);
    let pair = login(&app, "member").await;
    tokio::time::sleep(Duration::from_millis(1100)).await;
    state.revoke_user(uid).await.unwrap();
    let before = seq(&state);
    let (status, body) = logout(&app, &pair.access).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(seq(&state) > before);
    assert!(state.revocations.read().await.jtis.contains_key(&sign_in_key(&pair.access)));
    let after_first = seq(&state);
    assert_eq!(logout(&app, &pair.access).await.0, StatusCode::OK);
    assert_eq!(seq(&state), after_first, "one write per sign-in");
}

#[tokio::test]
async fn a_pre_change_token_still_ends_a_sign_in_that_changed_its_password() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    member(&state, "member").await;
    let app = app(&state);
    let first = login(&app, "member").await;
    let (status, renewed) = refresh(&app, &first.refresh).await;
    assert_eq!(status, StatusCode::OK, "{renewed}");
    let renewed_access = renewed["accessToken"].as_str().unwrap().to_owned();
    tokio::time::sleep(Duration::from_millis(1100)).await;
    // Tab 1 changes the password and keeps the new pair of the same sign-in.
    let (status, changed) = call(
        &app,
        Method::POST,
        "/auth/change-password",
        Some(&renewed_access),
        Some(json!({"currentPassword": "pw", "newPassword": "new-password"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    let kept = Pair {
        access: changed["accessToken"].as_str().unwrap().into(),
        refresh: changed["refreshToken"].as_str().unwrap().into(),
    };
    assert_eq!(sign_in_key(&kept.access), sign_in_key(&first.access), "the change continues the sign-in");
    let tab1 = SocketClient::connect(&app, &kept.access).await;
    let keep = SocketClient::connect(&app, &login_with(&app, "member", "new-password").await.access).await;

    // Tab 2 signs out with a token from before the change.
    let before = seq(&state);
    let (status, body) = logout(&app, &first.access).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(seq(&state) > before, "the sign-in's entry is written");
    assert!(state.revocations.read().await.jtis.contains_key(&sign_in_key(&first.access)));
    assert_eq!(refresh(&app, &kept.refresh).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(me(&app, &kept.access).await, StatusCode::UNAUTHORIZED);
    assert!(!socket_open(&state, &tab1.socket_id), "the sign-in's post-change tab closes");
    assert!(socket_open(&state, &keep.socket_id), "another sign-in stays");
}

async fn login_with(app: &Router, name: &str, password: &str) -> Pair {
    let (status, body) = call(app, Method::POST, "/auth/login", None, Some(json!({"username": name, "password": password}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    Pair {
        access: body["accessToken"].as_str().unwrap().into(),
        refresh: body["refreshToken"].as_str().unwrap().into(),
    }
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct RunningServer(tokio::task::JoinHandle<()>);

impl Drop for RunningServer {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// A real listener for the call-state WebSocket (`/ws`).
async fn listen(state: Arc<AppState>) -> (RunningServer, String) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            wabi_server::app_router::build_app_router(state)
                .into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .unwrap();
    });
    (RunningServer(task), url)
}

/// The next text frame or close frame, answering pings; None if nothing
/// arrives within `wait`.
async fn ws_next(ws: &mut Ws, wait: Duration) -> Option<tokio_tungstenite::tungstenite::Message> {
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    tokio::time::timeout(wait, async {
        loop {
            match ws.next().await.expect("socket ended").unwrap() {
                Message::Ping(data) => ws.send(Message::Pong(data)).await.unwrap(),
                message => return message,
            }
        }
    })
    .await
    .ok()
}

async fn call_state_socket(url: &str, token: &str) -> Ws {
    use futures::SinkExt;
    let (mut ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({"type": "authenticate", "token": token}).to_string().into(),
    ))
    .await
    .unwrap();
    let answer = ws_next(&mut ws, Duration::from_secs(3)).await.expect("no authentication answer");
    let answer: Value = serde_json::from_str(answer.to_text().unwrap()).unwrap();
    assert_eq!(answer["type"], "authenticated", "{answer}");
    ws
}

#[tokio::test]
async fn signing_out_closes_the_sign_ins_call_state_connections_only() {
    use tokio_tungstenite::tungstenite::{protocol::frame::coding::CloseCode, Message};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    member(&state, "member").await;
    let app = app(&state);
    let (_server, url) = listen(state.clone()).await;
    let a = login(&app, "member").await;
    let b = login(&app, "member").await;
    let mut ws_a = call_state_socket(&url, &a.access).await;
    let mut ws_b = call_state_socket(&url, &b.access).await;

    assert_eq!(logout(&app, &a.access).await.0, StatusCode::OK);
    let rejected = ws_next(&mut ws_a, Duration::from_secs(2)).await.expect("the sign-in's call-state socket is told");
    let rejected: Value = serde_json::from_str(rejected.to_text().unwrap()).unwrap();
    assert_eq!(rejected["type"], "authentication_error", "{rejected}");
    match ws_next(&mut ws_a, Duration::from_secs(2)).await {
        Some(Message::Close(Some(frame))) => assert_eq!(frame.code, CloseCode::Library(4401)),
        other => panic!("expected close 4401, got {other:?}"),
    }
    // The other sign-in's connection has passed the same rechecks and stays.
    assert!(ws_next(&mut ws_b, Duration::from_millis(2500)).await.is_none(), "another sign-in's socket stays quiet and open");
    use futures::SinkExt;
    ws_b.send(Message::Text(json!({"type": "unsubscribe_call", "session_id": "none"}).to_string().into()))
        .await
        .expect("another sign-in's socket stays open");
    ws_b.send(Message::Text(json!({"type": "authenticate", "token": b.access}).to_string().into()))
        .await
        .unwrap();
    let still: Value = serde_json::from_str(ws_next(&mut ws_b, Duration::from_secs(3)).await.unwrap().to_text().unwrap()).unwrap();
    assert_eq!(still["type"], "authenticated", "{still}");
}

// ── The owner signs out one session by its id ──────────────────────────────

/// The first account, as the server's owner.
async fn owner(state: &AppState) -> u64 {
    let uid = member(state, "owner").await;
    state.wdb.claim_owner(uid).await.unwrap();
    *state.owner_user_id.write().await = Some(uid as i64);
    uid
}

/// A password proof, as the app gets it when somebody types the password again.
async fn password_proof(app: &Router, bearer: &str) -> String {
    let (status, body) = call(app, Method::POST, "/auth/stepup", Some(bearer), Some(json!({"password": "pw"}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["stepupToken"].as_str().unwrap().into()
}

/// Sign out the session `jti`, as the account of `bearer` with a password proof.
async fn revoke_by_id(app: &Router, bearer: &str, jti: &str) -> (StatusCode, Value) {
    let proof = password_proof(app, bearer).await;
    let request = Request::builder()
        .method(Method::POST)
        .uri("/admin/revoke/token")
        .header("authorization", format!("Bearer {bearer}"))
        .header("x-stepup-token", proof)
        .header("content-type", "application/json")
        .body(Body::from(json!({"jti": jti}).to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn push_device(state: &AppState, uid: u64, name: &str, jti: &str) {
    let now = chrono::Utc::now();
    let record = PushSubscriptionRecord {
        user_id: uid as i64,
        device_id: name.into(),
        endpoint: format!("https://push.invalid/{name}"),
        p256dh: "p256dh".into(),
        auth: "auth".into(),
        platform: "test".into(),
        user_agent: None,
        updated_at_ms: now.timestamp_millis(),
        session_jti: jti.into(),
        session_iat: now.timestamp(),
    };
    state.push_store.upsert(record, 10).await.unwrap();
}

async fn push_devices(state: &AppState, uid: u64) -> Vec<String> {
    let records = state.push_store.list_for_user(uid as i64).await;
    let mut names: Vec<String> = records.into_iter().map(|record| record.device_id).collect();
    names.sort();
    names
}

#[tokio::test]
async fn revoking_one_token_ends_its_whole_sign_in_only() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    owner(&state).await;
    let uid = member(&state, "member").await;
    let app = app(&state);
    let owner = login(&app, "owner").await;
    let first = login(&app, "member").await;
    let other = login(&app, "member").await;
    // The device has renewed its tokens since: the owner only knows the older id.
    let (status, renewed) = refresh(&app, &first.refresh).await;
    assert_eq!(status, StatusCode::OK, "{renewed}");
    let renewed = Pair {
        access: renewed["accessToken"].as_str().unwrap().into(),
        refresh: renewed["refreshToken"].as_str().unwrap().into(),
    };
    let mut tab = SocketClient::connect(&app, &renewed.access).await;
    let other_tab = SocketClient::connect(&app, &other.access).await;
    for (name, access) in [("first", &first.access), ("renewed", &renewed.access), ("other", &other.access)] {
        push_device(&state, uid, name, &claims_of(access).jti).await;
    }
    assert_eq!(push_devices(&state, uid).await, ["first", "other", "renewed"]);

    let id = claims_of(&first.access).jti;
    let (status, body) = revoke_by_id(&app, &owner.access, &id).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"success": true, "jti": id, "ended": "sign-in"}));

    // Never `first.refresh` here: using it a second time would end the sign-in by itself.
    assert_eq!(refresh(&app, &renewed.refresh).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(me(&app, &renewed.access).await, StatusCode::UNAUTHORIZED);
    assert!(!socket_open(&state, &tab.socket_id));
    tab.event("auth-revoked").await;
    assert_eq!(push_devices(&state, uid).await, ["other"]);

    assert_eq!(me(&app, &other.access).await, StatusCode::OK);
    assert!(socket_open(&state, &other_tab.socket_id));
    assert_eq!(refresh(&app, &other.refresh).await.0, StatusCode::OK);
    assert_eq!(login_status(&app, "member").await, StatusCode::OK, "the person may sign in again");
}

async fn login_status(app: &Router, name: &str) -> StatusCode {
    call(app, Method::POST, "/auth/login", None, Some(json!({"username": name, "password": "pw"}))).await.0
}

#[tokio::test]
async fn a_token_from_before_sign_in_ids_is_revoked_alone_as_before() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    owner(&state).await;
    let uid = member(&state, "member").await;
    let app = app(&state);
    let owner = login(&app, "owner").await;
    let mut old = claims_of(&login(&app, "member").await.access);
    old.jti = uuid::Uuid::new_v4().to_string();
    let mut sibling = old.clone();
    sibling.jti = uuid::Uuid::new_v4().to_string();
    push_device(&state, uid, "old", &old.jti).await;
    push_device(&state, uid, "sibling", &sibling.jti).await;

    let (status, body) = revoke_by_id(&app, &owner.access, &old.jti).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"success": true, "jti": old.jti, "ended": "token"}));
    assert_eq!(me(&app, &sign(&old)).await, StatusCode::UNAUTHORIZED);
    assert_eq!(me(&app, &sign(&sibling)).await, StatusCode::OK);
    assert_eq!(push_devices(&state, uid).await, ["sibling"]);
}

#[tokio::test]
async fn the_owner_cannot_lock_themself_out() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    owner(&state).await;
    let app = app(&state);
    let here = login(&app, "owner").await;
    let elsewhere = login(&app, "owner").await;
    let (status, body) = revoke_by_id(&app, &here.access, &claims_of(&here.access).jti).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(me(&app, &here.access).await, StatusCode::UNAUTHORIZED);
    assert_eq!(me(&app, &elsewhere.access).await, StatusCode::OK);
    assert_eq!(me(&app, &login(&app, "owner").await.access).await, StatusCode::OK);
}

#[tokio::test]
async fn an_admin_who_is_not_the_owner_ends_no_sign_in_by_its_id() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = owner(&state).await;
    let admin = member(&state, "admin").await;
    member(&state, "member").await;
    let role = json!({"userId": admin, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": owner});
    state.wdb.ingest_event("rbac", "assign_role", &role).await.unwrap();
    let app = app(&state);
    let admin = login(&app, "admin").await;
    let target = login(&app, "member").await;
    let before = seq(&state);
    let (status, body) = revoke_by_id(&app, &admin.access, &claims_of(&target.access).jti).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(seq(&state), before, "a refused sign-out writes nothing");
    assert_eq!(me(&app, &target.access).await, StatusCode::OK);
    assert_eq!(refresh(&app, &target.refresh).await.0, StatusCode::OK);
}

/// Apart from the test above: the real listener brings its own Socket.IO server.
#[tokio::test]
async fn revoking_one_token_closes_its_sign_ins_call_state_connections_only() {
    use tokio_tungstenite::tungstenite::{protocol::frame::coding::CloseCode, Message};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    owner(&state).await;
    member(&state, "member").await;
    let app = app(&state);
    let (_server, url) = listen(state.clone()).await;
    let owner = login(&app, "owner").await;
    let first = login(&app, "member").await;
    let other = login(&app, "member").await;
    let (status, renewed) = refresh(&app, &first.refresh).await;
    assert_eq!(status, StatusCode::OK, "{renewed}");
    let mut call_state = call_state_socket(&url, renewed["accessToken"].as_str().unwrap()).await;
    let mut other_call_state = call_state_socket(&url, &other.access).await;

    let (status, body) = revoke_by_id(&app, &owner.access, &claims_of(&first.access).jti).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let told = ws_next(&mut call_state, Duration::from_secs(2)).await.expect("the call-state connection is told");
    let told: Value = serde_json::from_str(told.to_text().unwrap()).unwrap();
    assert_eq!(told["type"], "authentication_error", "{told}");
    match ws_next(&mut call_state, Duration::from_secs(2)).await {
        Some(Message::Close(Some(frame))) => assert_eq!(frame.code, CloseCode::Library(4401)),
        answer => panic!("expected close 4401, got {answer:?}"),
    }
    assert!(ws_next(&mut other_call_state, Duration::from_millis(2500)).await.is_none(), "another sign-in stays");
}

/// A tunnel: the server renewed the sign-in, and the answer never arrived (`lost_renewals`).
#[tokio::test]
async fn a_renewal_whose_answer_got_lost_can_be_asked_for_again() {
    // Lost twice in a row, and the third answer arrives. Then somebody turns up with one of the lost ones.
    for caught in [0, 1] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        member(&state, "member").await;
        let app = app(&state);
        let first = login(&app, "member").await;
        let pair = |body: &Value| Pair {
            access: body["accessToken"].as_str().unwrap().into(),
            refresh: body["refreshToken"].as_str().unwrap().into(),
        };
        let lost = [pair(&refresh(&app, &first.refresh).await.1), pair(&refresh(&app, &first.refresh).await.1)];
        let (status, body) = refresh(&app, &first.refresh).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let kept = pair(&body);
        assert_eq!(sign_in_key(&kept.access), sign_in_key(&first.access), "the same sign-in goes on");
        for one in &lost {
            assert_eq!(me(&app, &one.access).await, StatusCode::UNAUTHORIZED, "a lost answer opens nothing");
        }
        assert_eq!(me(&app, &kept.access).await, StatusCode::OK);
        let (status, body) = refresh(&app, &kept.refresh).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let newest = pair(&body);
        assert_eq!(me(&app, &newest.access).await, StatusCode::OK);

        // Nothing to renew with either, and trying ends the sign-in.
        assert_eq!(refresh(&app, &lost[caught].refresh).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(me(&app, &newest.access).await, StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn a_spent_renewal_is_theft_once_the_new_one_is_in_use() {
    for used_by in ["a request", "a live connection", "the next renewal"] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        member(&state, "member").await;
        let app = app(&state);
        let first = login(&app, "member").await;
        let (_, body) = refresh(&app, &first.refresh).await;
        let access = body["accessToken"].as_str().unwrap();
        match used_by {
            "a request" => assert_eq!(me(&app, access).await, StatusCode::OK),
            "a live connection" => drop(SocketClient::connect(&app, access).await),
            _ => assert_eq!(refresh(&app, body["refreshToken"].as_str().unwrap()).await.0, StatusCode::OK),
        }
        assert_eq!(refresh(&app, &first.refresh).await.0, StatusCode::UNAUTHORIZED, "{used_by}");
        assert_eq!(me(&app, access).await, StatusCode::UNAUTHORIZED, "{used_by}: the sign-in is over");
    }
}

#[tokio::test]
async fn a_lost_renewal_does_not_outlive_an_account_cut_off() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let uid = member(&state, "member").await;
    let app = app(&state);
    let first = login(&app, "member").await;
    assert_eq!(refresh(&app, &first.refresh).await.0, StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(1100)).await;
    state.revoke_user(uid as i64).await.unwrap();
    assert_eq!(refresh(&app, &first.refresh).await.0, StatusCode::UNAUTHORIZED);
}
