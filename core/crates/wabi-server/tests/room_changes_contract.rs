//! An open forum, wiki, gallery or board is told that its room changed: only
//! people who can open the room, only after the change was saved, whoever wrote
//! it, and with nothing about what was written.
use std::{net::SocketAddr, path::Path, sync::Arc, time::Duration};

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use wabi_server::{
    app_router::build_app_router,
    auth_extractor::{JwtClaims, STEPUP_TTL_SECONDS},
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

const ORIGIN: &str = "https://wabi.example";
const BACK: &str = "http://127.0.0.1:36085/callback";
const EVENT: &str = "room-content-changed";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n a picture of beans";

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "room-changes-test-only".into(),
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

/// Every request from its own address: the request limit counts by address.
fn from_somewhere(mut request: Request<Body>) -> Request<Body> {
    static CALLER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let caller = CALLER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let address = std::net::Ipv4Addr::from(u32::from(std::net::Ipv4Addr::new(127, 1, 0, 0)) + caller % 60_000);
    request.extensions_mut().insert(ConnectInfo(SocketAddr::from((address, 9))));
    request
}

struct Client {
    app: Router,
    sid: String,
    events: Vec<Value>,
}

impl Client {
    async fn transport(app: &Router, method: Method, path: &str, body: String) -> String {
        let request = Request::builder().method(method).uri(path)
            .header("content-type", "text/plain;charset=UTF-8").body(Body::from(body)).unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), app.clone().oneshot(from_somewhere(request)))
            .await.expect("socket timeout").unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        String::from_utf8(to_bytes(response.into_body(), 1024 * 1024).await.unwrap().to_vec()).unwrap()
    }
    fn path(&self) -> String {
        format!("/socket.io/?EIO=4&transport=polling&sid={}", self.sid)
    }
    /// Connects and returns the server's answer: `40…` accepted, `44…` refused.
    async fn try_connect(app: &Router, token: &str) -> (Self, String) {
        let open = Self::transport(app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self { app: app.clone(), sid: handshake["sid"].as_str().unwrap().into(), events: vec![] };
        Self::transport(app, Method::POST, &client.path(), format!("40{}", json!({"token": token}))).await;
        let answer = socket_connect::within_connect_deadline(async {
            loop {
                let batch = Self::transport(&client.app, Method::GET, &client.path(), String::new()).await;
                let read = socket_connect::read_connect_batch(&batch, &mut client.events);
                for _ in 0..read.pings {
                    Self::transport(&client.app, Method::POST, &client.path(), "3".into()).await;
                }
                if let Some(answer) = read.answer {
                    return answer;
                }
            }
        }).await;
        (client, answer)
    }
    /// The announcements up to the first one that names `room`, that one included.
    async fn changes_until(&mut self, room: &str) -> Vec<Value> {
        self.until(EVENT, room).await.into_iter().filter(|event| event[0] == EVENT).collect()
    }
    /// Everything up to the first `name` about `room`, that one included.
    async fn until(&mut self, name: &str, room: &str) -> Vec<Value> {
        self.up_to(&format!("{name} for {room}"), |event| event[0] == name && event[1]["channelId"] == room).await
    }
    /// What a page does first. Only then is the device told what is meant for its account.
    async fn open_the_page(&mut self) {
        Self::transport(&self.app, Method::POST, &self.path(), format!("42{}", json!(["join", "test client"]))).await;
        self.up_to("init", |event| event[0] == "init").await;
    }
    async fn up_to(&mut self, what: &str, wanted: impl Fn(&Value) -> bool) -> Vec<Value> {
        for _ in 0..40 {
            if let Some(last) = self.events.iter().position(&wanted) {
                return self.events.drain(..=last).collect();
            }
            let path = self.path();
            let more = Self::transport(&self.app, Method::GET, &path, String::new());
            let Ok(batch) = tokio::time::timeout(Duration::from_secs(4), more).await else { break };
            for packet in batch.split('\u{1e}') {
                if let Some(payload) = packet.strip_prefix("42") {
                    self.events.push(serde_json::from_str(payload).unwrap());
                } else if packet == "2" {
                    Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await;
                }
            }
        }
        panic!("no {what}: {:?}", self.events);
    }
}

/// The whole event. An added field, such as a title, fails every test here.
fn changed(room: &str, kind: &str) -> Value {
    json!([EVENT, {"channelId": room, "kind": kind}])
}

