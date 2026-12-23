//! One server with people of every rank, two Projects and bots, for the tests of the AI guardrails.
#![allow(dead_code)]

use std::{path::Path, sync::Arc};

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request},
    Router,
};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::{JwtClaims, STEPUP_TTL_SECONDS},
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

#[path = "writer_drain.rs"]
mod writer_drain;

pub struct Bot {
    pub id: u64,
    pub key: String,
}

pub struct World {
    pub dir: tempfile::TempDir,
    pub state: Arc<AppState>,
    pub app: Router,
    pub owner: u64,
    pub admin: u64,
    pub moderator: u64,
    pub hana: u64,
    pub milo: u64,
    /// A Project with everybody in it, and one with only Hana and the owner.
    pub project: String,
    pub other: String,
}

pub fn config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "guardrail-test-only".into(),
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

pub async fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(dir.path())).await.unwrap());
    state.set_addon_enabled("project-workers", true).await.unwrap();
    let mut people = vec![];
    for name in ["owner", "admin", "moderator", "hana", "milo"] {
        people.push(state.wdb.create_user(name, None, "x").await.unwrap());
    }
    let [owner, admin, moderator, hana, milo] = people[..] else { unreachable!() };
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    for (id, role) in [(admin, "Admin"), (moderator, "Moderator")] {
        let given = json!({"userId": id, "workspaceId": "default-workspace", "role": role, "assignedBy": owner});
        state.wdb.ingest_event("rbac", "assign_role", &given).await.unwrap();
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let mut w = World { dir, state, app, owner, admin, moderator, hana, milo, project: String::new(), other: String::new() };
    w.project = w.room("Garden", ChannelKind::Planning, &people).await;
    w.other = w.room("Kitchen", ChannelKind::Planning, &[owner, hana]).await;
    w
}

impl World {
    /// The same data in a new process, as far as one test can.
    pub async fn restart(self) -> Self {
        let World { dir, state, app, owner, admin, moderator, hana, milo, project, other } = self;
        drop(app);
        drop(state);
        let state = Arc::new(writer_drain::app_state(&config(dir.path())).await.unwrap());
        *state.owner_user_id.write().await = Some(owner as i64);
        let app = create_api_router(state.clone()).with_state(state.clone());
        World { dir, state, app, owner, admin, moderator, hana, milo, project, other }
    }

    /// What a new server finds when this one ends with its live connections open.
    pub async fn after_a_crash(self) -> Self {
        fn copy(from: &Path, to: &Path) {
            for entry in std::fs::read_dir(from).unwrap() {
                let entry = entry.unwrap();
                let target = to.join(entry.file_name());
                if entry.file_type().unwrap().is_dir() {
                    std::fs::create_dir_all(&target).unwrap();
                    copy(&entry.path(), &target);
                } else {
                    std::fs::copy(entry.path(), target).unwrap();
                }
            }
        }
        let dir = tempfile::tempdir().unwrap();
        copy(self.dir.path(), dir.path());
        let state = Arc::new(AppState::new(config(dir.path())).await.unwrap());
        *state.owner_user_id.write().await = Some(self.owner as i64);
        let app = create_api_router(state.clone()).with_state(state.clone());
        World { dir, state, app, ..self }
    }

    pub async fn room(&self, name: &str, kind: ChannelKind, people: &[u64]) -> String {
        let room = self.state.wdb.create_channel(name, kind, self.owner, false).await.unwrap();
        for id in people {
            self.join(&room, *id).await;
        }
        room
    }

    pub async fn join(&self, room: &str, id: u64) {
        self.state.wdb.add_channel_member(room, id, MemberRole::Member).await.unwrap();
    }

    pub async fn leave(&self, room: &str, id: u64) {
        self.state.wdb.remove_channel_member(room, id).await.unwrap();
    }

