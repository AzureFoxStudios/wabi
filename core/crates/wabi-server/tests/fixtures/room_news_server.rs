//! A server full of listeners: an owner, staff, members with and without a
//! role and a guest, each with a device that stays connected; and a bot and the
//! account of an AI connection, which get no live connection and so hear nothing.
//! All accounts are fixtures.
#![allow(dead_code)]
#[path = "socket_client.rs"]
mod socket_client;

use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};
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

pub use socket_client::Client;

/// Every live event that is about a room or about who may open one.
const NEWS: &[&str] = &[
    "channel-created", "channel-updated", "channel-deleted", "channels-reordered", "channel-access-revoked",
    "channel-access-policy-updated", "ai-space-updated", "ai-space-default-updated", "breakout-rooms-created",
    "breakout-rooms-closed", "auth-revoked",
];

pub struct Server {
    pub dir: tempfile::TempDir,
    pub state: Arc<AppState>,
    pub app: Router,
    pub owner: u64,
    pub admin: u64,
    pub moderator: u64,
    /// Holds the role `kiwi`.
    pub holder: u64,
    pub member: u64,
    pub guest: u64,
    pub bot: u64,
    pub ai: u64,
    /// Staff give it.
    pub kiwi: String,
    /// Anybody may pick it.
    pub banana: String,
}