struct World {
    _dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: u64,
    member: u64,
    reader: u64,
    outsider: u64,
    guest: u64,
    /// Everybody is in this forum, also the guest and the outsider.
    square: String,
    forum: String,
    wiki: String,
    gallery: String,
    project: String,
}

async fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("admin_policies.json"), r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#).unwrap();
    let state = server(dir.path()).await;
    let mut people = Vec::new();
    for (name, hash) in [("owner", "x"), ("member", "x"), ("reader", "x"), ("outsider", "x"), ("Guest_visitor", "")] {
        people.push(state.wdb.create_user(name, None, hash).await.unwrap());
    }
    let (owner, member, reader, outsider, guest) = (people[0], people[1], people[2], people[3], people[4]);
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let app = build_app_router(state.clone());
    let mut w = World {
        _dir: dir, state, app, owner, member, reader, outsider, guest,
        square: String::new(), forum: String::new(), wiki: String::new(), gallery: String::new(), project: String::new(),
    };
    let inside = [owner, member, reader];
    w.square = w.room("Square", ChannelKind::Forum, &people).await;
    w.forum = w.room("Recipes", ChannelKind::Forum, &inside).await;
    w.wiki = w.room("Handbook", ChannelKind::Wiki, &inside).await;
    w.gallery = w.room("Pictures", ChannelKind::Gallery, &inside).await;
    w.project = w.room("Garden", ChannelKind::Planning, &inside).await;
    w
}

