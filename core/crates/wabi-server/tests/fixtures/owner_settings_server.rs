//! A server with an owner, two admins, a moderator and a member, for the
//! settings only the owner changes. All accounts and tokens are fixtures.
#![allow(dead_code)]
#[path = "writer_drain.rs"]
mod writer_drain;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{net::SocketAddr, path::PathBuf, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

pub struct Server {
    pub dir: tempfile::TempDir,
    pub state: Arc<AppState>,
    pub app: Router,
    pub owner: u64,
    pub admin: u64,
    /// An admin only by the operator's `admin_user_ids` list.
    pub config_admin: u64,
    pub moderator: u64,
    pub member: u64,
}

impl Server {
    pub async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let mut config = ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "owner-settings-contract-only".into(),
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
        };
        let state = AppState::new(config.clone()).await.unwrap();
        let mut ids = vec![];
        for name in ["Ronin", "admin", "config-admin", "moderator", "alice"] {
            ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
        }
        state.wdb.claim_owner(ids[0]).await.unwrap();
        *state.owner_user_id.write().await = Some(ids[0] as i64);
        for (user, role) in [(ids[1], "Admin"), (ids[3], "Moderator")] {
            state
                .wdb
                .ingest_event(
                    "rbac",
                    "assign_role",
                    &json!({"userId": user, "workspaceId": "default-workspace", "role": role, "assignedBy": ids[0]}),
                )
                .await
                .unwrap();
        }
        // The operator's list names an account, so it is written down once the
        // account exists.
        config.admin_user_ids = vec![ids[2] as i64];
        drop(state);
        let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
        let app = create_api_router(state.clone())
            .with_state(state.clone())
            .layer(wabi_server::socketio::create_socket_layer(state.clone()));
        Self { dir, state, app, owner: ids[0], admin: ids[1], config_admin: ids[2], moderator: ids[3], member: ids[4] }
    }

    pub fn policies(&self) -> PathBuf {
        self.dir.path().join("admin_policies.json")
    }

    pub fn bearer(&self, uid: u64) -> String {
        let now = chrono::Utc::now().timestamp();
        let token = jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &JwtClaims {
                sub: uid.to_string(),
                username: format!("user-{uid}"),
                is_guest: false,
                exp: now + 3600,
                iat: now,
                jti: uuid::Uuid::new_v4().to_string(),
                stepup: false,
                token_type: "access".into(),
            },
            &jsonwebtoken::EncodingKey::from_secret(self.state.config.jwt_secret.as_bytes()),
        )
        .unwrap();
        format!("Bearer {token}")
    }

    pub async fn call(&self, method: Method, path: &str, credential: Option<&str>, body: Value) -> (StatusCode, Value) {
        // Joins are counted per address, so each request comes from its own.
        static NEXT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(1);
        let [a, b] = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed).to_be_bytes();
        let mut request = Request::builder().method(method).uri(path).header("content-type", "application/json");
        if let Some(credential) = credential {
            request = request.header("authorization", credential);
        }
        let mut request = request.body(Body::from(body.to_string())).unwrap();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([10, 9, a, b], 42001))));
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
    }

    pub async fn as_user(&self, uid: u64, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        self.call(method, path, Some(&self.bearer(uid)), body).await
    }
}
