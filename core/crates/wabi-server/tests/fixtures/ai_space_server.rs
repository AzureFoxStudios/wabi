//! A throwaway server for the AI-space tests: an owner, staff, a member and a
//! bot key, all made up, and the ordinary routes they call.
#![allow(dead_code)]
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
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

pub struct Server {
    pub dir: tempfile::TempDir,
    pub state: Arc<AppState>,
    pub app: Router,
    pub owner: u64,
    pub admin: u64,
    pub moderator: u64,
    pub member: u64,
    pub bot: u64,
    pub bot_key: String,
}

pub async fn open_state(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "ai-space-contract-only".into(),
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

impl Server {
    pub async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let state = open_state(dir.path()).await;
        let mut ids = Vec::new();
        for name in ["owner", "admin", "moderator", "member", "helper-bot"] {
            ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
        }
        let [owner, admin, moderator, member, bot] = ids[..] else { unreachable!() };
        state.wdb.claim_owner(owner).await.unwrap();
        *state.owner_user_id.write().await = Some(owner as i64);
        for (user, role) in [(admin, "Admin"), (moderator, "Moderator")] {
            let row = json!({"userId": user, "workspaceId": "default-workspace", "role": role, "assignedBy": owner});
            state.wdb.ingest_event("rbac", "assign_role", &row).await.unwrap();
        }
        let (key, _) = state.bot_registry.create(bot).await.unwrap();
        let app = create_api_router(state.clone()).with_state(state.clone());
        Self { dir, state, app, owner, admin, moderator, member, bot, bot_key: format!("Bot {key}") }
    }

    /// A room that holds the member and the bot.
    pub async fn room(&self, name: &str, kind: ChannelKind) -> String {
        let room = self.state.wdb.create_channel(name, kind, self.owner, false).await.unwrap();
        for user in [self.member, self.bot] {
            self.state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
        }
        room
    }

    fn token(&self, user: u64, is_guest: bool, stepup: bool, age: i64) -> String {
        let iat = chrono::Utc::now().timestamp() - age;
        jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &JwtClaims {
                sub: user.to_string(),
                username: format!("user-{user}"),
                is_guest,
                exp: iat + 600,
                iat,
                jti: uuid::Uuid::new_v4().to_string(),
                stepup,
                token_type: "access".into(),
            },
            &jsonwebtoken::EncodingKey::from_secret(self.state.config.jwt_secret.as_bytes()),
        )
        .unwrap()
    }

    pub fn bearer(&self, user: u64) -> String {
        format!("Bearer {}", self.token(user, false, false, 0))
    }

    pub fn guest_bearer(&self, user: u64) -> String {
        format!("Bearer {}", self.token(user, true, false, 0))
    }

    /// The owner's password confirmation, made `age` seconds ago.
    pub fn stepup(&self, age: i64) -> String {
        self.token(self.owner, false, true, age)
    }

    pub async fn raw(&self, request: Request<Body>) -> (StatusCode, Vec<u8>) {
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        (status, to_bytes(response.into_body(), 4 * 1024 * 1024).await.unwrap().to_vec())
    }

    pub async fn call(&self, method: &str, path: &str, credential: &str, body: Value) -> (StatusCode, Value) {
        self.call_stepped_up(method, path, credential, None, body).await
    }

    pub async fn call_stepped_up(
        &self,
        method: &str,
        path: &str,
        credential: &str,
        stepup: Option<&str>,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("authorization", credential)
            .header("content-type", "application/json");
        if let Some(stepup) = stepup {
            request = request.header("x-stepup-token", stepup);
        }
        let (status, bytes) = self.raw(request.body(Body::from(body.to_string())).unwrap()).await;
        let value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
        (status, value)
    }

    pub async fn get(&self, path: &str, credential: &str) -> (StatusCode, Value) {
        self.call("GET", path, credential, json!(null)).await
    }

    /// Mark a room as the owner. `mode` is "human", "ai" or null.
    pub async fn mark(&self, room: &str, mode: Value) -> Value {
        let path = format!("/server-center/ai-spaces/{room}");
        let (status, body) = self.call("PUT", &path, &self.bearer(self.owner), json!({ "mode": mode })).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }
}