impl World {
    async fn room(&self, name: &str, kind: ChannelKind, people: &[u64]) -> String {
        let room = self.state.wdb.create_channel(name, kind, self.owner, false).await.unwrap();
        for person in people {
            self.state.wdb.add_channel_member(&room, *person, MemberRole::Member).await.unwrap();
        }
        room
    }
    fn token(&self, uid: u64, stepup: bool) -> String {
        let now = chrono::Utc::now().timestamp();
        jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &JwtClaims {
                sub: uid.to_string(),
                username: format!("user-{uid}"),
                is_guest: uid == self.guest,
                exp: now + if stepup { STEPUP_TTL_SECONDS } else { 3600 },
                iat: now,
                jti: uuid::Uuid::new_v4().to_string(),
                stepup,
                token_type: "access".into(),
            },
            &jsonwebtoken::EncodingKey::from_secret(self.state.config.jwt_secret.as_bytes()),
        )
        .unwrap()
    }
    fn person(&self, uid: u64) -> String {
        format!("Bearer {}", self.token(uid, false))
    }
    async fn send(&self, method: Method, path: &str, credential: &str, stepup: Option<&str>, kind: &str, body: String) -> (StatusCode, Value) {
        let mut request = Request::builder().method(method).uri(path).header("content-type", kind);
        if !credential.is_empty() {
            request = request.header("authorization", credential);
        }
        if let Some(proof) = stepup {
            request = request.header("x-stepup-token", proof);
        }
        let response = self.app.clone().oneshot(from_somewhere(request.body(Body::from(body)).unwrap())).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }
    async fn call(&self, credential: &str, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        self.send(method, path, credential, None, "application/json", body.to_string()).await
    }
    async fn done(&self, credential: &str, method: Method, path: &str, body: Value) -> Value {
        let (status, answer) = self.call(credential, method.clone(), path, body).await;
        assert!(status.is_success(), "{method} {path}: {status} {answer}");
        answer
    }
    /// A request of the owner with the password typed just now.
    async fn proven(&self, path: &str, body: Value) -> Value {
        let proof = self.token(self.owner, true);
        let (status, answer) = self.send(Method::POST, path, &self.person(self.owner), Some(&proof), "application/json", body.to_string()).await;
        assert_eq!(status, StatusCode::OK, "{path}: {answer}");
        answer
    }
    async fn connect(&self, uid: u64) -> Client {
        let (client, answer) = Client::try_connect(&self.app, &self.token(uid, false)).await;
        assert!(answer.starts_with("40"), "{answer}");
        client
    }
    /// A change everybody is told about. What a client saw before it is all it
    /// was told until then, because announcements go out one after another.
    async fn change_the_square(&self) {
        self.state.wdb.create_forum_thread(&self.square, "hello", self.owner, Some("Hello"), None, None).await.unwrap();
    }
    async fn let_bot_in(&self, bot: u64) {
        for room in [&self.forum, &self.wiki, &self.gallery, &self.project] {
            self.proven("/api/bot/channel-access", json!({"botUserId": bot, "channelId": room, "allow": true})).await;
        }
    }
    /// Every write of all four pages through the ordinary API, each announced
    /// once and only once to `reader`.
    async fn write_everything(&self, credential: &str, reader: &mut Client) {
        async fn told(reader: &mut Client, room: &str, kind: &str, what: &str) {
            assert_eq!(reader.changes_until(room).await, [changed(room, kind)], "{what}");
        }
        let threads = format!("/api/forum/{}/threads", self.forum);
        let thread = self.done(credential, Method::POST, &threads, json!({"title": "Soup", "body": "secret onions"})).await;
        told(reader, &self.forum, "forum", "thread").await;
        let posts = format!("{threads}/{}/posts", thread["thread_id"].as_str().unwrap());
        let post = self.done(credential, Method::POST, &posts, json!({"body": "add salt"})).await;
        told(reader, &self.forum, "forum", "reply").await;
        let post = format!("{posts}/{}", post["post_id"].as_str().unwrap());
        self.done(credential, Method::PUT, &post, json!({"body": "add pepper"})).await;
        told(reader, &self.forum, "forum", "edited reply").await;
        self.done(credential, Method::DELETE, &post, json!(null)).await;
        told(reader, &self.forum, "forum", "deleted reply").await;

        let pages = format!("/api/wiki/{}/pages", self.wiki);
        let page = self.done(credential, Method::POST, &pages, json!({"title": "Soil", "body": "Clay"})).await;
        told(reader, &self.wiki, "wiki", "page").await;
        let path = format!("{pages}/{}", page["pageId"].as_str().unwrap());
        let page = self.done(credential, Method::PUT, &path, json!({"title": "Soil", "body": "Sand", "expectedUpdatedAtMicros": page["updatedAtMicros"]})).await;
        // An edit is stored as an old version and a new page: one announcement.
        told(reader, &self.wiki, "wiki", "edited page").await;
        self.done(credential, Method::DELETE, &format!("{path}?expectedUpdatedAtMicros={}", page["updatedAtMicros"]), json!(null)).await;
        told(reader, &self.wiki, "wiki", "deleted page").await;

        let album = self.done(credential, Method::POST, "/api/albums", json!({"scopeType": "channel", "scopeId": self.gallery, "name": "Harvest"})).await;
        told(reader, &self.gallery, "gallery", "album").await;
        assert!(album["album"].is_object(), "{album}");

        let tasks = format!("/api/projects/{}/tasks", self.project);
        let card = json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Plant beans", "status": "todo", "priority": "medium"});
        let made = self.done(credential, Method::POST, &tasks, card.clone()).await;
        told(reader, &self.project, "tasks", "card").await;
        // The same request again returns the same card and changes nothing.
        self.done(credential, Method::POST, &tasks, card).await;
        let claim = format!("{tasks}/{}/claim", made["taskId"].as_str().unwrap());
        self.done(credential, Method::POST, &claim, json!({"expectedRevision": made["revision"]})).await;
        told(reader, &self.project, "tasks", "claimed card").await;

        self.change_the_square().await;
        assert_eq!(reader.changes_until(&self.square).await, [changed(&self.square, "forum")], "nothing was announced twice");
    }
    /// An AI of the whole server, let into the four rooms, that the member signed in to.
    async fn signed_in_ai(&self) -> Ai {
        let w = self;
        let made = w.proven("/api/ai-connections/server", json!({"app": "codex", "origin": ORIGIN})).await;
        let id = made["id"].as_str().unwrap().to_owned();
        w.let_bot_in(made["botUserId"].as_u64().unwrap()).await;

        // The member presses Allow and the app signs in.
        let app = w.done("", Method::POST, &format!("/mcp/{id}/register"), json!({
            "client_name": "Codex", "redirect_uris": [BACK], "token_endpoint_auth_method": "none",
        })).await;
        let client = app["client_id"].as_str().unwrap();
        let verifier = "v".repeat(43);
        let allowed = w.done(&w.person(w.member), Method::POST, &format!("/api/ai-connections/{id}/allow"), json!({
            "client_id": client, "redirect_uri": BACK, "response_type": "code", "state": "s",
            "code_challenge": URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())),
            "code_challenge_method": "S256", "resource": format!("{ORIGIN}/mcp/{id}"),
        })).await;
        let back = reqwest::Url::parse(allowed["returnUrl"].as_str().unwrap()).unwrap();
        let code = back.query_pairs().find(|(name, _)| name == "code").unwrap().1.into_owned();
        let form = reqwest::Url::parse_with_params("http://x/", [
            ("grant_type", "authorization_code"), ("client_id", client), ("code", code.as_str()), ("code_verifier", verifier.as_str()), ("redirect_uri", BACK),
        ]).unwrap().query().unwrap().to_owned();
        let (status, tokens) = w.send(Method::POST, &format!("/mcp/{id}/token"), "", None, "application/x-www-form-urlencoded", form).await;
        assert_eq!(status, StatusCode::OK, "{tokens}");
        let access = format!("Bearer {}", tokens["access_token"].as_str().unwrap());
        Ai { id, bot: made["botUserId"].as_u64().unwrap(), access }
    }
    async fn tool(&self, ai: &Ai, name: &str, args: Value) -> Value {
        let reply = self.done(&ai.access, Method::POST, &format!("/mcp/{}", ai.id), json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args},
        })).await;
        assert!(reply["result"]["isError"].is_null(), "{name}: {reply}");
        serde_json::from_str::<Value>(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
    }
}

