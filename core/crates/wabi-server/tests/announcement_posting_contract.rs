//! Answer 14 (owner, 2026-12-10): only a moderator, an admin or the owner
//! posts in an Announcement channel; members may read and react, nothing
//! else. Every message path is checked: REST send, socket send, socket edit,
//! socket and REST forum threads, REST forum replies and post edits, and
//! the bot send route. Staff twins cover moderator, admin and owner.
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
    state::AppState,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

const REFUSAL: &str = "Only moderators and above can post in announcement channels";

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "announcement-posting-contract-only".into(),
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

fn claims_token(state: &AppState, uid: u64, stepup: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: false,
            exp: now + if stepup { wabi_server::auth_extractor::STEPUP_TTL_SECONDS } else { 3600 },
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn token(state: &AppState, uid: u64) -> String {
    claims_token(state, uid, false)
}

fn router(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    credential: &str,
    stepup: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", credential)
        .header("content-type", "application/json");
    if let Some(stepup) = stepup {
        builder = builder.header("x-stepup-token", stepup);
    }
    let response = app
        .clone()
        .oneshot(builder.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))),
    )
}

async fn post_message(app: &Router, state: &AppState, uid: u64, channel: &str, text: &str) -> (StatusCode, Value) {
    request(
        app,
        Method::POST,
        "/messages",
        &format!("Bearer {}", token(state, uid)),
        None,
        json!({"channel_id": channel, "content": text}),
    )
    .await
}

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

struct Client {
    app: Router,
    sid: String,
    events: Vec<Value>,
}
impl Client {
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
        .expect("socket timeout")
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        String::from_utf8(
            to_bytes(response.into_body(), 1024 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap()
    }
    fn path(&self) -> String {
        format!("/socket.io/?EIO=4&transport=polling&sid={}", self.sid)
    }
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
        let open = Self::transport(
            app,
            Method::GET,
            "/socket.io/?EIO=4&transport=polling",
            String::new(),
        )
        .await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self {
            app: app.clone(),
            sid: handshake["sid"].as_str().unwrap().into(),
            events: vec![],
        };
        Self::transport(
            app,
            Method::POST,
            &client.path(),
            format!("40{}", json!({"token":token})),
        )
        .await;
        let connected = client.namespace_answer().await;
        assert!(connected.starts_with("40"), "{connected}");
        client.emit("join", json!("test client")).await;
        client.event("init").await;
        client
    }
    async fn emit(&self, event: &str, payload: Value) {
        Self::transport(
            &self.app,
            Method::POST,
            &self.path(),
            format!("42{}", json!([event, payload])),
        )
        .await;
    }
    async fn event(&mut self, name: &str) -> Value {
        self.event_one_of(&[name]).await.1
    }
    async fn event_one_of(&mut self, names: &[&str]) -> (String, Value) {
        for _ in 0..20 {
            if let Some(index) = self
                .events
                .iter()
                .position(|event| names.iter().any(|name| event[0] == *name))
            {
                let event = self.events.remove(index);
                return (event[0].as_str().unwrap().into(), event[1].clone());
            }
            let batch = Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
            for packet in batch.split('\u{1e}') {
                if let Some(payload) = packet.strip_prefix("42") {
                    self.events.push(serde_json::from_str(payload).unwrap());
                } else if packet == "2" {
                    Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await;
                }
            }
        }
        panic!("missing {names:?} event");
    }
    async fn join_channel(&mut self, channel: &str) {
        self.emit("join-channel", json!(channel)).await;
        assert_eq!(self.event("channel-messages").await["channelId"], channel);
    }
}

struct Fixture {
    owner: u64,
    moderator: u64,
    admin: u64,
    member: u64,
    news: String,
    general: String,
    seeded: String,
    seeded_thread: String,
}

/// An owner, an admin, a moderator and a member, all in an Announcement
/// channel and a Text channel, with one message and one forum thread the
/// member wrote in the Announcement channel before (for example) it was
/// converted.
async fn seed(state: &AppState) -> Fixture {
    let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let moderator = state.wdb.create_user("moderator", None, "registered-test-hash").await.unwrap();
    let admin = state.wdb.create_user("admin", None, "registered-test-hash").await.unwrap();
    let member = state.wdb.create_user("member", None, "registered-test-hash").await.unwrap();
    for (user, role) in [(moderator, "Moderator"), (admin, "Admin")] {
        state
            .wdb
            .ingest_event(
                "rbac",
                "assign_role",
                &json!({"userId": user, "workspaceId": "default-workspace",
                        "role": role, "assignedBy": owner}),
            )
            .await
            .unwrap();
    }
    let news = state.wdb.create_channel("news", ChannelKind::Announcement, owner, false).await.unwrap();
    let general = state.wdb.create_channel("general", ChannelKind::Text, owner, false).await.unwrap();
    for channel in [&news, &general] {
        for user in [owner, admin, moderator, member] {
            state.wdb.add_channel_member(channel, user, MemberRole::Member).await.unwrap();
        }
    }
    let seeded = state.wdb.send_message(&news, member, "old member post", false, &[]).await.unwrap();
    let seeded_thread = state
        .wdb
        .create_forum_thread(&news, "old member thread body", member, Some("old member thread"), None, None)
        .await
        .unwrap();
    assert_eq!(state.staff_rank(admin as i64).await, Some(2));
    assert_eq!(state.staff_rank(moderator as i64).await, Some(1));
    assert_eq!(state.staff_rank(member as i64).await, Some(0));
    Fixture { owner, moderator, admin, member, news, general, seeded, seeded_thread }
}