    /// While guest access is closed, as on a new server, every live connection of a guest is
    /// ended, and the server looks for them as soon as it takes connections. Before that:
    pub async fn open_to_guests(&self) {
        let policy = json!({"mode": "open", "allowGuest": true, "allowRegister": true, "emailVerifyRequired": false});
        let (status, answer) = self.proven(Method::POST, "/admin/policies/auth_policy", policy).await;
        assert_eq!(status, 200, "{answer}");
    }

    pub async fn guest(&self, name: &str, room: &str) -> u64 {
        let id = self.state.wdb.create_user(name, None, "").await.unwrap();
        self.join(room, id).await;
        id
    }

    /// A bot in these rooms.
    pub async fn bot(&self, name: &str, rooms: &[&str]) -> Bot {
        let id = self.state.wdb.create_user(name, None, "x").await.unwrap();
        let (key, _) = self.state.bot_registry.create(id).await.unwrap();
        for room in rooms {
            self.join(room, id).await;
        }
        Bot { id, key: format!("Bot {key}") }
    }

    fn token(&self, id: u64, is_guest: bool, stepup: bool) -> String {
        let now = chrono::Utc::now().timestamp();
        let claims = JwtClaims {
            sub: id.to_string(),
            username: format!("user-{id}"),
            is_guest,
            exp: now + if stepup { STEPUP_TTL_SECONDS } else { 3600 },
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup,
            token_type: "access".into(),
        };
        let key = jsonwebtoken::EncodingKey::from_secret(self.state.config.jwt_secret.as_bytes());
        jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &key).unwrap()
    }

    pub fn person(&self, id: u64) -> String {
        format!("Bearer {}", self.token(id, false, false))
    }

    pub fn as_guest(&self, id: u64) -> String {
        format!("Bearer {}", self.token(id, true, false))
    }

    pub async fn call(&self, method: Method, path: &str, who: &str, body: Value) -> (u16, Value) {
        call(self.app.clone(), method, path, who, None, body).await
    }

    /// As the owner, with the password asked a moment ago.
    pub async fn proven(&self, method: Method, path: &str, body: Value) -> (u16, Value) {
        let proof = self.token(self.owner, false, true);
        call(self.app.clone(), method, path, &self.person(self.owner), Some(proof), body).await
    }

    pub async fn mark(&self, bot: &Bot, member: Option<u64>) -> (u16, Value) {
        self.call(Method::POST, "/bot/sponsor", &self.person(self.owner), json!({"botUserId": bot.id, "sponsorUserId": member})).await
    }

    pub async fn share(&self, who: u64, bot: &Bot, project: &str, shared: bool) -> (u16, Value) {
        let body = json!({"botUserId": bot.id, "channelId": project, "shared": shared});
        self.call(Method::POST, "/bot/sponsor/share", &self.person(who), body).await
    }

    /// Give this bot a computer that runs in this Project.
    pub async fn computer(&self, bot: &Bot, project: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let body = json!({"workerId": id, "name": "Computer", "harness": "api_worker", "provider": "test", "model": "test"});
        let (status, answer) = self.call(Method::POST, &format!("/projects/{project}/workers"), &bot.key, body).await;
        assert_eq!(status, 200, "{answer}");
        id
    }

    pub async fn ask(&self, who: u64, bot: &Bot, project: &str, more: Value) -> (u16, Value) {
        let mut body = json!({"operationId": uuid::Uuid::new_v4(), "botUserId": bot.id, "mode": "work", "prompt": "Water the plants", "providerConsent": true});
        for (key, value) in more.as_object().into_iter().flatten() {
            body[key] = value.clone();
        }
        self.call(Method::POST, &format!("/projects/{project}/runs"), &self.person(who), body).await
    }

    /// `ask` that has to work.
    pub async fn asked(&self, who: u64, bot: &Bot, more: Value) -> Value {
        let (status, run) = self.ask(who, bot, &self.project, more).await;
        assert_eq!(status, 200, "{run}");
        run
    }

    pub async fn control(&self, who: u64, run: &Value, action: &str, computer: Option<&str>) -> (u16, Value) {
        let mut body = json!({"expectedRevision": self.stored(run)["revision"], "action": action});
        if let Some(computer) = computer {
            body["workerId"] = json!(computer);
        }
        self.call(Method::POST, &format!("{}/control", run_path(run)), &self.person(who), body).await
    }

    pub async fn claim(&self, bot: &Bot, run: &Value, computer: Option<&str>) -> (u16, Value) {
        let mut body = json!({"expectedRevision": self.stored(run)["revision"], "provider": "test", "model": "test"});
        if let Some(computer) = computer {
            body["workerId"] = json!(computer);
        }
        self.call(Method::POST, &format!("{}/claim", run_path(run)), &bot.key, body).await
    }

    pub async fn step(&self, bot: &Bot, run: &Value, tool: &str, arguments: Value) -> (u16, Value) {
        self.step_again(bot, run, &uuid::Uuid::new_v4().to_string(), tool, arguments).await
    }

    pub async fn step_again(&self, bot: &Bot, run: &Value, operation: &str, tool: &str, arguments: Value) -> (u16, Value) {
        let now = self.stored(run);
        let mut body = json!({"expectedRevision": now["revision"], "attempt": now["attempt"], "operationId": operation, "tool": tool, "arguments": arguments});
        if !now["workerId"].is_null() {
            body["workerId"] = now["workerId"].clone();
        }
        self.call(Method::POST, &format!("{}/step", run_path(run)), &bot.key, body).await
    }

    /// The run as it is stored.
    pub fn stored(&self, run: &Value) -> Value {
        json!(self.state.wdb.project_run(run["channelId"].as_str().unwrap(), run["runId"].as_str().unwrap()).unwrap().unwrap())
    }

    /// The computer that has the run was not heard from for a long time.
    pub async fn lose_contact(&self, run: &Value) {
        let mut stored = self.state.wdb.project_run(run["channelId"].as_str().unwrap(), run["runId"].as_str().unwrap()).unwrap().unwrap();
        stored.lease_until_micros = 1;
        self.state.wdb.save_project_run(&stored, self.owner).await.unwrap();
        if let Some(id) = &stored.worker_id {
            let mut computer = self.state.wdb.project_worker(&stored.channel_id, id).unwrap().unwrap();
            computer.last_seen_micros = 1;
            self.state.wdb.save_project_worker(&computer, computer.bot_user_id).await.unwrap();
        }
    }

    pub fn file(&self, name: &str) -> std::path::PathBuf {
        self.dir.path().join(name)
    }

    /// Save both limits for what AIs write outside chat, as the owner's page does.
    pub async fn limits(&self, wait_after: u32, writes: u32) {
        let body = json!({"forumWaitAfter": wait_after, "writesPerMinutePerRoom": writes});
        let (status, answer) = self.call(Method::POST, "/admin/policies/bot_surface_limits", &self.person(self.owner), body).await;
        assert_eq!(status, 200, "{answer}");
    }

    /// The bot log as the owner reads it.
    pub async fn log(&self, bot: u64) -> Vec<Value> {
        let (status, answer) = self.call(Method::GET, &format!("/bot/audit?botUserId={bot}&limit=1000"), &self.person(self.owner), Value::Null).await;
        assert_eq!(status, 200, "{answer}");
        answer["entries"].as_array().unwrap().clone()
    }
}

pub async fn call(app: Router, method: Method, path: &str, who: &str, proof: Option<String>, body: Value) -> (u16, Value) {
    let mut request = Request::builder().method(method).uri(path).header("authorization", who).header("content-type", "application/json");
    if let Some(proof) = proof {
        request = request.header("x-stepup-token", proof);
    }
    let response = app.oneshot(request.body(Body::from(body.to_string())).unwrap()).await.unwrap();
    let status = response.status().as_u16();
    let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
}

pub fn run_path(run: &Value) -> String {
    format!("/projects/{}/runs/{}", run["channelId"].as_str().unwrap(), run["runId"].as_str().unwrap())
}