struct Ai {
    id: String,
    bot: u64,
    access: String,
}

#[tokio::test]
async fn a_reader_is_told_of_every_change_a_person_makes() {
    let w = world().await;
    let mut reader = w.connect(w.reader).await;
    w.write_everything(&w.person(w.member), &mut reader).await;
    // The other writes of a gallery: its pictures.
    let album = w.state.wdb.create_album("channel", &w.gallery, "More", w.member).await.unwrap();
    reader.changes_until(&w.gallery).await;
    let item = w.state.wdb.add_item(&album, "/uploads/beans.png", "beans.png", None, Some(9), Some("image/png"), w.member).await.unwrap();
    assert_eq!(reader.changes_until(&w.gallery).await, [changed(&w.gallery, "gallery")]);
    // Covering one is a change everybody has to see; covering it again is none.
    for _ in 0..2 {
        assert!(w.state.wdb.set_album_item_spoiler(&album, &item, true, w.member).await.unwrap());
    }
    assert_eq!(reader.changes_until(&w.gallery).await, [changed(&w.gallery, "gallery")]);
    // So are new words, and the same ones again are none.
    for _ in 0..2 {
        assert!(w.state.wdb.set_album_item_words(&album, &item, "Beans", Some("in the sun"), w.member).await.unwrap());
    }
    assert_eq!(reader.changes_until(&w.gallery).await, [changed(&w.gallery, "gallery")]);
    w.state.wdb.delete_item(&album, &item, w.member).await.unwrap();
    assert_eq!(reader.changes_until(&w.gallery).await, [changed(&w.gallery, "gallery")]);
    // Arranging an album stores several items in one go: one announcement.
    let mut items = Vec::new();
    for name in ["a.png", "b.png", "c.png"] {
        items.push(w.state.wdb.add_item(&album, &format!("/uploads/{name}"), name, None, Some(9), Some("image/png"), w.member).await.unwrap());
        reader.changes_until(&w.gallery).await;
    }
    w.state.wdb.arrange_album(&album, &[items[2].clone(), items[0].clone(), items[1].clone()], w.member).await.unwrap();
    assert_eq!(reader.changes_until(&w.gallery).await, [changed(&w.gallery, "gallery")]);
    // A meeting, and then an answer to it, which is stored apart from it.
    let meetings = format!("/api/meetings/{}", w.project);
    let start = chrono::Utc::now().timestamp_millis() + 7_200_000;
    let made = w.done(&w.person(w.member), Method::POST, &meetings, json!({"operationId": uuid::Uuid::new_v4(), "title": "Sow", "startsAtMillis": start, "lengthMinutes": 60})).await;
    assert_eq!(reader.changes_until(&w.project).await, [changed(&w.project, "meetings")]);
    let answer = format!("{meetings}/{}/answer", made["meetingId"].as_str().unwrap());
    w.done(&w.person(w.owner), Method::POST, &answer, json!({"coming": "maybe", "forMove": made["moves"]})).await;
    assert_eq!(reader.changes_until(&w.project).await, [changed(&w.project, "meetings")]);
    // Somebody new comes in: their page has read nothing about this room yet.
    let mut newcomer = w.connect(w.outsider).await;
    w.done(&w.person(w.outsider), Method::POST, &format!("/api/channels/{}/join", w.project), json!(null)).await;
    assert_eq!(newcomer.changes_until(&w.project).await, [changed(&w.project, "meetings")]);
    w.change_the_square().await;
    assert_eq!(reader.changes_until(&w.square).await, [changed(&w.square, "forum")], "nothing was announced twice");
    // A gate shuts the reader out and is lifted: they come back without joining again.
    let gate = format!("/api/server-center/channel-gates/{}", w.project);
    for role in ["moderator", "member"] {
        w.done(&w.person(w.owner), Method::PUT, &gate, json!({"minRole": role})).await;
    }
    assert_eq!(reader.changes_until(&w.project).await, [changed(&w.project, "meetings")]);
}

