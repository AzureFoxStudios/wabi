//! Guests may link a picture and a banner until the owner says no (owner's answer 7).
//! The generic guest picture and banner are shown where a guest has none of its own.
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

async fn server(path: &Path) -> Arc<AppState> {
    configured_server(path, vec![]).await
}

async fn configured_server(path: &Path, admin_user_ids: Vec<i64>) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "profile-appearance-contract-only".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test".into(),
            is_primary: true,
            server_role: ServerRole::Authority,
            authority_url: None,
            admin_user_ids,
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

fn token(state: &AppState, uid: u64) -> String {
    signed(state, uid, false)
}

fn guest_token(state: &AppState, uid: u64) -> String {
    signed(state, uid, true)
}

fn signed(state: &AppState, uid: u64, is_guest: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest,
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

fn router(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

struct Client {
    app: Router,
    sid: String,
    events: Vec<Value>,
    init: Value,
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
    /// The `40…`/`44…` packet answering the connect POST. Pings that share or
    /// precede it are answered and events are kept (fixtures/socket_connect.rs).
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
            init: Value::Null,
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
        // Namespace acceptance is not the application's initialized state.
        // Match the real client: finish join/init before issuing profile saves.
        client.emit("join", json!("test client")).await;
        client.init = client.event("init").await;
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
}

async fn http(
    app: &Router,
    token: &str,
    method: Method,
    path: &str,
    body: Value,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 16 * 1024 * 1024)
        .await
        .unwrap();
    let body = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({"raw":String::from_utf8_lossy(&bytes)}));
    (status, body)
}


const OWN: &str = "https://pictures.example/guest-own.png";
const OWN_BANNER: &str = "https://pictures.example/guest-own-banner.png";
const GENERIC: &str = "/uploads/guest.png";
const GENERIC_BANNER: &str = "/uploads/guest-banner.png";

struct Server {
    dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: String,
    admin: String,
    member: String,
    member_id: u64,
    guest: String,
    guest_id: u64,
}

