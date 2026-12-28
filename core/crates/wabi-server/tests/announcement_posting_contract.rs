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

// ---- An AI the staff picked for one channel (owner, 28 December 2026) ----

async fn picked(app: &Router, state: &AppState, who: u64, channel: &str, method: Method, body: Value) -> (StatusCode, Value) {
    request(app, method, &format!("/server-center/announcement-ais/{channel}"), &format!("Bearer {}", token(state, who)), None, body).await
}

async fn bot_posts(app: &Router, credential: &str, channel: &str, text: &str) -> (StatusCode, Value) {
    request(app, Method::POST, "/bot/send-message", credential, None, json!({"channel_id": channel, "content": text})).await
}

#[tokio::test]
async fn an_ai_the_staff_picked_writes_posts_in_that_channel_and_nothing_else() {
    let dir = tempfile::tempdir().unwrap();
    let state = server_with_guests(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let (bot, key) = placed_bot(&app, &state, &f).await;
    let more = state.wdb.create_channel("more news", ChannelKind::Announcement, f.owner, false).await.unwrap();
    let other = state.wdb.create_user("other-bot", None, "registered-test-hash").await.unwrap();
    let (other_token, _) = state.bot_registry.create(other).await.unwrap();
    for (room, who) in [(&more, bot), (&more, f.member), (&f.news, other)] {
        state.wdb.add_channel_member(room, who, MemberRole::Member).await.unwrap();
    }

    // Nobody is picked at first, and the screen offers the AIs that are in the channel.
    let (status, list) = picked(&app, &state, f.admin, &f.news, Method::GET, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list["ais"], json!([{"id": bot, "name": "news-bot", "allowed": false}, {"id": other, "name": "other-bot", "allowed": false}]));
    assert!(bot_posts(&app, &key, &f.news, "too early").await.1.to_string().contains(REFUSAL));

    // Only the owner and admins see or change the list. An AI does neither, for itself or another.
    let give = json!({"add": [bot]});
    for who in [f.moderator, f.member] {
        for method in [Method::GET, Method::PUT] {
            assert_eq!(picked(&app, &state, who, &f.news, method, give.clone()).await.0, StatusCode::FORBIDDEN);
        }
    }
    let path = format!("/server-center/announcement-ais/{}", f.news);
    let guest = state.wdb.create_user("guest", None, "").await.unwrap();
    state.wdb.add_channel_member(&f.news, guest, MemberRole::Member).await.unwrap();
    for credential in [key.clone(), format!("Bot {other_token}"), format!("Bearer {}", guest_token(&state, guest)), String::new()] {
        for method in [Method::GET, Method::PUT] {
            let (status, said) = request(&app, method, &path, &credential, None, give.clone()).await;
            assert!([StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN].contains(&status), "{status} {said}");
        }
    }
    assert_eq!(bot_posts(&app, &key, &f.news, "still not").await.0, StatusCode::FORBIDDEN);

    // Only an AI that is in the channel, and only a channel of this kind.
    for wrong in [f.member, 987_654] {
        assert_eq!(picked(&app, &state, f.owner, &f.news, Method::PUT, json!({"add": [wrong]})).await.0, StatusCode::BAD_REQUEST);
    }
    assert_eq!(picked(&app, &state, f.owner, &more, Method::PUT, json!({"add": [other]})).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(picked(&app, &state, f.owner, &f.general, Method::PUT, give.clone()).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(picked(&app, &state, f.owner, "ch_none", Method::GET, json!(null)).await.0, StatusCode::NOT_FOUND);

    let (status, list) = picked(&app, &state, f.admin, &f.news, Method::PUT, give.clone()).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!((&list["ais"][0]["allowed"], &list["ais"][1]["allowed"]), (&json!(true), &json!(false)), "{list}");
    let (status, sent) = bot_posts(&app, &key, &f.news, "what is new").await;
    assert_eq!(status, StatusCode::OK, "{sent}");
    let post = state.wdb.get_message_typed(sent["messageId"].as_str().unwrap()).await.unwrap().unwrap();
    assert_eq!((post.author_user_id, post.content.as_str()), (bot, "what is new"));
    let shown = request(&app, Method::GET, &format!("/messages/{}", f.news), &format!("Bearer {}", token(&state, f.member)), None, json!(null)).await.1;
    let shown = shown["messages"].as_array().unwrap().iter().find(|message| message["id"] == sent["messageId"]).unwrap().clone();
    assert_eq!(shown["author_is_bot"], true, "marked as an AI: {shown}");

    // Not another AI, and not this one in another channel, although it may post there unprompted.
    state.bot_policy.set_unprompted(bot, &more, true).await.unwrap();
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    for (credential, room) in [(format!("Bot {other_token}"), &f.news), (key.clone(), &more)] {
        let (status, body) = bot_posts(&app, &credential, room, "me too").await;
        assert!(status == StatusCode::FORBIDDEN && body.to_string().contains(REFUSAL), "{body}");
    }
    // It has no rank: the message route, forum threads and every other write stay closed.
    let (status, body) = request(&app, Method::POST, "/messages", &key, None, json!({"channel_id": f.news, "content": "as a person"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let threads = format!("/forum/{}/threads", f.news);
    for (method, path, body) in [
        (Method::POST, threads.clone(), json!({"title": "t", "body": "b"})),
        (Method::POST, format!("{threads}/{}/posts", f.seeded_thread), json!({"body": "b"})),
        (Method::PUT, format!("{threads}/{0}/posts/{0}", f.seeded_thread), json!({"body": "b"})),
        (Method::DELETE, format!("{threads}/{0}/posts/{0}", f.seeded_thread), json!({})),
    ] {
        let (status, said) = request(&app, method, &path, &key, None, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {said}");
    }
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), watermark, "a refused write reached the store");
    let own = own_things(&state, &f.news, f.owner, f.member).await;
    for (name, status, body) in rest_writes(&app, &key, &f.news, &own).await {
        assert!(status == StatusCode::FORBIDDEN && body.to_string().contains(STAFF_ONLY), "{name}: {status} {body}");
    }
    assert_eq!(state.wdb.get_message_typed(&f.seeded).await.unwrap().unwrap().content, "old member post");

    // Members and guests post there as little as before.
    assert_eq!(post_message(&app, &state, f.member, &f.news, "member news").await.0, StatusCode::FORBIDDEN);
    let (status, _) = request(&app, Method::POST, "/messages", &format!("Bearer {}", guest_token(&state, guest)), None, json!({"channel_id": f.news, "content": "guest news"})).await;
    assert_ne!(status, StatusCode::OK);

    // Off the list, it is refused at once; a screen that did not know gives nothing back.
    let (status, list) = picked(&app, &state, f.owner, &f.news, Method::PUT, json!({"remove": [bot]})).await;
    assert_eq!((status, &list["ais"][0]["allowed"]), (StatusCode::OK, &json!(false)), "{list}");
    assert_eq!(picked(&app, &state, f.owner, &f.news, Method::PUT, json!({"add": [other]})).await.0, StatusCode::OK);
    let (status, body) = bot_posts(&app, &key, &f.news, "one more").await;
    assert!(status == StatusCode::FORBIDDEN && body.to_string().contains(REFUSAL), "{body}");

    // Who allowed and who stopped it is in its log.
    let log = state.bot_policy.read_audit(bot, 100).await.unwrap();
    for (event, actor) in [("announcements_allowed", f.admin), ("announcements_removed", f.owner)] {
        let found: Vec<_> = log.iter().filter(|entry| entry["event"] == event).collect();
        assert!(found.len() == 1 && found[0]["actorUserId"] == actor && found[0]["channelId"] == f.news.as_str(), "{event}: {found:?}");
    }
}

/// The permission belongs to this key, in this channel, while the AI is in it.
#[tokio::test]
async fn a_picked_ai_loses_its_place_with_its_key_and_with_the_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let (bot, key) = placed_bot(&app, &state, &f).await;
    let pick = || picked(&app, &state, f.owner, &f.news, Method::PUT, json!({"add": [bot]}));
    let owner = async |path: &str, body: Value| {
        let (status, said) = request(&app, Method::POST, path, &format!("Bearer {}", token(&state, f.owner)), Some(&claims_token(&state, f.owner, true)), body).await;
        assert_eq!(status, StatusCode::OK, "{path}: {said}");
        said
    };
    let refused = async |key: &str| {
        let (status, said) = bot_posts(&app, key, &f.news, "news").await;
        assert!(status == StatusCode::FORBIDDEN && said.to_string().contains(REFUSAL), "{said}");
    };
    assert_eq!(pick().await.0, StatusCode::OK);
    assert_eq!(bot_posts(&app, &key, &f.news, "news").await.0, StatusCode::OK);

    // A new key.
    let key = format!("Bot {}", owner("/bot/rotate", json!({"botUserId": bot})).await["botToken"].as_str().unwrap());
    refused(&key).await;
    let list = picked(&app, &state, f.owner, &f.news, Method::GET, json!(null)).await.1;
    assert_eq!(list["ais"][0]["allowed"], false, "{list}");
    assert_eq!(pick().await.0, StatusCode::OK);
    assert_eq!(bot_posts(&app, &key, &f.news, "news").await.0, StatusCode::OK);

    // Out of the channel and in again.
    for allow in [false, true] {
        owner("/bot/channel-access", json!({"botUserId": bot, "channelId": f.news, "allow": allow})).await;
    }
    refused(&key).await;
    assert_eq!(pick().await.0, StatusCode::OK);

    // The list also holds after a restart, and an unreadable one lets nobody post.
    let file = dir.path().join("server_center.json");
    let saved = std::fs::read(&file).unwrap();
    let stored: Value = serde_json::from_slice(&saved).unwrap();
    assert_eq!(stored["announcementAis"][&f.news][0]["botUserId"], bot, "{stored}");
    std::fs::write(&file, b"{ damaged").unwrap();
    let (status, _) = bot_posts(&app, &key, &f.news, "news").await;
    assert_ne!(status, StatusCode::OK);
    let mut twice = stored.clone();
    let entry = twice["announcementAis"][&f.news][0].clone();
    twice["announcementAis"][&f.news].as_array_mut().unwrap().push(entry);
    std::fs::write(&file, serde_json::to_vec(&twice).unwrap()).unwrap();
    assert_ne!(bot_posts(&app, &key, &f.news, "news").await.0, StatusCode::OK);
    std::fs::write(&file, &saved).unwrap();
    assert_eq!(bot_posts(&app, &key, &f.news, "news").await.0, StatusCode::OK);

    // Switched off: the key is no key any more, and the AI is not offered.
    owner("/bot/disable", json!({"botUserId": bot})).await;
    assert_eq!(bot_posts(&app, &key, &f.news, "news").await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(picked(&app, &state, f.owner, &f.news, Method::GET, json!(null)).await.1["ais"], json!([]));
    assert_eq!(pick().await.0, StatusCode::BAD_REQUEST);

    // The list of a deleted channel goes with it.
    let (status, said) = request(&app, Method::DELETE, &format!("/channels/{}", f.news), &format!("Bearer {}", token(&state, f.owner)), None, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{said}");
    let stored: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(stored["announcementAis"], json!({}), "{stored}");
}

/// Being picked opens the channel. Whatever else stops a bot still does.
#[tokio::test]
async fn every_other_rule_still_holds_for_a_picked_ai() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let (bot, key) = placed_bot(&app, &state, &f).await;
    let owner = format!("Bearer {}", token(&state, f.owner));
    let proof = claims_token(&state, f.owner, true);
    let set = async |method: Method, path: &str, body: Value| {
        let (status, said) = request(&app, method, path, &owner, Some(&proof), body).await;
        assert_eq!(status, StatusCode::OK, "{path}: {said}");
    };
    let posts = async |text: &str| bot_posts(&app, &key, &f.news, text).await;
    assert_eq!(picked(&app, &state, f.owner, &f.news, Method::PUT, json!({"add": [bot]})).await.0, StatusCode::OK);

    // A timeout in this channel.
    let list = state.get_blacklist().await.unwrap();
    let later = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 600;
    list.restrict_channel(&f.news, bot as i64, "cool off", Some(later)).await.unwrap();
    assert_eq!(posts("news").await.0, StatusCode::FORBIDDEN);
    list.remove_channel_restriction(&f.news, bot as i64, true).await.unwrap();
    assert_eq!(posts("news").await.0, StatusCode::OK);

    // The owner's pause of all bots.
    set(Method::POST, "/admin/policies/bots_paused", json!({"paused": true})).await;
    assert_ne!(posts("news").await.0, StatusCode::OK);
    set(Method::POST, "/admin/policies/bots_paused", json!({"paused": false})).await;

    // Nobody calls it here, so its posts count for the limit outside conversations.
    set(Method::POST, "/admin/policies/bot_surface_limits", json!({"forumWaitAfter": 10, "writesPerMinutePerRoom": 2})).await;
    state.bot_write_budget.pass_a_minute_for_tests();
    for wanted in [StatusCode::OK, StatusCode::OK, StatusCode::TOO_MANY_REQUESTS] {
        let (status, said) = posts("news").await;
        assert_eq!(status, wanted, "{said}");
    }
    state.bot_write_budget.pass_a_minute_for_tests();
    assert_eq!(posts("news").await.0, StatusCode::OK);

    // A room that keeps nothing takes no stored post.
    state.channel_auto_delete_label.write().await.insert(f.news.clone(), "live".into());
    assert_eq!(posts("news").await.0, StatusCode::BAD_REQUEST);
    state.channel_auto_delete_label.write().await.remove(&f.news);

    // A message it names must be one of this channel, called or not.
    state.bot_write_budget.pass_a_minute_for_tests();
    let elsewhere = state.wdb.send_message(&f.general, f.owner, "hello", false, &[]).await.unwrap();
    let (status, _) = request(&app, Method::POST, "/bot/send-message", &key, None, json!({"channel_id": f.news, "content": "news", "replyTo": elsewhere})).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Pictures come only over a connection: a field in the request is no way in.
    let (status, sent) = request(&app, Method::POST, "/bot/send-message", &key, None,
        json!({"channel_id": f.news, "content": "news", "pictures": [{"uploadId": "a", "uploadToken": "b"}], "files": [{"fileUrl": "/uploads/a.png"}]})).await;
    assert_eq!(status, StatusCode::OK, "{sent}");
    assert!(state.wdb.get_message_typed(sent["messageId"].as_str().unwrap()).await.unwrap().unwrap().files.is_empty());

    // A human space takes no post, and the AI is out of it.
    set(Method::PUT, &format!("/server-center/ai-spaces/{}", f.news), json!({"mode": "human"})).await;
    assert_ne!(posts("news").await.0, StatusCode::OK);
}

// ---- Every other way to add or change content (22 December 2026) ----

/// `server`, with guest access saved as open so a guest account can act.
async fn server_with_guests(path: &Path) -> Arc<AppState> {
    std::fs::write(
        path.join("admin_policies.json"),
        r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#,
    )
    .unwrap();
    server(path).await
}

fn guest_token(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("guest-{uid}"),
            is_guest: true,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

/// A bot let into both rooms by the owner, as a person would do it.
async fn placed_bot(app: &Router, state: &AppState, f: &Fixture) -> (u64, String) {
    let bot = state.wdb.create_user("news-bot", None, "registered-test-hash").await.unwrap();
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    for channel in [&f.news, &f.general] {
        let (status, body) = request(
            app,
            Method::POST,
            "/bot/channel-access",
            &format!("Bearer {}", token(state, f.owner)),
            Some(&claims_token(state, f.owner, true)),
            json!({"botUserId": bot, "channelId": channel, "allow": true}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    (bot, format!("Bot {bot_token}"))
}

async fn upload_board_file(app: &Router, credential: &str, channel: &str, route: &str, name: &str) -> (StatusCode, Value) {
    let boundary = "wabi-boundary";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: application/octet-stream\r\n\r\nupload-canary\r\n--{boundary}--\r\n"
    );
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/whiteboard/boards/channel%3A{channel}/{route}"))
                .header("authorization", credential)
                .header("content-type", format!("multipart/form-data; boundary={boundary}"))
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
}

/// The things `actor` already has in `channel`: what they made before the
/// room was an Announcement channel, or before they lost a staff role.
struct Own {
    work: String,
    album: String,
    item: String,
    incident: String,
    page: String,
    page_saved_at: i64,
    thread: String,
    reply: String,
}

async fn own_things(state: &AppState, channel: &str, actor: u64, other: u64) -> Own {
    let w = &state.wdb;
    let work = w.upload_gallery_work(channel, "old work", "", "/uploads/old.png", "image/png", "art", false, actor).await.unwrap();
    let album = w.create_album("channel", channel, "old album", actor).await.unwrap();
    let item = w.add_item(&album, "/uploads/old.png", "old.png", None, None, None, actor).await.unwrap();
    let incident = w.create_incident(channel, "old incident", "", "low", actor).await.unwrap();
    let page = w.create_wiki_page(channel, "old page", "old", actor, "", "", 0).await.unwrap();
    let page_saved_at = w.get_wiki_page(channel, &page).await.unwrap().unwrap().updated_at_micros;
    let thread = w.create_forum_thread(channel, "a question", actor, Some("question"), None, None).await.unwrap();
    let reply = w.create_forum_post(channel, &thread, "an answer", other, None).await.unwrap();
    Own { work, album, item, incident, page, page_saved_at, thread, reply }
}

/// Every REST way to add or change content in a room, other than messages and
/// forum text. Each row is (name, status, body).
async fn rest_writes(app: &Router, credential: &str, channel: &str, own: &Own) -> Vec<(&'static str, StatusCode, Value)> {
    let mut out = vec![];
    let board = format!("channel%3A{channel}");
    // A save carries on from the version the board has now.
    let saved = request(app, Method::GET, &format!("/whiteboard/boards/{board}/document"), credential, None, json!({})).await.1;
    let version = saved["version"].as_u64().unwrap_or(0);
    let calls: Vec<(&'static str, Method, String, Value)> = vec![
        ("upload", Method::POST, "/upload/resumable/init".into(),
            json!({"fileName": "a.png", "fileSize": 4, "mimeType": "image/png", "channelId": channel})),
        ("gallery work", Method::POST, format!("/gallery/{channel}/works"),
            json!({"title": "w", "caption": "", "attachmentUrl": "/uploads/a.png", "mimeType": "image/png", "category": "art", "isWip": false})),
        ("gallery edit", Method::PUT, format!("/gallery/{channel}/works/{}", own.work),
            json!({"title": "changed", "caption": "changed", "category": "art", "isWip": false})),
        ("gallery feedback", Method::POST, format!("/gallery/{channel}/works/{}/feedback", own.work),
            json!({"comment": "c", "xPercent": 1.0, "yPercent": 1.0})),
        ("album", Method::POST, "/albums".into(),
            json!({"scopeType": "channel", "scopeId": channel, "name": "a"})),
        ("album item", Method::POST, format!("/albums/{}/items", own.album),
            json!({"attachmentUrl": "/uploads/a.png", "attachmentName": "a.png"})),
        ("incident", Method::POST, format!("/incidents/{channel}"),
            json!({"title": "i", "description": "", "severity": "low"})),
        ("incident edit", Method::PUT, format!("/incidents/{channel}/{}", own.incident),
            json!({"title": "changed"})),
        ("incident resolve", Method::POST, format!("/incidents/{channel}/{}/resolve", own.incident), json!({})),
        ("wiki page", Method::POST, format!("/wiki/{channel}/pages"), json!({"title": "p", "body": "b"})),
        ("wiki edit", Method::PUT, format!("/wiki/{channel}/pages/{}", own.page), json!({"title": "p2", "body": "b2", "expectedUpdatedAtMicros": own.page_saved_at})),
        ("forum vote", Method::POST, format!("/forum/{channel}/threads/{}/posts/{}/vote", own.thread, own.reply),
            json!({"direction": "up"})),
        ("forum solution", Method::POST, format!("/forum/{channel}/threads/{}/posts/{}/solution", own.thread, own.reply), json!({})),
        ("whiteboard", Method::PUT, format!("/whiteboard/boards/{board}/document"), json!({"version": version, "elements": []})),
    ];
    for (name, method, path, body) in calls {
        let (status, body) = request(app, method, &path, credential, None, body).await;
        out.push((name, status, body));
    }
    let (status, body) = upload_board_file(app, credential, channel, "images", "a.png").await;
    out.push(("whiteboard image", status, body));
    let (status, body) = upload_board_file(app, credential, channel, "fonts", "a.woff2").await;
    out.push(("whiteboard font", status, body));
    out
}

const STAFF_ONLY: &str = "Only moderators and above";

#[tokio::test]
async fn only_staff_add_or_change_content_in_an_announcement_channel_by_rest() {
    let dir = tempfile::tempdir().unwrap();
    let state = server_with_guests(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let guest = state.wdb.create_user("visitor", None, "").await.unwrap();
    for channel in [&f.news, &f.general] {
        state.wdb.add_channel_member(channel, guest, MemberRole::Member).await.unwrap();
    }
    let (bot, bot_credential) = placed_bot(&app, &state, &f).await;
    let bearer = |uid| format!("Bearer {}", token(&state, uid));

    let mut open = vec![];
    for (who, uid, credential) in [
        ("member", f.member, bearer(f.member)),
        ("guest", guest, format!("Bearer {}", guest_token(&state, guest))),
        ("bot", bot, bot_credential.clone()),
    ] {
        let own = own_things(&state, &f.news, uid, f.moderator).await;
        let watermark = state.wdb.engine().projection_state().applied_commit_seq();
        for (name, status, body) in rest_writes(&app, &credential, &f.news, &own).await {
            if status.is_success() {
                open.push(format!("{who}: {name}"));
            } else {
                assert_eq!(status, StatusCode::FORBIDDEN, "{who}: {name}: {body}");
                assert!(who != "member" || body.to_string().contains(STAFF_ONLY), "{who}: {name}: {body}");
            }
        }
        if open.is_empty() {
            assert_eq!(
                state.wdb.engine().projection_state().applied_commit_seq(), watermark,
                "{who}: a refused write reached the store"
            );
        }
    }
    assert!(open.is_empty(), "written into an announcement channel: {open:?}");

    // Twins: staff do all of it there, and the member does it in a Text room.
    for (who, uid, channel) in [
        ("moderator", f.moderator, &f.news),
        ("admin", f.admin, &f.news),
        ("owner", f.owner, &f.news),
        ("member", f.member, &f.general),
    ] {
        let other = if uid == f.owner { f.member } else { f.owner };
        let own = own_things(&state, channel, uid, other).await;
        for (name, status, body) in rest_writes(&app, &bearer(uid), channel, &own).await {
            assert!(status.is_success(), "{who}: {name}: {status} {body}");
        }
    }
}

#[tokio::test]
async fn a_member_reads_reacts_and_removes_their_own_things_in_an_announcement_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let own = own_things(&state, &f.news, f.member, f.moderator).await;
    let feedback = state.wdb.add_gallery_feedback(&f.news, &own.work, "mine", 1.0, 1.0, f.member).await.unwrap();
    let credential = format!("Bearer {}", token(&state, f.member));
    let c = &f.news;

    for path in [
        format!("/wiki/{c}/pages"),
        format!("/gallery/{c}/works"),
        format!("/incidents/{c}"),
        format!("/forum/{c}/threads"),
        format!("/albums/{}", own.album),
        format!("/whiteboard/boards/channel%3A{c}/document"),
    ] {
        let (status, body) = request(&app, Method::GET, &path, &credential, None, json!({})).await;
        assert_ne!(status, StatusCode::FORBIDDEN, "{path}: {body}");
    }

    let post = state.wdb.send_message(c, f.moderator, "staff news", false, &[]).await.unwrap();
    let mut member = Client::connect(&app, &token(&state, f.member)).await;
    member.join_channel(c).await;
    member.emit("add-emoji-reaction", json!({"channelId": c, "messageId": post, "emojiId": "1F44D"})).await;
    let (outcome, body) = member.event_one_of(&["reaction-error", "emoji-reaction-added"]).await;
    assert_eq!(outcome, "emoji-reaction-added", "{body}");
    member.emit("delete-message", json!({"channelId": c, "messageId": f.seeded})).await;
    let (outcome, body) = member.event_one_of(&["delete-error", "message-deleted"]).await;
    assert_eq!(outcome, "message-deleted", "{body}");

    for path in [
        format!("/wiki/{c}/pages/{}?expectedUpdatedAtMicros={}", own.page, own.page_saved_at),
        format!("/gallery/{c}/works/{}/feedback/{feedback}", own.work),
        format!("/gallery/{c}/works/{}", own.work),
        format!("/albums/{}/items/{}", own.album, own.item),
        format!("/albums/{}", own.album),
        format!("/forum/{c}/threads/{}/posts/{}", own.thread, own.thread),
    ] {
        let (status, body) = request(&app, Method::DELETE, &path, &credential, None, json!({})).await;
        assert!(status.is_success(), "{path}: {status} {body}");
    }
}

/// No route changes a channel's kind today; this stores the row as if one did.
async fn turn_into_announcement(state: &AppState, channel: &str) {
    let mut row = state.wdb.get_channel(channel).await.unwrap().unwrap();
    row.channel_kind = ChannelKind::Announcement;
    wabidb::projections::channels::insert_raw_for_tests(
        &state.wdb.engine().projection_state(),
        channel,
        &serde_json::to_vec(&row).unwrap(),
    );
}

#[tokio::test]
async fn drawing_and_an_upload_stop_when_the_room_becomes_an_announcement_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let board = format!("channel:{}", f.general);
    state
        .wdb
        .put_whiteboard_doc(&board, r#"{"version":0,"elements":[{"id":"e","type":"rect","x":0}]}"#)
        .await
        .unwrap();
    let mut member = Client::connect(&app, &token(&state, f.member)).await;
    member.join_channel(&f.general).await;
    let mut moderator = Client::connect(&app, &token(&state, f.moderator)).await;
    moderator.join_channel(&f.general).await;
    for client in [&member, &moderator] {
        client.emit("whiteboard:join", json!({"boardId": board})).await;
    }
    let patch = |id: &str| json!({"boardId": board, "patch": {"op": "update", "id": "e", "changes": {"x": 5}, "patchId": id}});
    member.emit("whiteboard:patch", patch("before")).await;
    let (outcome, body) = member.event_one_of(&["whiteboard:ack", "whiteboard:error"]).await;
    assert_eq!(outcome, "whiteboard:ack", "{body}");
    let credential = format!("Bearer {}", token(&state, f.member));
    let (status, upload) = request(
        &app, Method::POST, "/upload/resumable/init", &credential, None,
        json!({"fileName": "a.txt", "fileSize": 0, "mimeType": "text/plain", "channelId": f.general}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{upload}");

    turn_into_announcement(&state, &f.general).await;

    member.emit("whiteboard:patch", patch("after")).await;
    let (outcome, body) = member.event_one_of(&["whiteboard:ack", "whiteboard:error"]).await;
    assert_eq!(outcome, "whiteboard:error", "a member went on drawing: {body}");
    assert_eq!(body["code"], "ANNOUNCEMENT_STAFF_ONLY", "{body}");
    assert_eq!(body["message"], "Only moderators and above can draw in announcement channels", "{body}");
    member
        .emit("whiteboard:snapshot", json!({"boardId": board, "document": {"version": 0, "elements": []}}))
        .await;
    let body = member.event("whiteboard:error").await;
    assert_eq!(body["code"], "ANNOUNCEMENT_STAFF_ONLY", "{body}");
    let (status, body) = request(
        &app, Method::POST, "/upload/resumable/complete", &credential, None,
        json!({"uploadId": upload["uploadId"], "uploadToken": upload["uploadToken"]}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(body.to_string().contains(STAFF_ONLY), "{body}");

    // A moderator goes on drawing, and got nothing of what was refused.
    moderator.emit("whiteboard:patch", patch("staff")).await;
    let (outcome, body) = moderator.event_one_of(&["whiteboard:ack", "whiteboard:error"]).await;
    assert_eq!(outcome, "whiteboard:ack", "{body}");
    assert!(!json!(moderator.events).to_string().contains("\"after\""), "{:?}", moderator.events);
}

#[tokio::test]
async fn a_member_starts_no_game_in_an_announcement_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    state.set_addon_enabled("game-sync", true).await.unwrap();
    let app = router(&state);
    let mut member = Client::connect(&app, &token(&state, f.member)).await;
    member.emit("game:create", json!({"channelId": f.news, "size": 9})).await;
    let (outcome, body) = member.event_one_of(&["game:error", "game:state"]).await;
    assert_eq!(outcome, "game:error", "a member started a game: {body}");
    assert!(body["error"].as_str().unwrap().contains(STAFF_ONLY), "{body}");
    let mut moderator = Client::connect(&app, &token(&state, f.moderator)).await;
    moderator.emit("game:create", json!({"channelId": f.news, "size": 9})).await;
    let (outcome, body) = moderator.event_one_of(&["game:error", "game:state"]).await;
    assert_eq!(outcome, "game:state", "{body}");
    member.emit("game:claim", json!({"channelId": f.news})).await;
    let body = member.event("game:error").await;
    assert!(body["error"].as_str().unwrap().contains(STAFF_ONLY), "{body}");
    member.emit("game:create", json!({"channelId": f.general, "size": 9})).await;
    let (outcome, body) = member.event_one_of(&["game:error", "game:state"]).await;
    assert_eq!(outcome, "game:state", "{body}");
}

fn deck() -> (String, String) {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use yrs::{Doc, Map, OffsetKind, Options, ReadTxn, StateVector, Text, Transact};
    let mut options = Options::default();
    options.offset_kind = OffsetKind::Utf16;
    let doc = Doc::with_options(options);
    let title = doc.get_or_insert_text("title");
    doc.get_or_insert_text("body");
    let data = doc.get_or_insert_map("data");
    let slide = uuid::Uuid::new_v4().to_string();
    {
        let mut tx = doc.transact_mut();
        title.insert(&mut tx, 0, "Town hall");
        data.insert(&mut tx, "schema", yrs::Any::from_json("1").unwrap());
        let slides = json!({slide.clone(): {"title": "Agenda", "body": "Visible", "position": 0}});
        data.insert(&mut tx, "slides", yrs::Any::from_json(&slides.to_string()).unwrap());
    }
    let update = STANDARD.encode(doc.transact().encode_state_as_update_v1(&StateVector::default()));
    (slide, update)
}

#[tokio::test]
async fn a_member_shares_edits_comments_and_presents_nothing_in_an_announcement_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let bearer = |uid| format!("Bearer {}", token(&state, uid));
    let (owner, moderator, member) = (bearer(f.owner), bearer(f.moderator), bearer(f.member));
    let (status, body) = request(
        &app, Method::PUT, "/workspace/capabilities", &owner, None, json!({"sheets": true, "present": true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let post = |path: String, credential: String, body: Value| {
        let app = app.clone();
        async move { request(&app, Method::POST, &path, &credential, None, body).await }
    };
    let refused = |what: &str, (status, body): (StatusCode, Value)| {
        assert_eq!(status, StatusCode::FORBIDDEN, "{what}: {body}");
        assert!(body.to_string().contains(STAFF_ONLY), "{what}: {body}");
    };
    // One deck of the moderator and one of the member, each with the slide id.
    let mut decks = vec![];
    for credential in [&moderator, &member] {
        let (slide, update) = deck();
        let id = uuid::Uuid::new_v4().to_string();
        let (status, made) = post(
            "/workspace/artifacts".into(), credential.clone(),
            json!({"id": id, "kind": "present", "format": "native", "mode": "live", "update": update}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{made}");
        decks.push((id, slide, update));
    }
    let share = |revision: u64, channel: Option<&str>| {
        json!({"expectedRevision": revision, "grants": {}, "channelId": channel, "channelRole": "editor", "mode": "live"})
    };
    let access = |id: &str| format!("/workspace/artifacts/{id}/access");
    refused("publish", post(access(&decks[1].0), member.clone(), share(1, Some(&f.news))).await);
    let (status, body) = post(access(&decks[0].0), moderator.clone(), share(1, Some(&f.news))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let review = || json!({"action": "add", "id": uuid::Uuid::new_v4().to_string(), "kind": "comment", "body": "hello"});
    let reviews = |id: &str| format!("/workspace/artifacts/{id}/reviews");
    let sync = |deck: &(String, String, String)| json!({"vector": "", "update": deck.2, "generation": 1});
    refused("comment", post(reviews(&decks[0].0), member.clone(), review()).await);
    refused("edit", post(format!("/workspace/artifacts/{}/sync", decks[0].0), member.clone(), sync(&decks[0])).await);
    let (status, body) =
        post(format!("/workspace/artifacts/{}/sync", decks[0].0), member.clone(), json!({"vector": ""})).await;
    assert_eq!(status, StatusCode::OK, "reading stays open: {body}");
    let start = |id: &str, deck: &str, channel: &str| json!({"id": id, "artifactId": deck, "channelId": channel, "sourceSequence": 1});
    let session = uuid::Uuid::new_v4().to_string();
    refused("present", post("/workspace/presentations".into(), member.clone(), start(&session, &decks[1].0, &f.news)).await);
    let (status, body) =
        post("/workspace/presentations".into(), moderator.clone(), start(&session, &decks[0].0, &f.news)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let question = |slide: &str| json!({"action": "add", "id": uuid::Uuid::new_v4().to_string(), "slideId": slide, "body": "why?"});
    let questions = format!("/workspace/presentations/{session}/questions");
    refused("question", post(questions.clone(), member.clone(), question(&decks[0].1)).await);
    let (status, body) =
        request(&app, Method::GET, &format!("/workspace/presentations/{session}"), &member, None, json!({})).await;
    assert_eq!(status, StatusCode::OK, "watching stays open: {body}");
    let (status, body) = post(questions, moderator.clone(), question(&decks[0].1)).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // The same member shares, comments, presents and asks in a Text room.
    let (status, body) = post(access(&decks[1].0), member.clone(), share(1, Some(&f.general))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = post(reviews(&decks[1].0), member.clone(), review()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let session = uuid::Uuid::new_v4().to_string();
    let (status, body) =
        post("/workspace/presentations".into(), member.clone(), start(&session, &decks[1].0, &f.general)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let control = |action: &str, state: &AppState| {
        let row = state.wdb.workspace_get(&format!("session:{session}")).unwrap().unwrap().value;
        json!({"action": action, "generation": row["controllerGeneration"], "sequence": row["sequence"]})
    };
    let path = format!("/workspace/presentations/{session}");
    let (status, body) = post(path.clone(), member.clone(), control("blank", &state)).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // The room becomes an Announcement channel under the running show. The
    // member no longer steers it or points in it, but ends it and takes their
    // deck out of the room.
    turn_into_announcement(&state, &f.general).await;
    refused("control", post(path.clone(), member.clone(), control("blank", &state)).await);
    let beat = json!({"generation": 1, "pointer": {"slideId": decks[1].1, "x": 0.5, "y": 0.5}});
    refused("pointer", post(format!("{path}/heartbeat"), member.clone(), beat).await);
    let (status, body) = post(path, member.clone(), control("end", &state)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = post(access(&decks[1].0), member.clone(), share(2, None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

/// A CAD review is a board of its own, drawn over the socket only.
#[tokio::test]
async fn a_member_marks_up_no_cad_review_in_an_announcement_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let mut member = Client::connect(&app, &token(&state, f.member)).await;
    let mut moderator = Client::connect(&app, &token(&state, f.moderator)).await;
    for (channel, open) in [(&f.news, false), (&f.general, true)] {
        let board = format!("cad-review:{channel}:asset-1");
        let snapshot = |version: u64| json!({"boardId": board, "document": {"version": version, "elements": []}});
        for client in [&member, &moderator] {
            client.emit("whiteboard:join", json!({"boardId": board})).await;
        }
        member.emit("whiteboard:snapshot", snapshot(0)).await;
        let (outcome, body) = member.event_one_of(&["whiteboard:ack", "whiteboard:error"]).await;
        if open {
            assert_eq!(outcome, "whiteboard:ack", "{body}");
        } else {
            assert_eq!(body["code"], "ANNOUNCEMENT_STAFF_ONLY", "{body}");
            assert!(state.wdb.get_whiteboard_doc(&board).await.unwrap().is_none());
            moderator.emit("whiteboard:snapshot", snapshot(0)).await;
            let (outcome, body) = moderator.event_one_of(&["whiteboard:ack", "whiteboard:error"]).await;
            assert_eq!(outcome, "whiteboard:ack", "{body}");
        }
    }
}

/// Told before they start, and by a file label too.
#[tokio::test]
async fn a_member_is_told_the_board_is_read_only_and_labels_no_file_with_the_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    for (uid, channel, may) in [
        (f.member, &f.news, false), (f.moderator, &f.news, true), (f.owner, &f.news, true), (f.member, &f.general, true),
    ] {
        let mut client = Client::connect(&app, &token(&state, uid)).await;
        client.emit("whiteboard:join", json!({"boardId": format!("channel:{channel}")})).await;
        let joined = client.event("whiteboard:joined").await;
        assert_eq!(joined["capability"], json!({"read": true, "write": may}), "{uid} {channel}");
        let (status, body) = request(
            &app, Method::POST, &format!("/blobs/upload?channelId={channel}"),
            &format!("Bearer {}", token(&state, uid)), None, json!({"canary": uid}),
        )
        .await;
        assert_eq!(status.is_success(), may, "{uid} {channel}: {status} {body}");
    }
}

/// Rooms keep their other rules: a timeout and an AI-closed room answer first,
/// and the admins-on-admins switch changes nothing here.
#[tokio::test]
async fn a_timeout_still_stops_staff_in_an_announcement_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let f = seed(&state).await;
    let app = router(&state);
    let page = json!({"title": "p", "body": "b"});
    let path = format!("/wiki/{}/pages", f.news);
    let bearer = |uid| format!("Bearer {}", token(&state, uid));
    std::fs::write(dir.path().join("admin_policies.json"), r#"{"staff_peer_actions":{"enabled":true}}"#).unwrap();
    let (status, body) = request(&app, Method::POST, &path, &bearer(f.member), None, page.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, body) = request(&app, Method::POST, &path, &bearer(f.moderator), None, page.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&f.news, f.moderator as i64, "test", Some(4_102_444_800))
        .await
        .unwrap();
    let (status, body) = request(&app, Method::POST, &path, &bearer(f.moderator), None, page).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(body.to_string().contains("timed out"), "{body}");
}

/// The announcement step never reads the bot list while a bot's own request
/// holds it (564a1ad and 2edcfc5 built this; this keeps it).
#[test]
fn a_held_bot_credential_answers_the_announcement_step_without_a_rank_read() {
    let source = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/src/channel_access.rs")).unwrap();
    let body = source.split("async fn announcement_poster(").nth(1).unwrap().split("\n}\n").next().unwrap();
    let shortcut = body.find("if holds_bot_credential").expect("the shortcut is gone");
    assert!(shortcut < body.find("staff_rank(").unwrap());
    let body = source.split("pub async fn require_contribution(").nth(1).expect("require_contribution");
    assert!(body.split("\n}\n").next().unwrap().contains("caller_is_bot, channel.channel_kind"));
}