/// Announcing takes the same locks as writers, sign-ins and changes of who may
/// open a room. In another order any two of them could wait for each other for good.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn many_writers_sign_ins_and_access_changes_at_once_all_finish() {
    let w = Arc::new(world().await);
    let mut reader = w.connect(w.reader).await;
    let mut work = tokio::task::JoinSet::new();
    for turn in 0..12u32 {
        let v = w.clone();
        work.spawn(async move {
            let path = format!("/api/forum/{}/threads", v.forum);
            v.call(&v.person(v.member), Method::POST, &path, json!({"title": format!("t{turn}"), "body": "x"})).await;
        });
        let v = w.clone();
        work.spawn(async move {
            let path = format!("/api/wiki/{}/pages", v.wiki);
            v.call(&v.person(v.owner), Method::POST, &path, json!({"title": format!("p{turn}"), "body": "x"})).await;
        });
        let v = w.clone();
        work.spawn(async move {
            let path = format!("/api/server-center/channel-gates/{}", v.forum);
            let role = if turn % 2 == 0 { "moderator" } else { "member" };
            v.call(&v.person(v.owner), Method::PUT, &path, json!({"minRole": role})).await;
        });
        let v = w.clone();
        work.spawn(async move {
            let list = v.state.get_blacklist().await.unwrap();
            list.restrict_channel(&v.wiki, v.outsider as i64, "test", None).await.unwrap();
            Client::try_connect(&v.app, &v.token(v.outsider, false)).await;
        });
    }
    tokio::time::timeout(Duration::from_secs(60), async { while let Some(done) = work.join_next().await { done.unwrap() } })
        .await
        .expect("some of them wait for each other");
    // And announcements still go out.
    w.change_the_square().await;
    tokio::time::timeout(Duration::from_secs(30), reader.changes_until(&w.square)).await.expect("announcing stopped");
}

#[tokio::test]
async fn a_reader_is_told_of_every_change_a_bot_makes() {
    let w = world().await;
    let bot = w.state.wdb.create_user("helper-bot", None, "x").await.unwrap();
    let (key, _) = w.state.bot_registry.create(bot).await.unwrap();
    w.let_bot_in(bot).await;
    let mut reader = w.connect(w.reader).await;
    w.write_everything(&format!("Bot {key}"), &mut reader).await;
}