#[tokio::test]
async fn a_member_cannot_post_edit_or_start_threads_in_an_announcement_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();

    // REST send.
    let (status, body) = post_message(&app, &state, f.member, &f.news, "member news").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a member posted in an announcement channel: {body}");
    assert!(body.to_string().contains(REFUSAL), "{body}");

    let mut member = Client::connect(&app, &token(&state, f.member)).await;
    member.join_channel(&f.news).await;

    // Socket send.
    member
        .emit("message", json!({"channelId": f.news, "clientMessageId": "m1", "text": "member news"}))
        .await;
    let (outcome, error) = member.event_one_of(&["message-error", "message-accepted"]).await;
    assert_eq!(outcome, "message-error", "{error}");
    assert_eq!(error["code"], "announcement_staff_only", "{error}");
    assert!(error["error"].as_str().unwrap().contains(REFUSAL), "{error}");

    // Socket edit of the member's own earlier message.
    member
        .emit("edit-message", json!({"channelId": f.news, "messageId": f.seeded, "newText": "rewritten"}))
        .await;
    let (outcome, error) = member.event_one_of(&["edit-error", "message-edited"]).await;
    assert_eq!(outcome, "edit-error", "{error}");
    assert_eq!(error["code"], "announcement_staff_only", "{error}");
    assert_eq!(
        state.wdb.get_message_typed(&f.seeded).await.unwrap().unwrap().content,
        "old member post"
    );

    // Socket forum thread.
    member
        .emit("create-thread", json!({"parentChannelId": f.news, "name": "member thread"}))
        .await;
    let error = member.event("create-thread-error").await;
    assert!(error["error"].as_str().unwrap().contains(REFUSAL), "{error}");

    // REST forum thread.
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("/forum/{}/threads", f.news),
        &format!("Bearer {}", token(&state, f.member)),
        None,
        json!({"title": "member thread", "body": "member body"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a member started a forum thread: {body}");
    assert!(body.to_string().contains(REFUSAL), "{body}");

    // REST forum reply.
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("/forum/{}/threads/{}/posts", f.news, f.seeded_thread),
        &format!("Bearer {}", token(&state, f.member)),
        None,
        json!({"body": "member reply"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a member replied to a forum thread: {body}");
    assert!(body.to_string().contains(REFUSAL), "{body}");

    // REST edit of the member's own earlier forum post.
    let (status, body) = request(
        &app,
        Method::PUT,
        &format!("/forum/{}/threads/{}/posts/{}", f.news, f.seeded_thread, f.seeded_thread),
        &format!("Bearer {}", token(&state, f.member)),
        None,
        json!({"body": "rewritten member thread body"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a member edited a forum post: {body}");
    assert!(body.to_string().contains(REFUSAL), "{body}");

    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        watermark,
        "a refused announcement write reached the store"
    );

    // Twins: staff post there, and the member still posts in a Text channel.
    for staff in [f.moderator, f.admin, f.owner] {
        let (status, body) = post_message(&app, &state, staff, &f.news, "staff news").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &app,
            Method::POST,
            &format!("/forum/{}/threads/{}/posts", f.news, f.seeded_thread),
            &format!("Bearer {}", token(&state, staff)),
            None,
            json!({"body": "staff reply"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("/forum/{}/threads", f.news),
        &format!("Bearer {}", token(&state, f.moderator)),
        None,
        json!({"title": "moderator thread", "body": "moderator body"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mut moderator = Client::connect(&app, &token(&state, f.moderator)).await;
    moderator.join_channel(&f.news).await;
    moderator
        .emit("message", json!({"channelId": f.news, "clientMessageId": "s1", "text": "moderator news"}))
        .await;
    let (outcome, body) = moderator.event_one_of(&["message-error", "message-accepted"]).await;
    assert_eq!(outcome, "message-accepted", "{body}");
    let (status, body) = post_message(&app, &state, f.member, &f.general, "member chat").await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

#[tokio::test]
async fn a_bot_cannot_post_in_an_announcement_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let bot = state.wdb.create_user("news-bot", None, "registered-test-hash").await.unwrap();
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    let bot_credential = format!("Bot {bot_token}");
    let owner_credential = format!("Bearer {}", token(&state, f.owner));
    for channel in [&f.news, &f.general] {
        let (status, body) = request(
            &app,
            Method::POST,
            "/bot/channel-access",
            &owner_credential,
            Some(&claims_token(&state, f.owner, true)),
            json!({"botUserId": bot, "channelId": channel, "allow": true}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        state.bot_policy.set_unprompted(bot, channel, true).await.unwrap();
    }

    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, body) = request(
        &app,
        Method::POST,
        "/bot/send-message",
        &bot_credential,
        None,
        json!({"channel_id": f.news, "content": "bot news"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a bot posted in an announcement channel: {body}");
    assert!(body.to_string().contains(REFUSAL), "{body}");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), watermark);

    let (status, body) = request(
        &app,
        Method::POST,
        "/bot/send-message",
        &bot_credential,
        None,
        json!({"channel_id": f.general, "content": "bot chat"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
}
