//! A throwaway server for the private-chat tests, with made-up accounts and
//! real Socket.IO polling clients.
#![allow(dead_code)]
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
use wabidb::engine::wabi_store::WabiStore;

use crate::socket_connect;

pub async fn open_state(path: &Path) -> Arc<AppState> {
    std::fs::create_dir_all(path).unwrap();
    // Settings a test saved are there after a restart too.
    if !path.join("admin_policies.json").exists() {
        std::fs::write(path.join("admin_policies.json"), r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#).unwrap();
    }
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "private-chat-contract-only".into(),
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

pub struct Server {
    pub dir: tempfile::TempDir,
    pub state: Arc<AppState>,
    pub app: Router,
    pub owner: u64,
    pub admin: u64,
    /// The two people of the DM in most tests.
    pub anna: u64,
    pub ben: u64,
    pub outsider: u64,
    pub guest: u64,
    pub bot: u64,
    pub bot_key: String,
}

impl Server {
    pub async fn start() -> Self { Self::start_apart(1).await }

    /// Board versions and what rings are kept per process, by account ids. So no two
    /// servers of one test run have the same two people in a DM. With 10 `apart`, in all
    /// tests of a file, they have no account number in common; that takes longer.
    pub async fn start_apart(apart: u64) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let state = open_state(dir.path()).await;
        static SERVERS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        for n in 0..apart * SERVERS.fetch_add(1, std::sync::atomic::Ordering::Relaxed) {
            state.wdb.create_user(&format!("filler-{n}"), None, "registered-test-hash").await.unwrap();
        }
        let mut ids = Vec::new();
        for name in ["owner", "admin", "anna", "ben", "outsider", "helper-bot"] {
            ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
        }
        let [owner, admin, anna, ben, outsider, bot] = ids[..] else { unreachable!() };
        let guest = state.wdb.create_user("Guest_1", None, "").await.unwrap();
        state.wdb.claim_owner(owner).await.unwrap();
        *state.owner_user_id.write().await = Some(owner as i64);
        let row = json!({"userId": admin, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": owner});
        state.wdb.ingest_event("rbac", "assign_role", &row).await.unwrap();
        let (key, _) = state.bot_registry.create(bot).await.unwrap();
        let app = Self::router(&state);
        Self { dir, state, app, owner, admin, anna, ben, outsider, guest, bot, bot_key: format!("Bot {key}") }
    }

    fn router(state: &Arc<AppState>) -> Router {
        create_api_router(state.clone())
            .with_state(state.clone())
            .layer(wabi_server::socketio::create_socket_layer(state.clone()))
    }

    /// The server as it would come back if the machine stopped right now: a
    /// second one on a copy of what is on the disk.
    pub async fn after_a_crash(&self) -> Self {
        let dir = tempfile::tempdir().unwrap();
        copy(self.dir.path(), dir.path());
        self.on(dir).await
    }

    /// A second server on a copy of all files, with another folder `wabidb` beside them.
    pub async fn with_database(&self, database: &Path) -> Self {
        let dir = tempfile::tempdir().unwrap();
        copy(self.dir.path(), dir.path());
        let to = dir.path().join("wabidb");
        std::fs::remove_dir_all(&to).unwrap();
        std::fs::create_dir(&to).unwrap();
        copy(database, &to);
        self.on(dir).await
    }

    pub async fn on(&self, dir: tempfile::TempDir) -> Self {
        let state = open_state(dir.path()).await;
        *state.owner_user_id.write().await = Some(self.owner as i64);
        let app = Self::router(&state);
        Self { dir, state, app, bot_key: self.bot_key.clone(), ..*self }
    }

    pub fn file(&self, name: &str) -> std::path::PathBuf {
        self.dir.path().join(name)
    }

    pub fn token(&self, user: u64) -> String {
        let iat = chrono::Utc::now().timestamp();
        jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &JwtClaims {
                sub: user.to_string(),
                username: format!("user-{user}"),
                is_guest: user == self.guest,
                exp: iat + 3600,
                iat,
                jti: uuid::Uuid::new_v4().to_string(),
                stepup: false,
                token_type: "access".into(),
            },
            &jsonwebtoken::EncodingKey::from_secret(self.state.config.jwt_secret.as_bytes()),
        )
        .unwrap()
    }

    pub async fn call(&self, method: &str, path: &str, user: u64, body: Value) -> (StatusCode, Value) {
        let credential = if user == self.bot { self.bot_key.clone() } else { format!("Bearer {}", self.token(user)) };
        let mut request = Request::builder().method(method).uri(path).header("authorization", credential);
        let body = if body.is_null() {
            Body::empty()
        } else {
            request = request.header("content-type", "application/json");
            Body::from(body.to_string())
        };
        let response = self.app.clone().oneshot(request.body(body).unwrap()).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
    }

    pub async fn get(&self, path: &str, user: u64) -> (StatusCode, Value) {
        self.call("GET", path, user, Value::Null).await
    }

    pub async fn dm(&self, one: u64, other: u64) -> String {
        let mut people = [format!("user-{one}"), format!("user-{other}")];
        people.sort();
        let id = format!("dm-{}", people.join("-"));
        self.state.wdb.create_dm_channel(&id, "a DM", Some(&people), one as i64).await.unwrap();
        id
    }

    /// Somebody leaves a group in their app.
    pub async fn leave_group(&self, group: &str, user: u64) {
        let state = self.state.wdb.engine().projection_state();
        let revision = wabidb::projections::channel_members::ChannelMembersProjection::revision(state, group).unwrap();
        let change = json!({"requestId": uuid::Uuid::new_v4(), "channelId": group, "expectedRevision": revision.to_string()});
        let (_, answer) = self.socket(user).await.ask("leave-group", change, &["group-operation-result"]).await;
        assert_eq!(answer["ok"], true, "{answer}");
    }

    pub async fn say(&self, room: &str, user: u64, text: &str) -> String {
        self.state.wdb.send_message(room, user, text, false, &[]).await.unwrap()
    }

    /// Upload a file into a room the way the app does; its stored name.
    pub async fn upload(&self, room: &str, user: u64, bytes: &'static [u8]) -> String {
        let (status, begun) = self.call("POST", "/upload/resumable/init", user, json!({
            "fileName": "canary.txt", "fileSize": bytes.len(), "mimeType": "text/plain", "channelId": room})).await;
        assert_eq!(status, StatusCode::OK, "{begun}");
        let (id, token) = (begun["uploadId"].as_str().unwrap(), begun["uploadToken"].as_str().unwrap());
        let chunk = Request::builder().method("PUT").uri(format!("/upload/resumable/chunk?uploadId={id}&offset=0"))
            .header("authorization", format!("Bearer {}", self.token(user))).header("x-upload-token", token)
            .body(Body::from(bytes)).unwrap();
        assert_eq!(self.app.clone().oneshot(chunk).await.unwrap().status(), StatusCode::OK);
        let (status, done) = self.call("POST", "/upload/resumable/complete", user, json!({"uploadId": id, "uploadToken": token})).await;
        assert_eq!(status, StatusCode::OK, "{done}");
        done["fileUrl"].as_str().unwrap().strip_prefix("/uploads/").unwrap().to_owned()
    }

    pub async fn socket(&self, user: u64) -> Socket {
        Socket::connect(&self.app, &self.token(user)).await
    }

    /// `socket` of an app that calls the server by this address (`Host`).
    pub async fn socket_at(&self, host: &str, user: u64) -> Socket {
        let host: axum::http::HeaderValue = host.parse().unwrap();
        let app = self.app.clone().layer(axum::middleware::from_fn(move |mut request: Request<Body>, next: axum::middleware::Next| {
            request.headers_mut().insert("host", host.clone());
            next.run(request)
        }));
        Socket::connect(&app, &self.token(user)).await
    }

    pub async fn restrict(&self, room: &str, user: u64) {
        let until = chrono::Utc::now().timestamp() as u64 + 600;
        self.state.get_blacklist().await.unwrap().restrict_channel(room, user as i64, "timeout", Some(until)).await.unwrap();
    }
}

fn copy(from: &Path, to: &Path) {
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            std::fs::create_dir_all(&target).unwrap();
            copy(&entry.path(), &target);
        } else if entry.file_type().unwrap().is_file() {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

pub struct Socket {
    app: Router,
    sid: String,
    pub events: Vec<Value>,
}

impl Socket {
    async fn transport(app: &Router, method: Method, path: &str, body: String) -> String {
        let response = app.clone()
            .oneshot(Request::builder().method(method).uri(path).header("content-type", "text/plain;charset=UTF-8").body(Body::from(body)).unwrap())
            .await.unwrap();
        let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024).await.unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    fn path(&self) -> String {
        format!("/socket.io/?EIO=4&transport=polling&sid={}", self.sid)
    }

    /// Ask for a live connection with this key; the client and what it was told.
    pub async fn knock(app: &Router, token: &str) -> (Self, String) {
        let open = Self::transport(app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self { app: app.clone(), sid: handshake["sid"].as_str().unwrap().into(), events: vec![] };
        Self::transport(app, Method::POST, &client.path(), format!("40{}", json!({"token": token}))).await;
        let answer = socket_connect::within_connect_deadline(async {
            for _ in 0..20 {
                let batch = Self::transport(app, Method::GET, &client.path(), String::new()).await;
                let read = socket_connect::read_connect_batch(&batch, &mut client.events);
                for _ in 0..read.pings {
                    Self::transport(app, Method::POST, &client.path(), "3".into()).await;
                }
                if let Some(answer) = read.answer {
                    return answer;
                }
            }
            panic!("no namespace connect packet");
        }).await;
        (client, answer.to_string())
    }

    async fn connect(app: &Router, token: &str) -> Self {
        let (mut client, answer) = Self::knock(app, token).await;
        socket_connect::accepted_socket_id(&answer).unwrap_or_else(|| panic!("namespace connect refused: {answer}"));
        client.emit("join", json!("name")).await;
        client.first(&["init"]).await;
        client
    }

    /// The connection ends, as when an app is closed.
    pub async fn close(self) {
        Self::transport(&self.app, Method::POST, &self.path(), "41".into()).await;
    }

    /// The line itself ends, not only what runs on it.
    pub async fn hang_up(self) {
        Self::transport(&self.app, Method::POST, &self.path(), "1".into()).await;
    }

    pub async fn emit(&self, event: &str, data: Value) {
        Self::transport(&self.app, Method::POST, &self.path(), format!("42{}", json!([event, data]))).await;
    }

    async fn poll(&mut self) {
        let batch = tokio::time::timeout(Duration::from_secs(20), Self::transport(&self.app, Method::GET, &self.path(), String::new()))
            .await.expect("the server sent nothing");
        for packet in batch.split('\u{1e}') {
            if let Some(payload) = packet.strip_prefix("42") {
                self.events.push(serde_json::from_str(payload).unwrap());
            } else if packet == "2" {
                Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await;
            }
        }
    }

    /// The first of these events, as (name, payload).
    pub async fn first(&mut self, names: &[&str]) -> (String, Value) {
        for _ in 0..40 {
            if let Some(index) = self.events.iter().position(|event| names.iter().any(|name| event[0] == *name)) {
                let event = self.events.remove(index);
                return (event[0].as_str().unwrap().into(), event[1].clone());
            }
            self.poll().await;
        }
        panic!("none of {names:?}: {:?}", self.events);
    }

    /// Emit and wait for one of the answers.
    pub async fn ask(&mut self, event: &str, data: Value, answers: &[&str]) -> (String, Value) {
        self.emit(event, data).await;
        self.first(answers).await
    }

    /// Everything the server sent so far has arrived. Returns it and forgets it.
    pub async fn drain(&mut self) -> Vec<Value> {
        let mark = uuid::Uuid::new_v4().to_string();
        self.emit("wabidb-ping", json!({ "t": mark })).await;
        loop {
            if let Some(index) = self.events.iter().position(|event| event[0] == "wabidb-pong" && event[1]["t"] == json!(mark)) {
                self.events.remove(index);
                return std::mem::take(&mut self.events);
            }
            self.poll().await;
        }
    }

    pub async fn heard(&mut self, name: &str) -> Vec<Value> {
        self.drain().await.into_iter().filter(|event| event[0] == name).map(|event| event[1].clone()).collect()
    }
}