#[tokio::test]
async fn a_reader_is_told_of_every_change_an_ai_connection_makes() {
    let w = world().await;
    let ai = w.signed_in_ai().await;
    let tool = |name: &'static str, args: Value| w.tool(&ai, name, args);
    let mut reader = w.connect(w.reader).await;

    let thread = tool("create_thread", json!({"roomId": w.forum, "title": "Bean soup", "body": "Soak overnight"})).await;
    assert_eq!(reader.changes_until(&w.forum).await, [changed(&w.forum, "forum")]);
    tool("post_in_thread", json!({"roomId": w.forum, "threadId": thread["threadId"], "body": "Add salt"})).await;
    assert_eq!(reader.changes_until(&w.forum).await, [changed(&w.forum, "forum")]);

    // A project's own tabs: its wiki and its cards, in one room.
    let page = tool("create_wiki", json!({"roomId": w.project, "title": "Soil", "body": "Clay"})).await;
    assert_eq!(reader.changes_until(&w.project).await, [changed(&w.project, "wiki")]);
    tool("update_wiki", json!({"roomId": w.project, "pageId": page["pageId"], "expectedUpdatedAtMicros": page["updatedAtMicros"], "body": "Sand"})).await;
    assert_eq!(reader.changes_until(&w.project).await, [changed(&w.project, "wiki")]);
    let card = tool("create_card", json!({"roomId": w.project, "operationId": uuid::Uuid::new_v4().to_string(), "title": "Plant beans"})).await;
    assert_eq!(reader.changes_until(&w.project).await, [changed(&w.project, "tasks")]);
    tool("claim_card", json!({"roomId": w.project, "taskId": card["taskId"], "expectedRevision": card["revision"]})).await;
    assert_eq!(reader.changes_until(&w.project).await, [changed(&w.project, "tasks")]);

    // Preparing an upload shows nothing yet; publishing it does.
    let receipt = tool("prepare_gallery_image", json!({"roomId": w.gallery, "fileName": "beans.png", "fileSize": PNG.len(), "mimeType": "image/png"})).await;
    let url = format!("{}0", receipt["chunkUrl"].as_str().unwrap());
    let request = Request::builder().method(Method::PUT).uri(url.strip_prefix(ORIGIN).unwrap())
        .header("content-type", "application/octet-stream")
        .header("x-upload-token", receipt["uploadToken"].as_str().unwrap())
        .body(Body::from(PNG.to_vec())).unwrap();
    assert_eq!(w.app.clone().oneshot(from_somewhere(request)).await.unwrap().status(), StatusCode::OK);
    w.change_the_square().await;
    assert_eq!(reader.changes_until(&w.square).await, [changed(&w.square, "forum")]);
    tool("publish_gallery_image", json!({"roomId": w.gallery, "uploadId": receipt["uploadId"], "uploadToken": receipt["uploadToken"]})).await;
    assert_eq!(reader.changes_until(&w.gallery).await, [changed(&w.gallery, "gallery")]);
}

#[tokio::test]
async fn people_who_cannot_open_the_room_are_told_nothing() {
    let w = world().await;
    let banned = w.state.wdb.create_user("banned", None, "x").await.unwrap();
    let unranked = w.state.wdb.create_user("unranked", None, "x").await.unwrap();
    let rooms = [(&w.forum, "forum"), (&w.wiki, "wiki"), (&w.gallery, "gallery"), (&w.project, "tasks")];
    for person in [banned, unranked] {
        for room in rooms.iter().map(|(room, _)| *room).chain([&w.square]) {
            w.state.wdb.add_channel_member(room, person, MemberRole::Member).await.unwrap();
        }
    }
    // A room for moderators, where one ordinary member is still on the list.
    let staff = w.room("Staff", ChannelKind::Forum, &[w.owner, unranked]).await;
    w.done(&w.person(w.owner), Method::PUT, &format!("/api/server-center/channel-gates/{staff}"), json!({"minRole": "moderator"})).await;

    let mut owner = w.connect(w.owner).await;
    let mut reader = w.connect(w.reader).await;
    // They were connected, and let in, before they lost the rooms.
    let mut shut_out = [w.connect(w.outsider).await, w.connect(w.guest).await, w.connect(banned).await];
    let mut unranked = w.connect(unranked).await;
    let list = w.state.get_blacklist().await.unwrap();
    for (room, _) in rooms {
        list.restrict_channel(room, banned as i64, "test", None).await.unwrap();
    }

    let store = &w.state.wdb;
    store.create_forum_thread(&w.forum, "x", w.member, Some("x"), None, None).await.unwrap();
    store.create_wiki_page(&w.wiki, "x", "x", w.member, "", "", 0).await.unwrap();
    store.create_album("channel", &w.gallery, "x", w.member).await.unwrap();
    let card = json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "x", "status": "todo", "priority": "low"});
    w.done(&w.person(w.member), Method::POST, &format!("/api/projects/{}/tasks", w.project), card).await;
    // Somebody who may read is told of each of them, so they were announced.
    let mut told = Vec::new();
    while told.len() < 4 {
        let batch = reader.changes_until(rooms[told.len()].0).await;
        told.extend(batch);
    }
    assert_eq!(told, rooms.map(|(room, kind)| changed(room, kind)));

    store.create_forum_thread(&staff, "x", w.owner, Some("x"), None, None).await.unwrap();
    assert_eq!(owner.changes_until(&staff).await.last(), Some(&changed(&staff, "forum")));

    // The next thing any of them hears of is the room they are all in. A guest
    // is told about a room it has joined, like everybody in it.
    w.change_the_square().await;
    for (index, client) in shut_out.iter_mut().enumerate() {
        assert_eq!(client.changes_until(&w.square).await, [changed(&w.square, "forum")], "person {index}");
    }
    assert!(!unranked.changes_until(&w.square).await.contains(&changed(&staff, "forum")));
}

