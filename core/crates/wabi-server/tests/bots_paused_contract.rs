//! What the owner's `bots_paused` switch stops: every request with a valid bot
//! key, whatever the route, and nothing a person does. All accounts, keys and
//! files are fixtures.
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
    auth_extractor::{JwtClaims, BOTS_PAUSED_MESSAGE},
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

const PAUSE: &str = "/admin/policies/bots_paused";

fn config(path: &Path) -> ServerConfig {
    ServerConfig {
    host: "127.0.0.1".into(),
    port: 0,
    data_dir: path.to_string_lossy().into_owned(),
    uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
    jwt_secret: "bots-paused-contract-only".into(),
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

async fn send(
    app: &Router,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path);
    if !headers.iter().any(|(name, _)| *name == "content-type") {
        request = request.header("content-type", "application/json");
    }
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = app.clone().oneshot(request.body(Body::from(body)).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({ "body": String::from_utf8_lossy(&bytes) }));
    (status, value)
}

async fn call(app: &Router, method: Method, path: &str, credential: &str, body: Value) -> (StatusCode, Value) {
    send(app, method, path, &[("authorization", credential)], body.to_string().into_bytes()).await
}

struct Fixture {
    dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: u64,
    member: u64,
    bot: u64,
    bot_key: String,
    text: String,
    planning: String,
    wiki: String,
}

impl Fixture {
    async fn new() -> Self {
        let dir = tempfile::TempDir::new().unwrap();
        let state = server(dir.path()).await;
        state.set_addon_enabled("project-workers", true).await.unwrap();
        let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
        let member = state.wdb.create_user("member", None, "registered-test-hash").await.unwrap();
        let bot = state.wdb.create_user("helperbot", Some("helperbot"), "dummy-bot-hash").await.unwrap();
        state.wdb.claim_owner(owner).await.unwrap();
        *state.owner_user_id.write().await = Some(owner as i64);
        let (key, _) = state.bot_registry.create(bot).await.unwrap();
        let mut rooms = Vec::new();
        for (name, kind) in [("text", ChannelKind::Text), ("project", ChannelKind::Planning), ("wiki", ChannelKind::Wiki)] {
            let room = state.wdb.create_channel(name, kind, owner, false).await.unwrap();
            for uid in [member, bot] {
                state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
            }
            rooms.push(room);
        }
        let app = create_api_router(state.clone()).with_state(state.clone());
        let [text, planning, wiki] = <[String; 3]>::try_from(rooms).unwrap();
        Self { dir, state, app, owner, member, bot, bot_key: format!("Bot {key}"), text, planning, wiki }
    }

    fn bearer(&self, uid: u64) -> String {
        format!("Bearer {}", token(&self.state, uid, &uuid::Uuid::new_v4().to_string(), false))
    }

    fn stepup(&self) -> String {
        token(&self.state, self.owner, &uuid::Uuid::new_v4().to_string(), true)
    }

    /// The owner's press, as the app sends it: no password to pause, a fresh
    /// one to resume.
    async fn set_paused(&self, paused: bool) -> Value {
        let (bearer, stepup) = (self.bearer(self.owner), self.stepup());
        let mut headers = vec![("authorization", bearer.as_str())];
        if !paused {
            headers.push(("x-stepup-token", stepup.as_str()));
        }
        let body = json!({ "paused": paused }).to_string().into_bytes();
        let (status, reply) = send(&self.app, Method::POST, PAUSE, &headers, body).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        reply
    }

    async fn bot(&self, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        call(&self.app, method, path, &self.bot_key, body).await
    }

    async fn owner_bot(&self, path: &str, body: Value) -> (StatusCode, Value) {
        let (bearer, stepup) = (self.bearer(self.owner), self.stepup());
        send(
            &self.app, Method::POST, path,
            &[("authorization", &bearer), ("x-stepup-token", &stepup)],
            body.to_string().into_bytes(),
        ).await
    }
}

fn assert_paused(what: &str, (status, reply): (StatusCode, Value)) {
    assert_eq!(status, StatusCode::FORBIDDEN, "{what}: {reply}");
    assert_eq!(reply["error"], BOTS_PAUSED_MESSAGE, "{what}");
}

#[tokio::test]
async fn every_request_with_a_bot_key_is_refused_and_no_person_is() {
    let s = Fixture::new().await;
    let read = format!("/messages/{}", s.text);
    let wiki = format!("/wiki/{}/pages", s.wiki);
    for path in [read.as_str(), wiki.as_str(), "/bot/rooms"] {
        let (status, reply) = s.bot(Method::GET, path, json!({})).await;
        assert_eq!(status, StatusCode::OK, "running, {path}: {reply}");
    }
    // A post that would be allowed: a member calls the bot by name.
    let trigger = s.state.wdb.send_message(&s.text, s.member, "@helperbot hello", false, &[]).await.unwrap();
    let post = json!({ "channel_id": s.text, "content": "answer", "replyTo": trigger });

    s.set_paused(true).await;
    let worker = json!({ "workerId": uuid::Uuid::new_v4(), "name": "Computer", "harness": "api_worker", "provider": "test", "model": "test" });
    let hash = "0".repeat(64);
    for (method, path, body) in [
        (Method::GET, read.clone(), json!({})),
        (Method::GET, wiki.clone(), json!({})),
        (Method::GET, "/bot/rooms".into(), json!({})),
        (Method::GET, "/channels".into(), json!({})),
        (Method::POST, "/bot/send-message".into(), post.clone()),
        (Method::POST, format!("/projects/{}/workers", s.planning), worker),
        (Method::GET, format!("/projects/{}/runs", s.planning), json!({})),
        (Method::GET, format!("/projects/{}/tasks", s.planning), json!({})),
        (Method::GET, format!("/blobs/{hash}"), json!({})),
        (Method::POST, "/upload/resumable/init".into(), json!({ "fileName": "a.txt", "fileSize": 4, "mimeType": "text/plain", "channelId": s.text })),
        (Method::POST, "/auth/logout".into(), json!({})),
    ] {
        assert_paused(&format!("{method} {path}"), s.bot(method.clone(), &path, body).await);
    }
    // HEAD carries no body to compare.
    assert_eq!(s.bot(Method::HEAD, &format!("/blobs/{hash}"), json!({})).await.0, StatusCode::FORBIDDEN);

    let unknown = format!("Bot wbt_{hash}");
    let (status, reply) = call(&s.app, Method::GET, &read, &unknown, json!({})).await;
    assert_eq!((status, reply["error"].as_str()), (StatusCode::UNAUTHORIZED, Some("invalid bot token")));

    for uid in [s.member, s.owner] {
        let (status, reply) = call(&s.app, Method::GET, &read, &s.bearer(uid), json!({})).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
    }
    let (status, reply) = call(
        &s.app, Method::POST, "/messages", &s.bearer(s.member),
        json!({ "channel_id": s.text, "content": "people still talk" }),
    ).await;
    assert_eq!(status, StatusCode::OK, "{reply}");

    s.set_paused(false).await;
    let (status, reply) = s.bot(Method::POST, "/bot/send-message", post).await;
    assert_eq!(status, StatusCode::OK, "the same post goes through after the resume: {reply}");
}

#[tokio::test]
async fn a_banned_or_disabled_key_is_told_nothing_about_the_pause() {
    let s = Fixture::new().await;
    s.set_paused(true).await;
    s.state.get_blacklist().await.unwrap().add_user(s.bot as i64, "fixture", None).await.unwrap();
    let (status, reply) = s.bot(Method::GET, &format!("/messages/{}", s.text), json!({})).await;
    assert_eq!((status, reply["error"].as_str()), (StatusCode::UNAUTHORIZED, Some("invalid bot token")));
}

#[tokio::test]
async fn a_settings_file_that_cannot_be_read_stops_bots_and_no_person() {
    let s = Fixture::new().await;
    let read = format!("/messages/{}", s.text);
    std::fs::create_dir(s.dir.path().join("admin_policies.json")).unwrap();
    assert_paused("unreadable file", s.bot(Method::GET, &read, json!({})).await);
    for uid in [s.member, s.owner] {
        assert_eq!(call(&s.app, Method::GET, &read, &s.bearer(uid), json!({})).await.0, StatusCode::OK);
    }
    // A visitor on a route that takes one is still a visitor.
    let visitor = send(&s.app, Method::GET, "/blobs/absent", &[], vec![]).await;
    assert_ne!(visitor.1["error"], BOTS_PAUSED_MESSAGE);
    std::fs::remove_dir(s.dir.path().join("admin_policies.json")).unwrap();
    assert_eq!(s.bot(Method::GET, &read, json!({})).await.0, StatusCode::OK, "repaired");
}

#[tokio::test]
async fn nothing_is_deleted_and_the_owner_keeps_control_of_every_bot() {
    let s = Fixture::new().await;
    let read = format!("/messages/{}", s.text);
    let registry = || std::fs::read(s.dir.path().join("bots.json")).unwrap();
    let policy = || std::fs::read(s.dir.path().join("bot_post_policy.json")).ok();
    let access = format!("/bot/channel-access?botUserId={}", s.bot);
    let (bots, posts) = (registry(), policy());
    let rooms = call(&s.app, Method::GET, &access, &s.bearer(s.owner), json!({})).await;
    assert_eq!(rooms.0, StatusCode::OK);

    s.set_paused(true).await;
    assert_eq!(registry(), bots, "a pause does not touch the bot list");
    let (status, second) = s.owner_bot("/bot/create", json!({ "username": "secondbot" })).await;
    assert_eq!(status, StatusCode::OK, "{second}");
    let (status, rotated) = s.owner_bot("/bot/rotate", json!({ "botUserId": s.bot })).await;
    assert_eq!(status, StatusCode::OK, "{rotated}");
    let (status, reply) = s.owner_bot("/bot/disable", json!({ "botUserId": second["botUserId"] })).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let key = format!("Bot {}", rotated["botToken"].as_str().unwrap());
    assert_paused("the new key", call(&s.app, Method::GET, &read, &key, json!({})).await);

    s.set_paused(false).await;
    assert_eq!(call(&s.app, Method::GET, &read, &key, json!({})).await.0, StatusCode::OK);
    assert_eq!(call(&s.app, Method::GET, &access, &s.bearer(s.owner), json!({})).await, rooms);
    assert_eq!(policy(), posts);
}

/// An upload chunk carries only its upload token, so the bot key's refusal does
/// not reach it; the pause must.
#[tokio::test]
async fn a_paused_bot_cannot_go_on_with_an_upload_and_a_person_can() {
    let s = Fixture::new().await;
    let mut uploads = Vec::new();
    for credential in [s.bot_key.clone(), s.bearer(s.member)] {
        let (status, session) = call(
            &s.app, Method::POST, "/upload/resumable/init", &credential,
            json!({ "fileName": "a.txt", "fileSize": 4, "mimeType": "text/plain", "channelId": s.text }),
        ).await;
        assert_eq!(status, StatusCode::OK, "{session}");
        uploads.push((session["uploadId"].as_str().unwrap().to_owned(), session["uploadToken"].as_str().unwrap().to_owned()));
    }
    let chunk = |upload: usize, offset: u64| {
        let (id, token) = uploads[upload].clone();
        let app = s.app.clone();
        async move {
            send(
                &app, Method::PUT, &format!("/upload/resumable/chunk?uploadId={id}&offset={offset}"),
                &[("x-upload-token", &token), ("content-type", "application/octet-stream")], b"ab".to_vec(),
            ).await
        }
    };
    let (status, reply) = chunk(0, 0).await;
    assert_eq!(status, StatusCode::OK, "running: {reply}");
    s.set_paused(true).await;
    assert_paused("bot chunk", chunk(0, 2).await);
    let (status, reply) = chunk(1, 0).await;
    assert_eq!(status, StatusCode::OK, "a person's upload goes on: {reply}");
    s.set_paused(false).await;
    let (status, reply) = chunk(0, 2).await;
    assert_eq!(status, StatusCode::OK, "the bot goes on where it stopped: {reply}");
}

/// A bot's request that signed in before the pause and is still sending its
/// body: the pause waits for it, and it writes nothing.
#[tokio::test]
async fn a_bot_request_caught_by_the_pause_is_waited_for_and_writes_nothing() {
    let s = Fixture::new().await;
    let png = [0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    let head = b"--x\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\n\r\n".to_vec();
    let mut tail = png.to_vec();
    tail.extend_from_slice(b"\r\n--x--\r\n");
    let (sender, receiver) = tokio::sync::mpsc::channel::<Result<Vec<u8>, std::io::Error>>(4);
    let body = Body::from_stream(futures::stream::unfold(receiver, |mut receiver| async move {
        receiver.recv().await.map(|item| (item, receiver))
    }));
    let request = Request::post("/upload-profile-media")
        .header("authorization", &s.bot_key)
        .header("content-type", "multipart/form-data; boundary=x")
        .body(body)
        .unwrap();
    sender.send(Ok(head)).await.unwrap();
    let app = s.app.clone();
    let upload = tokio::spawn(async move { app.oneshot(request).await.unwrap() });
    tokio::time::sleep(Duration::from_millis(200)).await;

    let bearer = s.bearer(s.owner);
    let app = s.app.clone();
    let pause = tokio::spawn(async move {
        send(&app, Method::POST, PAUSE, &[("authorization", &bearer)], br#"{"paused":true}"#.to_vec()).await
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(s.state.bots_paused().await, "the pause holds at once");
    assert!(!pause.is_finished(), "the owner's answer waits for the bot's request");
    sender.send(Ok(tail)).await.unwrap();
    drop(sender);
    let response = upload.await.unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap()["error"], BOTS_PAUSED_MESSAGE);
    let (status, reply) = tokio::time::timeout(Duration::from_secs(5), pause).await.unwrap().unwrap();
    assert_eq!((status, &reply["inFlightSettled"]), (StatusCode::OK, &json!(true)), "{reply}");
    let stored = std::fs::read_dir(s.dir.path().join("uploads")).map(|files| files.count()).unwrap_or(0);
    assert_eq!(stored, 0, "nothing was published");
}

/// The key is checked before the body arrives. Whatever the route, a body that
/// ends after the pause writes nothing, and a person's slow body is untouched.
#[tokio::test]
async fn a_slow_body_cannot_carry_a_bot_write_past_the_pause() {
    let s = Fixture::new().await;
    let slow = |method: Method, path: &'static str, credential: String, body: Value| {
        let (sender, receiver) = tokio::sync::mpsc::channel::<Result<Vec<u8>, std::io::Error>>(4);
        let stream = Body::from_stream(futures::stream::unfold(receiver, |mut receiver| async move {
            receiver.recv().await.map(|item| (item, receiver))
        }));
        let request = Request::builder().method(method).uri(path).header("authorization", credential)
            .header("content-type", "application/json").body(stream).unwrap();
        let app = s.app.clone();
        let answer = tokio::spawn(async move {
            let response = app.oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
            (status, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null))
        });
        (sender, body.to_string().into_bytes(), answer)
    };
    let settings = json!({ "statusMessage": "still here" });
    let mut open = vec![slow(Method::PUT, "/user/settings", s.bearer(s.member), settings.clone())];
    for (method, path, body) in [
        (Method::PUT, "/user/settings", settings.clone()),
        (Method::PUT, "/user/layout", json!({ "layout": {} })),
        (Method::POST, "/calls/sessions", json!({ "channelId": s.text })),
        (Method::POST, "/upload/resumable/init", json!({ "fileName": "a.txt", "fileSize": 4, "mimeType": "text/plain", "channelId": s.text })),
        (Method::POST, "/server-center/reports", json!({ "x": 1 })),
        (Method::POST, "/blobs/upload", json!({ "bytes": "raw" })),
    ] {
        open.push(slow(method, path, s.bot_key.clone(), body));
    }
    for (sender, body, _) in &open {
        sender.send(Ok(body[..body.len() - 1].to_vec())).await.unwrap();
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let pause = { let (app, bearer) = (s.app.clone(), s.bearer(s.owner)); tokio::spawn(async move {
        send(&app, Method::POST, PAUSE, &[("authorization", &bearer)], br#"{"paused":true}"#.to_vec()).await
    }) };
    tokio::time::timeout(Duration::from_secs(5), async {
        while !s.state.bots_paused().await { tokio::time::sleep(Duration::from_millis(5)).await }
    }).await.unwrap();
    for (at, (sender, body, answer)) in open.into_iter().enumerate() {
        let _ = sender.send(Ok(body[body.len() - 1..].to_vec())).await;
        drop(sender);
        let answer = answer.await.unwrap();
        if at == 0 { assert_eq!(answer.0, StatusCode::OK, "a person: {}", answer.1) } else { assert_paused(&format!("slow body {at}"), answer) }
    }
    assert_eq!(pause.await.unwrap().1["inFlightSettled"], json!(true));
}

/// An outside program that is sent every new message hears nothing while bots
/// are paused, and is not sent the missed messages afterwards.
#[tokio::test]
async fn webhooks_are_silent_while_bots_are_paused() {
    let s = Fixture::new().await;
    let (sender, mut heard) = tokio::sync::mpsc::unbounded_channel::<String>();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/hook", listener.local_addr().unwrap());
    let hook = Router::new().route("/hook", axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
        let _ = sender.send(body["content"].as_str().unwrap_or_default().to_owned());
        async { StatusCode::OK }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, hook).await.unwrap() });
    s.state.wdb.upsert_webhook(&s.text, "hook", &url).await.unwrap();
    let say = |text: &'static str| {
        let (app, bearer, room) = (s.app.clone(), s.bearer(s.member), s.text.clone());
        async move {
            let (status, reply) = call(&app, Method::POST, "/messages", &bearer, json!({ "channel_id": room, "content": text })).await;
            assert_eq!(status, StatusCode::OK, "{reply}");
        }
    };
    say("before").await;
    assert_eq!(tokio::time::timeout(Duration::from_secs(5), heard.recv()).await.unwrap().as_deref(), Some("before"));
    s.set_paused(true).await;
    say("during").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    s.set_paused(false).await;
    say("after").await;
    assert_eq!(tokio::time::timeout(Duration::from_secs(5), heard.recv()).await.unwrap().as_deref(), Some("after"));
    server.abort();
}

/// A signed Lore link needs no sign-in, so it must stop with the bot that made
/// it. The answer comes before Lore is asked, so no Lore program is needed.
#[cfg(feature = "wabi-lore")]
#[tokio::test]
async fn a_lore_link_a_bot_made_stops_with_the_bot() {
    let s = Fixture::new().await;
    let room = s.state.wdb.create_channel("files", ChannelKind::Lore, s.owner, false).await.unwrap();
    for uid in [s.member, s.bot] {
        s.state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let id = i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    let mut links = Vec::new();
    for credential in [s.bot_key.clone(), s.bearer(s.member)] {
        let (status, link) = call(
            &s.app, Method::GET, &format!("/addons/lore/repos/{id}/signed-url?path=docs/a.txt"), &credential, json!({}),
        ).await;
        assert_eq!(status, StatusCode::OK, "{link}");
        links.push(link["url"].as_str().unwrap().strip_prefix("/api").unwrap().to_owned());
    }
    let open = |link: usize| send(&s.app, Method::GET, &links[link], &[], vec![]);
    assert_ne!(open(0).await.1["error"], BOTS_PAUSED_MESSAGE, "running");
    s.set_paused(true).await;
    assert_paused("the bot's link", open(0).await);
    assert_ne!(open(1).await.1["error"], BOTS_PAUSED_MESSAGE, "a person's link is judged as before");
    s.set_paused(false).await;
    assert_ne!(open(0).await.1["error"], BOTS_PAUSED_MESSAGE);
}

/// The text of a source file without its test-only items.
fn product_code(source: &str) -> String {
    let mut kept = String::new();
    let mut rest = source;
    while let Some(at) = rest.find("#[cfg(test)]") {
        let line_start = rest[..at].rfind('\n').map_or(0, |i| i + 1);
        if rest[line_start..at].trim() != "" {
            kept.push_str(&rest[..at + 12]);
            rest = &rest[at + 12..];
            continue;
        }
        kept.push_str(&rest[..at]);
        let after = &rest[at..];
        let (brace, semicolon) = (after.find('{'), after.find(';'));
        let end = match (brace, semicolon) {
            (Some(open), semi) if semi.is_none_or(|semi| open < semi) => {
                let mut depth = 0usize;
                after[open..].char_indices().find_map(|(i, c)| {
                    match c { '{' => depth += 1, '}' => depth -= 1, _ => {} }
                    (depth == 0).then_some(open + i + 1)
                }).unwrap_or(after.len())
            }
            (_, Some(semi)) => semi + 1,
            _ => after.len(),
        };
        rest = &after[end..];
    }
    kept + rest
}

// GOOD TEST. Caught: a second place checked bot keys, so a paused bot could act through it.
//   Fixed in fda12795d.
/// One door: the pause sits where a bot key becomes an account, so a second
/// place that reads bot keys would be a way around it. This is a text check;
/// it cannot see a header read some other way.
#[test]
fn bot_keys_become_accounts_in_one_place() {
    fn walk(dir: &Path, files: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() { walk(&path, files) } else if path.extension().is_some_and(|e| e == "rs") { files.push(path) }
        }
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    walk(&root, &mut files);
    let mut found: Vec<(String, &str)> = Vec::new();
    for file in &files {
        let code = product_code(&std::fs::read_to_string(file).unwrap());
        let name = file.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
        for needle in [r#"strip_prefix("Bot ")"#, "bot_registry.authenticate(", ".admit_fingerprint("] {
            if code.replace(char::is_whitespace, "").contains(&needle.replace(' ', "")) {
                found.push((name.clone(), needle));
            }
        }
    }
    found.sort();
    assert_eq!(found, [
        // AI invites: asks only whether the invite's bot still works. Their tools
        // pass `admit_current`, and `ai_connections_contract.rs` pauses each one.
        ("api/ai_connect.rs".to_string(), ".admit_fingerprint("),
        // Sign-out refuses every bot key; it asks `bot_auth_user` first.
        ("api/auth.rs".to_string(), r#"strip_prefix("Bot ")"#),
        ("auth_extractor.rs".to_string(), ".admit_fingerprint("),
        ("auth_extractor.rs".to_string(), "bot_registry.authenticate("),
        ("auth_extractor.rs".to_string(), r#"strip_prefix("Bot ")"#),
    ]);
}