impl Server {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        // The policy store holds the owner's join setting too; guests are allowed in.
        std::fs::write(dir.path().join("admin_policies.json"), OPEN_TO_GUESTS).unwrap();
        let state = configured_server(dir.path(), vec![]).await;
        let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
        let admin = state.wdb.create_user("helper", None, "registered-test-hash").await.unwrap();
        let member_id = state.wdb.create_user("member", None, "registered-test-hash").await.unwrap();
        let guest_id = state.wdb.create_user("Guest_visitor", None, "").await.unwrap();
        state.wdb.claim_owner(owner).await.unwrap();
        *state.owner_user_id.write().await = Some(owner as i64);
        state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": admin,
            "workspaceId": "default-workspace", "role": "Admin", "assignedBy": owner})).await.unwrap();
        // They share a room, so the guest is somebody the member and the guest both see.
        let room = state.wdb.create_channel("lobby", wabidb::domain::ChannelKind::Text, owner, false).await.unwrap();
        for id in [owner, member_id, guest_id] {
            state.wdb.add_channel_member(&room, id, wabidb::domain::MemberRole::Member).await.unwrap();
        }
        let app = router(&state);
        let (owner, admin, member, guest) =
            (token(&state, owner), token(&state, admin), token(&state, member_id), guest_token(&state, guest_id));
        Self { dir, state, app, owner, admin, member, member_id, guest, guest_id }
    }
    async fn call(&self, who: &str, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        http(&self.app, who, method, path, body).await
    }
    async fn allow(&self, on: bool) {
        let (status, body) = self.call(&self.owner, Method::POST, SWITCH, json!({"guestImagesAllowed": on})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    async fn stored(&self, id: u64) -> (Option<String>, Value) {
        let picture = self.state.wdb.get_user(id).await.unwrap().unwrap().profile_picture.filter(|url| !url.is_empty());
        let layout = self.state.wdb.get_user_layout(id).await.unwrap()
            .map(|record| serde_json::from_str::<Value>(&record.layout_json).unwrap()).unwrap_or(json!({}));
        (picture, layout["profile_media"]["banner_url"].clone())
    }
    fn policies(&self) -> std::path::PathBuf {
        self.dir.path().join("admin_policies.json")
    }
}

const OPEN_TO_GUESTS: &str = r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#;
const SWITCH: &str = "/admin/policies/guest_profile_images";
const GENERIC_MEDIA: &str = "/admin/policies/guest_default_media";

fn person(list: &Value, id: u64) -> Value {
    list.as_array().unwrap().iter()
        .find(|user| user["dbUserId"] == json!(id) || user["userId"] == json!(id))
        .unwrap_or_else(|| panic!("no person {id} in {list}")).clone()
}

#[tokio::test]
async fn guests_may_link_a_picture_until_the_owner_says_no() {
    let s = Server::start().await;
    let avatar = |url: &str| json!({"avatarUrl": url});
    // Nothing saved: the owner's answer is that guests may.
    assert_eq!(s.call(&s.guest, Method::PUT, "/user/settings", avatar(OWN)).await.0, StatusCode::OK);
    assert_eq!(s.stored(s.guest_id).await.0.as_deref(), Some(OWN));
    assert_eq!(s.call(&s.guest, Method::PUT, "/user/settings", avatar("")).await.0, StatusCode::OK);

    s.allow(false).await;
    let (status, body) = s.call(&s.guest, Method::PUT, "/user/settings", avatar(OWN)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    for key in ["banner_url", "overlay_url"] {
        let (status, body) = s.call(&s.guest, Method::POST, "/user/profile-media", json!({key: OWN_BANNER})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{key} {body}");
    }
    let mut client = Client::connect(&s.app, &s.guest).await;
    for (event, change) in [("update-profile", json!({"profilePicture": OWN})), ("n", json!({"bannerUrl": OWN_BANNER})),
        ("update-profile", json!({"overlayUrl": OWN_BANNER, "bio": "hello"}))] {
        client.emit(event, change).await;
        let (answer, body) = client.event_one_of(&["profile-update-failed", "profile-updated"]).await;
        assert_eq!(answer, "profile-update-failed", "{body}");
        assert_eq!(body["reason"], "Guests cannot set a profile picture, banner or overlay on this server");
    }
    assert_eq!(s.stored(s.guest_id).await, (None, Value::Null));

    // Everything else about a guest's profile still works, clearing included.
    client.emit("update-profile", json!({"statusMessage": "just looking", "bannerUrl": null, "profilePicture": ""})).await;
    assert_eq!(client.event_one_of(&["profile-update-failed", "profile-updated"]).await.0, "profile-updated");
    assert_eq!(s.call(&s.guest, Method::POST, "/user/profile-media", json!({"banner_url": null})).await.0, StatusCode::OK);
    // Members are never touched by it.
    assert_eq!(s.call(&s.member, Method::PUT, "/user/settings", avatar(OWN)).await.0, StatusCode::OK);
    assert_eq!(s.call(&s.member, Method::POST, "/user/profile-media", json!({"banner_url": OWN_BANNER})).await.0, StatusCode::OK);

    s.allow(true).await;
    assert_eq!(s.call(&s.guest, Method::PUT, "/user/settings", avatar(OWN)).await.0, StatusCode::OK);
}

#[tokio::test]
async fn the_switch_is_the_owners_and_an_unreadable_setting_means_no() {
    let s = Server::start().await;
    let before = std::fs::read(s.policies()).unwrap();
    for who in [&s.admin, &s.member, &s.guest] {
        assert_eq!(s.call(who, Method::POST, SWITCH, json!({"guestImagesAllowed": false})).await.0, StatusCode::FORBIDDEN);
    }
    for who in [&s.member, &s.guest] {
        assert_eq!(s.call(who, Method::POST, GENERIC_MEDIA, json!({"avatarUrl": GENERIC})).await.0, StatusCode::FORBIDDEN);
    }
    for body in [json!({}), json!({"guestImagesAllowed": "false"}), json!({"guestImagesAllowed": false, "extra": 1})] {
        assert_eq!(s.call(&s.owner, Method::POST, SWITCH, body).await.0, StatusCode::BAD_REQUEST);
    }
    for body in [json!({"avatarUrl": "http://plain.example/a.png"}), json!({"bannerUrl": "javascript:1"}), json!({"other": ""}), json!({"avatarUrl": 5})] {
        assert_eq!(s.call(&s.admin, Method::POST, GENERIC_MEDIA, body).await.0, StatusCode::BAD_REQUEST);
    }
    assert_eq!(std::fs::read(s.policies()).unwrap(), before, "a refused save writes nothing");
    let (status, body) = s.call(&s.admin, Method::GET, SWITCH, json!(null)).await;
    assert_eq!((status, &body["config"]), (StatusCode::OK, &json!({"guestImagesAllowed": true})));
    let (status, body) = s.call(&s.admin, Method::POST, GENERIC_MEDIA, json!({"avatarUrl": GENERIC, "bannerUrl": null})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((&body["config"]["avatarUrl"], &body["config"]["bannerUrl"]), (&json!(GENERIC), &json!("")));

    let link = || s.call(&s.guest, Method::PUT, "/user/settings", json!({"avatarUrl": OWN}));
    for text in ["{broken", "[]", r#"{"guest_profile_images":true}"#, r#"{"guest_profile_images":{}}"#,
        r#"{"guest_profile_images":{"guestImagesAllowed":"true"}}"#] {
        std::fs::write(s.policies(), text).unwrap();
        assert_eq!(link().await.0, StatusCode::FORBIDDEN, "{text}");
        assert_eq!(s.call(&s.member, Method::PUT, "/user/settings", json!({"avatarUrl": OWN})).await.0, StatusCode::OK, "{text}");
    }
    std::fs::remove_file(s.policies()).unwrap();
    assert_eq!(link().await.0, StatusCode::OK, "nothing saved means yes");
}

#[tokio::test]
async fn everybody_sees_a_guest_the_way_the_setting_says() {
    let s = Server::start().await;
    s.state.wdb.update_user(s.guest_id, wabidb::domain::UserUpdate { profile_picture: Some(OWN.into()), ..Default::default() }).await.unwrap();
    s.state.wdb.upsert_user_layout(s.guest_id, &json!({"profile_media": {"banner_url": OWN_BANNER, "overlay_url": OWN_BANNER}}).to_string()).await.unwrap();
    s.state.wdb.update_user(s.member_id, wabidb::domain::UserUpdate { profile_picture: Some(OWN.into()), ..Default::default() }).await.unwrap();
    let plain = s.state.wdb.create_user("Guest_plain", None, "").await.unwrap();
    let (status, body) = s.call(&s.admin, Method::POST, GENERIC_MEDIA, json!({"avatarUrl": GENERIC, "bannerUrl": GENERIC_BANNER})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let voice = s.state.wdb.create_channel("talk", wabidb::domain::ChannelKind::Voice, s.member_id, false).await.unwrap();
    for id in [s.member_id, s.guest_id] {
        s.state.wdb.add_channel_member(&voice, id, wabidb::domain::MemberRole::Member).await.unwrap();
    }
    let mut guest = Client::connect(&s.app, &s.guest).await;
    let mut observer = Client::connect(&s.app, &s.member).await;
    // Fill the shared member list before the switch changes: it must not outlive the change.
    assert_eq!(person(&observer.init["serverMembers"], s.guest_id)["profilePicture"], OWN);

    observer.events.clear();
    s.allow(false).await;
    let told = observer.event("user-updated").await;
    assert_eq!((&told["dbUserId"], &told["profilePicture"], &told["bannerUrl"], &told["overlayUrl"]),
        (&json!(s.guest_id), &json!(GENERIC), &json!(GENERIC_BANNER), &Value::Null));

    let second = Client::connect(&s.app, &s.member).await;
    for list in ["serverMembers", "users"] {
        let seen = person(&second.init[list], s.guest_id);
        assert_eq!((&seen["profilePicture"], &seen["bannerUrl"], &seen["overlayUrl"]), (&json!(GENERIC), &json!(GENERIC_BANNER), &Value::Null), "{list}");
        assert_eq!(person(&second.init[list], s.member_id)["profilePicture"], OWN, "{list}");
    }
    let profile = format!("/user/profile/{}", s.guest_id);
    assert_eq!(s.call(&s.member, Method::GET, &profile, json!(null)).await.1["avatarUrl"], GENERIC);
    let (_, rows) = s.call(&s.member, Method::GET, "/users", json!(null)).await;
    assert_eq!(person(&rows, s.guest_id)["profilePicture"], GENERIC);
    assert_eq!(person(&rows, s.member_id)["profilePicture"], OWN);
    guest.emit("voice-channel-join", json!({"channelId": voice, "requestId": "v"})).await;
    let roster = guest.event("voice-channel-state").await.to_string();
    assert!(roster.contains(GENERIC) && !roster.contains(OWN), "{roster}");

    observer.events.clear();
    s.allow(true).await;
    let told = observer.event("user-updated").await;
    assert_eq!((&told["profilePicture"], &told["bannerUrl"], &told["overlayUrl"]), (&json!(OWN), &json!(OWN_BANNER), &json!(OWN_BANNER)));
    // Somebody who is already in a voice room is not left with the picture from when they joined.
    let late = Client::connect(&s.app, &s.member).await;
    assert_eq!(late.init["voiceState"][&voice][0]["profilePicture"], OWN);
    s.allow(false).await;
    let late = Client::connect(&s.app, &s.member).await;
    assert_eq!(late.init["voiceState"][&voice][0]["profilePicture"], GENERIC);
    s.allow(true).await;
    assert_eq!(s.call(&s.member, Method::GET, &profile, json!(null)).await.1["avatarUrl"], OWN);
    let _plain = Client::connect(&s.app, &guest_token(&s.state, plain)).await;
    let (_, rows) = s.call(&s.member, Method::GET, "/users", json!(null)).await;
    assert_eq!(person(&rows, plain)["profilePicture"], GENERIC, "a guest without a picture gets the generic one");

    // Unreadable: no picture of the guest's own, and no generic one either.
    std::fs::write(s.policies(), "{broken").unwrap();
    assert_eq!(s.call(&s.member, Method::GET, &profile, json!(null)).await.1["avatarUrl"], Value::Null);
    let third = Client::connect(&s.app, &s.member).await;
    assert_eq!(person(&third.init["serverMembers"], s.guest_id)["profilePicture"], Value::Null);
}