#[tokio::test]
async fn a_private_conversation_is_announced_to_its_members_only() {
    let w = world().await;
    let mut inside = w.connect(w.reader).await;
    let mut outside = w.connect(w.outsider).await;
    // Server rank opens no private conversation either.
    let mut owner = w.connect(w.owner).await;
    let chat = "group-room-changes";
    w.state.wdb.create_group(chat, "Three of us", w.member, &[w.member, w.reader]).await.unwrap();
    w.state.wdb.create_album("channel", chat, "Trip", w.member).await.unwrap();
    assert_eq!(inside.changes_until(chat).await, [changed(chat, "gallery")]);
    w.change_the_square().await;
    for client in [&mut outside, &mut owner] {
        assert_eq!(client.changes_until(&w.square).await, [changed(&w.square, "forum")]);
    }
}

#[tokio::test]
async fn a_signed_out_connection_is_told_nothing() {
    let w = world().await;
    let (_, answer) = Client::try_connect(&w.app, "").await;
    assert!(answer.starts_with("44"), "a socket without a sign-in is refused: {answer}");

    let token = w.token(w.reader, false);
    let (client, answer) = Client::try_connect(&w.app, &token).await;
    assert!(answer.starts_with("40"), "{answer}");
    let mut other = w.connect(w.member).await;
    w.done(&format!("Bearer {token}"), Method::POST, "/api/auth/logout", json!(null)).await;
    w.state.wdb.create_forum_thread(&w.forum, "x", w.member, Some("x"), None, None).await.unwrap();
    assert_eq!(other.changes_until(&w.forum).await, [changed(&w.forum, "forum")]);
    // Its connection is closed; whatever was still queued for it is not this.
    for _ in 0..3 {
        let request = Request::builder().uri(client.path()).body(Body::empty()).unwrap();
        let Ok(Ok(response)) = tokio::time::timeout(Duration::from_secs(1), w.app.clone().oneshot(from_somewhere(request))).await else { break };
        let status = response.status();
        let left = String::from_utf8(to_bytes(response.into_body(), 1024 * 1024).await.unwrap().to_vec()).unwrap();
        assert!(!left.contains(EVENT), "{left}");
        if status != StatusCode::OK {
            break;
        }
    }
}

#[tokio::test]
async fn a_refused_write_announces_nothing() {
    let w = world().await;
    let member = w.person(w.member);
    let outsider = w.person(w.outsider);
    let threads = format!("/api/forum/{}/threads", w.forum);
    let pages = format!("/api/wiki/{}/pages", w.wiki);
    let tasks = format!("/api/projects/{}/tasks", w.project);
    let card = || json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "x", "status": "todo", "priority": "low"});
    let page = w.done(&member, Method::POST, &pages, json!({"title": "Soil", "body": "Clay"})).await;
    let made = w.done(&member, Method::POST, &tasks, card()).await;

    let mut reader = w.connect(w.reader).await;
    // Whatever the setup wrote is announced before this.
    w.change_the_square().await;
    reader.changes_until(&w.square).await;

    let album = json!({"scopeType": "channel", "scopeId": w.gallery, "name": "x"});
    for (path, body) in [
        (threads.as_str(), json!({"title": "x", "body": "x"})),
        (pages.as_str(), json!({"title": "x", "body": "x"})),
        ("/api/albums", album),
        (tasks.as_str(), card()),
    ] {
        let (status, answer) = w.call(&outsider, Method::POST, path, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {answer}");
    }
    // Refused because it was outdated, by somebody who may write.
    let stale_page = json!({"title": "Soil", "body": "x", "expectedUpdatedAtMicros": page["updatedAtMicros"].as_i64().unwrap() - 1});
    let (status, _) = w.call(&member, Method::PUT, &format!("{pages}/{}", page["pageId"].as_str().unwrap()), stale_page).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let claim = format!("{tasks}/{}/claim", made["taskId"].as_str().unwrap());
    let (status, _) = w.call(&member, Method::POST, &claim, json!({"expectedRevision": 99})).await;
    assert_eq!(status, StatusCode::CONFLICT);

    w.change_the_square().await;
    assert_eq!(reader.changes_until(&w.square).await, [changed(&w.square, "forum")]);
}