impl Server {
    pub async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        std::fs::write(path.join("admin_policies.json"), r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#).unwrap();
        let state = Arc::new(
            AppState::new(ServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                data_dir: path.to_string_lossy().into_owned(),
                uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
                jwt_secret: "room-news-contract-only".into(),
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
        );
        let mut ids = Vec::new();
        for name in ["owner", "admin", "moderator", "holder", "member", "guest", "helper-bot", "ai-app"] {
            let hash = if name == "guest" { "" } else { "registered-test-hash" };
            ids.push(state.wdb.create_user(name, None, hash).await.unwrap());
        }
        let [owner, admin, moderator, holder, member, guest, bot, ai] = ids[..] else { unreachable!() };
        state.wdb.claim_owner(owner).await.unwrap();
        *state.owner_user_id.write().await = Some(owner as i64);
        for (user, role) in [(admin, "Admin"), (moderator, "Moderator")] {
            let row = json!({"userId": user, "workspaceId": "default-workspace", "role": role, "assignedBy": owner});
            state.wdb.ingest_event("rbac", "assign_role", &row).await.unwrap();
        }
        // The account of an AI connection stands in the same registry as a bot.
        for bot in [bot, ai] {
            state.bot_registry.create(bot).await.unwrap();
        }
        let app = create_api_router(state.clone())
            .with_state(state.clone())
            .layer(wabi_server::socketio::create_socket_layer(state.clone()));
        let role = || format!("community-{}", uuid::Uuid::new_v4());
        let server = Self {
            dir, state, app, owner, admin, moderator, holder, member, guest, bot, ai, kiwi: role(), banana: role(),
        };
        server.save_roles(json!({})).await;
        server.ok(owner, "PUT", &format!("/server-center/members/{holder}/roles"), json!({"roleIds": [server.kiwi]})).await;
        server
    }

    /// Save the two roles and which rooms need one.
    pub async fn save_roles(&self, channel_roles: Value) -> Value {
        let now = self.ok(self.owner, "GET", "/server-center/community-roles", json!(null)).await;
        let role = |id: &str, name: &str, pick: bool| json!({"id": id, "name": name, "description": "", "selfAssignable": pick});
        self.ok(self.owner, "PUT", "/server-center/community-roles", json!({
            "expectedRevision": now["revision"],
            "roles": [role(&self.kiwi, "kiwi", false), role(&self.banana, "banana", true)],
            "channelRoles": channel_roles,
        })).await
    }

    pub async fn gate(&self, room: &str, role: Value) {
        self.ok(self.owner, "PUT", &format!("/server-center/channel-gates/{room}"), json!({"minRole": role})).await;
    }

    pub async fn human(&self, room: &str) {
        self.ok(self.owner, "PUT", &format!("/server-center/ai-spaces/{room}"), json!({"mode": "human"})).await;
    }

    /// A room every account below the staff belongs to.
    pub async fn room(&self, name: &str, kind: ChannelKind) -> String {
        let room = self.state.wdb.create_channel(name, kind, self.owner, false).await.unwrap();
        for user in [self.holder, self.member, self.guest, self.bot, self.ai] {
            self.join(&room, user).await;
        }
        room
    }

    pub async fn join(&self, room: &str, user: u64) {
        self.state.wdb.add_channel_member(room, user, MemberRole::Member).await.unwrap();
    }

    pub async fn put_in(&self, room: &str, parent: &str) {
        self.state.wdb.update_channel(room, &json!({"parent_id": parent}), self.owner).await.unwrap();
    }

    fn token(&self, user: u64, stepup: bool) -> String {
        let iat = chrono::Utc::now().timestamp();
        jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &JwtClaims {
                sub: user.to_string(),
                username: format!("user-{user}"),
                is_guest: user == self.guest,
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
        format!("Bearer {}", self.token(user, false))
    }

    pub fn stepup(&self, user: u64) -> String {
        self.token(user, true)
    }

    pub async fn call(&self, user: u64, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
        self.call_with(&self.bearer(user), method, path, body).await
    }

    pub async fn call_with(&self, credential: &str, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("authorization", credential)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
    }

    pub async fn ok(&self, user: u64, method: &str, path: &str, body: Value) -> Value {
        let (status, answer) = self.call(user, method, path, body).await;
        assert_eq!(status, StatusCode::OK, "{method} {path}: {answer}");
        answer
    }

    pub async fn connect(&self, user: u64) -> Client {
        Client::connect(&self.app, &self.bearer(user)).await
    }

    /// The account of a bot gets no live connection, also not with a good token.
    pub async fn turned_away(&self, bot: u64) {
        let answer = Client::knock(&self.app, &self.bearer(bot)).await.1;
        assert!(answer.starts_with("44"), "a bot is connected: {answer}");
    }

    /// The device, and the first state it was sent.
    pub async fn connect_with_init(&self, user: u64) -> (Client, Value) {
        let mut client = self.connect(user).await;
        client.emit("join", json!("again")).await;
        let init = client.event("init").await;
        (client, init)
    }

    /// Everybody listens from now on who can. The bots cannot.
    pub async fn listen(&self) -> Listeners {
        self.turned_away(self.bot).await;
        self.turned_away(self.ai).await;
        let mut clients = BTreeMap::new();
        for (name, user) in [
            ("owner", self.owner), ("admin", self.admin), ("moderator", self.moderator), ("holder", self.holder),
            ("member", self.member), ("guest", self.guest),
        ] {
            clients.insert(name, self.connect(user).await);
        }
        Listeners { clients }
    }

    /// The ids in this account's room list, from the list itself.
    pub async fn list_of(&self, user: u64) -> Vec<String> {
        let rooms = wabi_server::channel_access::discoverable_channels(&self.state, user as i64).await.unwrap();
        rooms.into_iter().map(|room| room.channel_id).collect()
    }
}

pub const EVERYBODY: [&str; 6] = ["owner", "admin", "moderator", "holder", "member", "guest"];
pub const STAFF: [&str; 3] = ["owner", "admin", "moderator"];

pub struct Listeners {
    pub clients: BTreeMap<&'static str, Client>,
}

pub fn is_news(event: &Value) -> bool {
    NEWS.iter().any(|name| event[0] == *name)
}

impl Listeners {
    pub fn of(&mut self, name: &str) -> &mut Client {
        self.clients.get_mut(name).unwrap()
    }

    /// Everything about rooms each of them was sent since the last time,
    /// complete, and in a fixed order.
    pub async fn news(&mut self) -> BTreeMap<&'static str, Vec<Value>> {
        let mut heard = BTreeMap::new();
        for (name, client) in &mut self.clients {
            client.settle().await;
            let mut events: Vec<Value> = std::mem::take(&mut client.events).into_iter().filter(is_news).collect();
            events.sort_by_key(Value::to_string);
            heard.insert(*name, events);
        }
        heard
    }

    /// `expected` is what each of them hears; nobody who is not named hears
    /// anything. The whole payload is compared.
    pub async fn heard_exactly(&mut self, what: &str, expected: &[(&[&'static str], Vec<Value>)]) {
        let heard = self.news().await;
        let mut wanted: BTreeMap<&'static str, Vec<Value>> = heard.keys().map(|name| (*name, vec![])).collect();
        for (names, events) in expected {
            for name in *names {
                wanted.get_mut(name).unwrap().extend(events.iter().cloned());
            }
        }
        for (name, events) in &mut wanted {
            events.sort_by_key(Value::to_string);
            assert_eq!(&heard[name], events, "{what}: what {name} heard (left) and should have heard (right)");
        }
    }
}