/// Nobody listening is not an error: command line tools open the store alone.
#[tokio::test]
async fn a_write_succeeds_with_nobody_to_tell() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("owner", None, "x").await.unwrap();
    let forum = state.wdb.create_channel("f", ChannelKind::Forum, owner, false).await.unwrap();
    state.wdb.create_forum_thread(&forum, "x", owner, Some("x"), None, None).await.unwrap();
    drop(state.wdb.take_room_changes());
    state.wdb.create_forum_thread(&forum, "y", owner, Some("y"), None, None).await.unwrap();
    assert_eq!(state.wdb.list_forum_threads(&forum).await.unwrap().len(), 2);
}

#[tokio::test]
async fn an_ai_that_reads_is_shown_to_the_people_of_that_place_and_to_nobody_else() {
    const SEEN: &str = "ai-seen";
    let w = world().await;
    let ai = w.signed_in_ai().await;
    let kitchen = w.room("Kitchen", ChannelKind::Text, &[w.owner, w.member, w.reader]).await;
    w.proven("/api/bot/channel-access", json!({"botUserId": ai.bot, "channelId": kitchen, "allow": true})).await;
    let mut reader = w.connect(w.reader).await;
    let mut member = w.connect(w.member).await;
    let mut outsider = w.connect(w.outsider).await;
    let word = |event: &Value| event[1].clone();

    // A forum page is open without having joined the room.
    let thread = w.state.wdb.create_forum_thread(&w.forum, "Which beans?", w.member, Some("Beans"), None, None).await.unwrap();
    w.tool(&ai, "read_thread", json!({"roomId": w.forum, "threadId": thread})).await;
    let told = word(reader.until(SEEN, &w.forum).await.last().unwrap());
    assert_eq!((&told["threadId"], &told["userId"], &told["seen"]), (&json!(thread), &json!(ai.bot), &json!("reading")));
    let post = told["messageId"].clone();
    w.tool(&ai, "nothing_to_add", json!({"roomId": w.forum, "threadId": thread, "postId": post})).await;
    let told = word(reader.until(SEEN, &w.forum).await.last().unwrap());
    assert_eq!((&told["messageId"], &told["seen"]), (&post, &json!("nothing")));

    // A chat, as its messages.
    Client::transport(&w.app, Method::POST, &reader.path(), format!("42{}", json!(["join-channel", kitchen]))).await;
    reader.until("channel-messages", &kitchen).await;
    let asked = w.state.wdb.send_message(&kitchen, w.member, "@codex which soup?", false, &[]).await.unwrap();
    w.tool(&ai, "read_chat", json!({"roomId": kitchen})).await;
    let told = word(reader.until(SEEN, &kitchen).await.last().unwrap());
    assert_eq!((&told["messageId"], &told["threadId"], &told["seen"]), (&json!(asked), &Value::Null, &json!("reading")));

    // The private chat of the member: on their devices only.
    member.open_the_page().await;
    reader.open_the_page().await;
    w.tool(&ai, "message_my_person", json!({"text": "The beans are up"})).await;
    let mut pair = [format!("user-{}", w.member), format!("user-{}", ai.bot)];
    pair.sort();
    let private = format!("dm-{}", pair.join("-"));
    tokio::time::sleep(Duration::from_millis(5)).await;
    let said = w.state.wdb.send_message(&private, w.member, "Water them", false, &[]).await.unwrap();
    w.tool(&ai, "read_my_private_chat", json!({})).await;
    let told = word(member.until(SEEN, &private).await.last().unwrap());
    assert_eq!((&told["messageId"], &told["seen"]), (&json!(said), &json!("reading")));

    w.change_the_square().await;
    let heard = reader.until(EVENT, &w.square).await;
    assert!(!heard.iter().any(|event| event[0] == SEEN), "{heard:?}");
    let heard = outsider.until(EVENT, &w.square).await;
    assert!(!heard.iter().any(|event| event[0] == SEEN), "{heard:?}");
}
