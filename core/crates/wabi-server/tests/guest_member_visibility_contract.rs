//! Whom a guest is told about (owner's answer 7a): itself and the people in
//! rooms it has joined. Registered members keep every list and every event.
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
        let mut client = Self::connect_without_join(app, token).await;
        // Namespace acceptance is not the application's initialized state.
        // Match the real client: finish join/init before issuing profile saves.
        client.emit("join", json!("test client")).await;
        client.init = client.event("init").await;
        client
    }
    async fn connect_without_join(app: &Router, token: &str) -> Self {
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



use wabidb::domain::{ChannelKind, MemberRole};

const OPEN_TO_GUESTS: &str = r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#;

/// The owner is in no room. Ann and the guest are in room R, Bob is only in room S.
struct Server {
    _dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: u64,
    ann: u64,
    bob: u64,
    guest: u64,
    r: String,
    s: String,
}

impl Server {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("admin_policies.json"), OPEN_TO_GUESTS).unwrap();
        let state = server(dir.path()).await;
        let mut ids = Vec::new();
        for (name, hash) in [("owner", "hash"), ("ann", "hash"), ("bob", "hash"), ("Guest_visitor", "")] {
            ids.push(state.wdb.create_user(name, None, hash).await.unwrap());
        }
        let (owner, ann, bob, guest) = (ids[0], ids[1], ids[2], ids[3]);
        state.wdb.claim_owner(owner).await.unwrap();
        *state.owner_user_id.write().await = Some(owner as i64);
        let app = router(&state);
        let mut server = Self { _dir: dir, state, app, owner, ann, bob, guest, r: String::new(), s: String::new() };
        server.r = server.room("r", ChannelKind::Text, &[ann, guest]).await;
        server.s = server.room("s", ChannelKind::Text, &[bob]).await;
        server
    }
    async fn room(&self, name: &str, kind: ChannelKind, people: &[u64]) -> String {
        let id = self.state.wdb.create_channel(name, kind, people[0], false).await.unwrap();
        for person in people {
            self.state.wdb.add_channel_member(&id, *person, MemberRole::Member).await.unwrap();
        }
        id
    }
    fn token(&self, id: u64) -> String {
        if id == self.guest { guest_token(&self.state, id) } else { token(&self.state, id) }
    }
    async fn connect(&self, id: u64) -> Client {
        Client::connect(&self.app, &self.token(id)).await
    }
    async fn call(&self, who: u64, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        http(&self.app, &self.token(who), method, path, body).await
    }
    async fn join(&self, who: u64, room: &str) {
        let (status, body) = self.call(who, Method::POST, &format!("/channels/{room}/join"), json!(null)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    async fn ban_from(&self, room: &str, person: u64) {
        self.state.get_blacklist().await.unwrap().restrict_channel(room, person as i64, "test", None).await.unwrap();
        wabi_server::socketio::evict_channel_user(&self.state.socket_io().unwrap(), &self.state, room, person as i64).await;
    }
}

fn ids(list: &Value) -> std::collections::BTreeSet<u64> {
    list.as_array().unwrap().iter().map(|user| user["dbUserId"].as_u64().or(user["userId"].as_u64()).unwrap()).collect()
}

fn set(ids: &[u64]) -> std::collections::BTreeSet<u64> {
    ids.iter().copied().collect()
}

/// Everything received up to the first event `last` accepts, that one included.
async fn until(client: &mut Client, last: impl Fn(&Value) -> bool) -> Vec<Value> {
    for _ in 0..40 {
        if let Some(index) = client.events.iter().position(&last) {
            return client.events.drain(..=index).collect();
        }
        let batch = Client::transport(&client.app, Method::GET, &client.path(), String::new()).await;
        for packet in batch.split('\u{1e}') {
            if let Some(payload) = packet.strip_prefix("42") {
                client.events.push(serde_json::from_str(payload).unwrap());
            } else if packet == "2" {
                Client::transport(&client.app, Method::POST, &client.path(), "3".into()).await;
            }
        }
    }
    panic!("the last event never came: {:?}", client.events);
}

/// Does any of these events name this account, by number, id or name?
fn names(events: &[Value], id: u64, name: &str) -> bool {
    fn walk(value: &Value, id: u64, name: &str) -> bool {
        match value {
            Value::Object(fields) => fields.iter().any(|(key, value)|
                matches!(key.as_str(), "dbUserId" | "roleChangedUserId" | "targetUserId") && value == &json!(id) || walk(value, id, name)),
            Value::Array(items) => items.iter().any(|item| walk(item, id, name)),
            Value::String(text) => text == name || text == &format!("user-{id}"),
            _ => false,
        }
    }
    events.iter().any(|event| walk(event, id, name))
}

fn about(event: &'static str, id: u64) -> impl Fn(&Value) -> bool {
    move |seen| seen[0] == event && (seen[1]["dbUserId"] == json!(id) || seen[1]["roleChangedUserId"] == json!(id))
}

async fn leave(client: Client) {
    Client::transport(&client.app, Method::POST, &client.path(), "41".into()).await;
}

#[tokio::test]
async fn guest_init_lists_only_people_in_rooms_it_joined() {
    let s = Server::start().await;
    let _bob = s.connect(s.bob).await;
    let guest = s.connect(s.guest).await;
    assert_eq!(ids(&guest.init["serverMembers"]), set(&[s.guest, s.ann]));
    assert_eq!(ids(&guest.init["users"]), set(&[s.guest]));
    let ann = s.connect(s.ann).await;
    assert_eq!(ids(&ann.init["serverMembers"]), set(&[s.owner, s.ann, s.bob, s.guest]), "a member's list is whole");
    assert_eq!(ids(&ann.init["users"]), set(&[s.ann, s.bob, s.guest]));
    // A member-shaped token on an account without a password is still a guest.
    let odd = Client::connect(&s.app, &token(&s.state, s.guest)).await;
    assert_eq!(ids(&odd.init["serverMembers"]), set(&[s.guest, s.ann]));
}

#[tokio::test]
async fn guest_is_sent_people_who_become_shared() {
    let s = Server::start().await;
    let cat = s.state.wdb.create_user("cat", None, "hash").await.unwrap();
    let mut guest = s.connect(s.guest).await;
    let mut ann = s.connect(s.ann).await;
    s.join(s.guest, &s.s).await;
    let seen = guest.event("members-visible").await;
    assert_eq!(ids(&seen["members"]), set(&[s.bob]));
    assert_eq!((&seen["members"][0]["status"], &seen["members"][0]["username"]), (&json!("offline"), &json!("bob")));
    s.join(cat, &s.r).await;
    assert_eq!(ids(&guest.event("members-visible").await["members"]), set(&[cat]));
    // Invisible reads as offline, with no status text.
    let hidden = s.connect(s.owner).await;
    hidden.emit("set-presence", json!({"presence": "invisible"})).await;
    s.state.wdb.update_user(s.owner, wabidb::domain::UserUpdate { status_message: Some("secret".into()), ..Default::default() }).await.unwrap();
    s.join(s.owner, &s.r).await;
    let seen = guest.event("members-visible").await;
    assert_eq!((&seen["members"][0]["status"], &seen["members"][0]["statusMessage"]), (&json!("offline"), &Value::Null));
    // Registered members get no new event.
    ann.emit("set-presence", json!({"presence": "busy"})).await;
    let events = until(&mut ann, |event| event[0] == "presence-changed").await;
    assert!(!events.iter().any(|event| event[0] == "members-visible"), "{events:?}");
}

#[tokio::test]
async fn guest_rest_directory_and_profiles_follow_shared_rooms() {
    let s = Server::start().await;
    let (status, list) = s.call(s.guest, Method::GET, "/users", json!(null)).await;
    assert_eq!((status, ids(&list)), (StatusCode::OK, set(&[s.guest, s.ann])));
    let profile = |who: u64, id: u64| { let s = &s; async move { s.call(who, Method::GET, &format!("/user/profile/{id}"), json!(null)).await } };
    let (hidden_status, hidden) = profile(s.guest, s.bob).await;
    let (unknown_status, unknown) = profile(s.guest, 999_999).await;
    assert_eq!((hidden_status, unknown_status), (StatusCode::NOT_FOUND, StatusCode::NOT_FOUND));
    assert_eq!(hidden.to_string().replace(&format!("User {}", s.bob), "User <id>"), unknown.to_string().replace("User 999999", "User <id>"));
    assert_eq!(profile(s.guest, s.ann).await.0, StatusCode::OK);
    assert_eq!(profile(s.guest, s.guest).await.0, StatusCode::OK);
    // A guest is in the list while they are here; afterwards their place only waits.
    let listed = || async { ids(&s.call(s.ann, Method::GET, "/users", json!(null)).await.1) };
    assert_eq!(listed().await, set(&[s.owner, s.ann, s.bob]));
    let _here = s.connect(s.guest).await;
    assert_eq!(listed().await, set(&[s.owner, s.ann, s.bob, s.guest]));
    assert_eq!(profile(s.ann, s.bob).await.0, StatusCode::OK);
}

#[tokio::test]
async fn guest_hears_presence_and_profiles_only_of_people_it_shares_a_room_with() {
    let s = Server::start().await;
    let mut guest = s.connect(s.guest).await;
    let mut owner = s.connect(s.owner).await;
    for (person, name) in [(s.bob, "bob"), (s.ann, "ann")] {
        let mut client = s.connect(person).await;
        client.emit("set-presence", json!({"presence": "busy"})).await;
        client.event("presence-changed").await;
        client.emit("update-profile", json!({"bio": format!("I am {name}")})).await;
        client.event("profile-updated").await;
        client.emit("set-presence", json!({"presence": "invisible"})).await;
        client.event("presence-changed").await;
        client.emit("set-presence", json!({"presence": "active"})).await;
        client.event("presence-changed").await;
        leave(client).await;
        // The member sees every step about everybody.
        let steps: Vec<String> = until(&mut owner, about("user-left", person)).await.into_iter()
            .chain(until(&mut owner, about("user-left", person)).await)
            .filter(|event| event[1]["dbUserId"] == json!(person)).map(|event| event[0].as_str().unwrap().to_owned()).collect();
        assert_eq!(steps, ["user-joined", "presence-changed", "user-updated", "user-left", "user-joined", "user-left"], "{name}");
    }
    let mut events = until(&mut guest, about("user-left", s.ann)).await;
    events.extend(until(&mut guest, about("user-left", s.ann)).await);
    assert!(!names(&events, s.bob, "bob"), "{events:?}");
    let steps: Vec<&str> = events.iter().filter(|event| event[1]["dbUserId"] == json!(s.ann)).map(|event| event[0].as_str().unwrap()).collect();
    assert_eq!(steps, ["user-joined", "presence-changed", "user-updated", "user-left", "user-joined", "user-left"]);
}

#[tokio::test]
async fn guest_hears_badges_roles_and_departures_only_for_shared_people() {
    let s = Server::start().await;
    let stranger = s.state.wdb.create_user("Guest_stranger", None, "").await.unwrap();
    let friend = s.state.wdb.create_user("Guest_friend", None, "").await.unwrap();
    s.state.wdb.add_channel_member(&s.r, friend, MemberRole::Member).await.unwrap();
    let role = format!("community-{}", uuid::Uuid::new_v4());
    let (status, body) = s.call(s.owner, Method::PUT, "/server-center/community-roles", json!({"expectedRevision": 0,
        "roles": [{"id": role, "name": "Jam", "description": "", "selfAssignable": true}], "channelRoles": {}})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mut guest = s.connect(s.guest).await;
    let mut owner = s.connect(s.owner).await;
    owner.events.clear();
    for person in [s.bob, s.ann] {
        let (status, body) = s.call(person, Method::PUT, "/server-center/reception/roles", json!({"roleIds": [role], "expectedRoleIds": []})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        owner.emit("assign-badge", json!({"targetUserId": person, "badgeId": "founder", "requestId": "b"})).await;
        until(&mut owner, about("user-badges-updated", person)).await;
    }
    for person in [stranger, friend] {
        let client = Client::connect(&s.app, &guest_token(&s.state, person)).await;
        // A lost line alone ends no visit.
        s.state.revoke_user(person as i64).await.unwrap();
        leave(client).await;
        until(&mut owner, about("user-deleted", person)).await;
    }
    let events = until(&mut guest, about("user-deleted", friend)).await;
    assert!(!names(&events, s.bob, "bob") && !names(&events, stranger, "Guest_stranger"), "{events:?}");
    for event in ["channel-access-policy-updated", "user-badges-updated"] {
        assert!(events.iter().any(|seen| about(event, s.ann)(seen)), "{event} {events:?}");
    }
}

#[tokio::test]
async fn guest_gets_voice_events_only_for_joined_voice_rooms() {
    let s = Server::start().await;
    let voice = s.room("talk", ChannelKind::Voice, &[s.bob]).await;
    let mut bob = s.connect(s.bob).await;
    bob.emit("voice-channel-join", json!({"channelId": voice, "requestId": "v"})).await;
    bob.event("voice-channel-state").await;
    let mut guest = s.connect(s.guest).await;
    assert!(guest.init["voiceState"].get(&voice).is_none(), "{}", guest.init["voiceState"]);
    let ann = s.connect(s.ann).await;
    assert_eq!(ann.init["voiceState"][&voice].as_array().unwrap().len(), 1, "members still see who is talking");
    bob.emit("set-voice-transmit-mode", json!({"channelId": voice, "transmitMode": "listening", "mode": "listening"})).await;
    bob.emit("voice-channel-leave", json!({"channelId": voice})).await;
    bob.event("voice-channel-user-left").await;
    leave(ann).await;
    let events = until(&mut guest, about("user-left", s.ann)).await;
    assert!(!names(&events, s.bob, "bob") && !events.iter().any(|event| event[1]["channelId"] == json!(voice)), "{events:?}");

    // Once it has joined the room, it sees everybody in the call, staff who never joined the room included.
    s.join(s.guest, &voice).await;
    let owner = s.connect(s.owner).await;
    owner.emit("voice-channel-join", json!({"channelId": voice, "requestId": "o"})).await;
    let seen = until(&mut guest, |event| matches!(event[0].as_str(), Some("voice-channel-state" | "voice-channel-user-joined")) && names(std::slice::from_ref(event), s.owner, "owner")).await;
    assert_eq!(seen.last().unwrap()[1]["channelId"], json!(voice));
}

#[tokio::test]
async fn guest_is_told_when_people_stop_being_shared() {
    let s = Server::start().await;
    let cat = s.state.wdb.create_user("cat", None, "hash").await.unwrap();
    let dan = s.state.wdb.create_user("dan", None, "hash").await.unwrap();
    s.state.wdb.add_channel_member(&s.r, dan, MemberRole::Member).await.unwrap();
    let t = s.room("t", ChannelKind::Text, &[cat, s.guest]).await;
    let mut guest = s.connect(s.guest).await;
    let mut member = s.connect(dan).await;
    let _ann = s.connect(s.ann).await;
    s.ban_from(&s.r, s.ann).await;
    assert_eq!(guest.event("members-hidden").await["dbUserIds"], json!([s.ann]));
    assert_eq!(ids(&s.connect(s.guest).await.init["serverMembers"]), set(&[s.guest, dan, cat]));
    let (status, body) = s.call(s.owner, Method::DELETE, &format!("/channels/{t}"), json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(guest.event("members-hidden").await["dbUserIds"], json!([cat]));
    // The guest itself loses the room: everybody in it is gone for it.
    s.ban_from(&s.r, s.guest).await;
    let hidden = guest.event("members-hidden").await;
    assert!(hidden["dbUserIds"].as_array().unwrap().contains(&json!(dan)), "{hidden}");
    member.emit("set-presence", json!({"presence": "busy"})).await;
    let events = until(&mut member, |event| event[0] == "presence-changed").await;
    assert!(!events.iter().any(|event| event[0] == "members-hidden"), "{events:?}");
}

#[tokio::test]
async fn a_bot_taken_out_of_a_room_leaves_the_guests_list() {
    let s = Server::start().await;
    let bot = s.state.wdb.create_user("helper", None, "hash").await.unwrap();
    s.state.bot_registry.create(bot).await.unwrap();
    s.state.wdb.add_channel_member(&s.r, bot, MemberRole::Member).await.unwrap();
    let mut guest = s.connect(s.guest).await;
    assert!(ids(&guest.init["serverMembers"]).contains(&bot));
    let (status, body) = s.call(s.owner, Method::POST, "/bot/channel-access", json!({"botUserId": bot, "channelId": s.r, "allow": false})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(guest.event("members-hidden").await["dbUserIds"], json!([bot]));
}

/// A tab that closes while it is still joining leaves nothing behind that would
/// make its account look online for ever.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_tab_closed_while_joining_does_not_keep_somebody_online() {
    let s = Server::start().await;
    let mut owner = s.connect(s.owner).await;
    let first = s.connect(s.ann).await;
    let mut second = Client::connect_without_join(&s.app, &s.token(s.ann)).await;
    // An answer shows that the connection is ready. Before that nothing would start.
    second.emit("get-emojis", json!(null)).await;
    second.event("emojis-list").await;
    // The join starts, and waits here to look its sign-in up. Meanwhile the tab closes.
    let sign_ins = s.state.revocations.write().await;
    second.emit("join", json!("x")).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    leave(second).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    drop(sign_ins);
    tokio::time::sleep(Duration::from_millis(40)).await;
    leave(first).await;
    until(&mut owner, about("user-left", s.ann)).await;
    leave(owner).await;
    let later = s.connect(s.owner).await;
    assert!(!later.init["users"].as_array().unwrap().iter().any(|user| user["dbUserId"] == json!(s.ann)), "still listed as online");
}

/// Each of the two sees the other one leave, and somebody has to say that nobody is left.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_tabs_closed_together_are_heard_leaving() {
    let s = Server::start().await;
    for _ in 0..10 {
        let mut owner = s.connect(s.owner).await;
        let (one, other) = (s.connect(s.ann).await, s.connect(s.ann).await);
        // Both wait here, and go on in the same moment.
        let gate = s.state.membership_gate.write().await;
        tokio::join!(leave(one), leave(other));
        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(gate);
        until(&mut owner, about("user-left", s.ann)).await;
        leave(owner).await;
    }
}

/// What somebody left in a shared room keeps its name for a guest, although the
/// person is not on the guest's list: staff who never joined, or somebody banned since.
#[tokio::test]
async fn a_guest_is_told_the_name_behind_a_reaction_or_post_and_nothing_more() {
    let s = Server::start().await;
    let ann = s.connect(s.ann).await;
    ann.emit("join-channel", json!(s.r)).await;
    let message = s.state.wdb.send_message(&s.r, s.ann, "hello", false, &[]).await.unwrap();
    s.state.wdb.add_reaction(&message, s.owner, "1F44D").await.unwrap();
    let mut guest = s.connect(s.guest).await;
    guest.emit("join-channel", json!(s.r)).await;
    let named = guest.event("people-named").await;
    assert_eq!(named, json!({"people": [{"dbUserId": s.owner, "username": "owner"}]}));
    assert_eq!(guest.event("channel-messages").await["messages"][0]["user"], "ann");
    let (status, _) = s.call(s.guest, Method::GET, &format!("/user/profile/{}", s.owner), json!(null)).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "a name is not a profile");

    let forum = s.room("forum", ChannelKind::Forum, &[s.guest]).await;
    s.state.wdb.create_forum_thread(&forum, "first", s.bob, Some("Title"), None, None).await.unwrap();
    let (status, _) = s.call(s.guest, Method::GET, &format!("/forum/{forum}/threads"), json!(null)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(guest.event("people-named").await["people"], json!([{"dbUserId": s.bob, "username": "bob"}]));
}

/// Prints what guests cost with 500 members. Not a pass or fail: machines differ.
/// `cargo test -p wabi-server --test guest_member_visibility_contract -- --ignored --nocapture`
#[tokio::test(flavor = "multi_thread")]
#[ignore = "a measurement, run by hand"]
async fn measure_five_hundred_members_with_and_without_guests() {
    let s = Server::start().await;
    let mut members = Vec::new();
    for n in 0..500 {
        let id = s.state.wdb.create_user(&format!("member number {n}"), None, "hash").await.unwrap();
        s.state.wdb.add_channel_member(&s.r, id, MemberRole::Member).await.unwrap();
        members.push(id);
    }
    let rooms: Vec<String> = { let mut rooms = Vec::new(); for n in 0..5 { rooms.push(s.room(&format!("extra {n}"), ChannelKind::Text, &members[..100]).await); } rooms };
    let warm = s.connect(members[0]).await;
    let mut guests = Vec::new();
    for round in ["no guest", "10 guests, each in 6 rooms"] {
        if round != "no guest" {
            for n in 0..10 {
                let id = s.state.wdb.create_user(&format!("Guest_crowd_{n}"), None, "").await.unwrap();
                for room in rooms.iter().chain([&s.r]) { s.state.wdb.add_channel_member(room, id, MemberRole::Member).await.unwrap(); }
                let begin = std::time::Instant::now();
                guests.push(Client::connect(&s.app, &guest_token(&s.state, id)).await);
                if n > 1 { println!("{round}: guest {n} connects in {:?}", begin.elapsed()); }
            }
        }
        let mut connects = Vec::new();
        let mut changes = Vec::new();
        for id in &members[1..31] {
            let begin = std::time::Instant::now();
            let mut client = s.connect(*id).await;
            connects.push(begin.elapsed());
            let begin = std::time::Instant::now();
            client.emit("set-presence", json!({"presence": "busy"})).await;
            client.event("presence-changed").await;
            changes.push(begin.elapsed());
            leave(client).await;
        }
        connects.sort(); changes.sort();
        println!("{round}: a member connects in {:?} (median of 30), changes status in {:?}", connects[15], changes[15]);
    }
    let late = s.state.wdb.create_user("late", None, "hash").await.unwrap();
    let begin = std::time::Instant::now();
    s.join(late, &s.r).await;
    println!("a member joins the 500-member room with 10 guests in it in {:?}", begin.elapsed());
    let begin = std::time::Instant::now();
    s.ban_from(&s.r, late).await;
    println!("and is banned from it in {:?}", begin.elapsed());
    drop(warm);
}

/// The guest connects while the room is gated, the gate is removed, the guest opens the
/// room again. Ann (a member of it) is now "visible" to the server, so no name is sent for her
/// reaction, and nobody ever sent her as a member either: the app has a bare number.
#[tokio::test]
async fn a_reopened_room_gives_a_guest_its_people_or_their_names() {
    let s = Server::start().await;
    let message = s.state.wdb.send_message(&s.r, s.owner, "hello", false, &[]).await.unwrap();
    s.state.wdb.add_reaction(&message, s.ann, "1F44D").await.unwrap();
    let gate = format!("/server-center/channel-gates/{}", s.r);
    let (status, body) = s.call(s.owner, Method::PUT, &gate, json!({"minRole": "member"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mut guest = s.connect(s.guest).await;
    assert!(!ids(&guest.init["serverMembers"]).contains(&s.ann), "gated: ann is not shared");
    let (status, body) = s.call(s.owner, Method::PUT, &gate, json!({"minRole": null})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    s.join(s.guest, &s.r).await;
    guest.emit("join-channel", json!(s.r)).await;
    let mut events = until(&mut guest, |event| event[0] == "channel-messages").await;
    // Give a "members-visible" sent on its own the chance to arrive.
    guest.emit("set-presence", json!({"presence": "busy"})).await;
    events.extend(until(&mut guest, |event| event[0] == "presence-changed").await);
    let told: Vec<Value> = events.into_iter().filter(|event| event[0] == "members-visible" || event[0] == "people-named").collect();
    assert!(names(&told, s.ann, "ann"), "a reaction by user-{} has no name: {told:?}", s.ann);
}

/// The same after a channel ban is lifted (reload while banned, then lifted).
#[tokio::test]
async fn a_lifted_channel_ban_gives_a_guest_the_names_back() {
    let s = Server::start().await;
    let message = s.state.wdb.send_message(&s.r, s.ann, "hello", false, &[]).await.unwrap();
    s.state.wdb.add_reaction(&message, s.ann, "1F44D").await.unwrap();
    s.ban_from(&s.r, s.ann).await;
    let mut guest = s.connect(s.guest).await;
    assert!(!ids(&guest.init["serverMembers"]).contains(&s.ann));
    s.state.get_blacklist().await.unwrap().remove_channel_restriction(&s.r, s.ann as i64, false).await.unwrap();
    guest.emit("join-channel", json!(s.r)).await;
    let events = until(&mut guest, |event| event[0] == "channel-messages").await;
    let told: Vec<Value> = events.into_iter().filter(|event| event[0] == "members-visible" || event[0] == "people-named").collect();
    assert!(names(&told, s.ann, "ann"), "a reaction by user-{} has no name: {told:?}", s.ann);
}

/// A wiki page by somebody not on the guest's list carries only a number.
#[tokio::test]
async fn a_wiki_author_keeps_a_name_for_a_guest() {
    let s = Server::start().await;
    let wiki = s.room("wiki", ChannelKind::Wiki, &[s.bob, s.guest]).await;
    let (status, body) = s.call(s.bob, Method::POST, &format!("/wiki/{wiki}/pages"), json!({"title": "Rules", "body": "text"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    s.ban_from(&wiki, s.bob).await;
    let mut guest = s.connect(s.guest).await;
    let (status, _) = s.call(s.guest, Method::GET, &format!("/wiki/{wiki}/pages"), json!(null)).await;
    assert_eq!(status, StatusCode::OK);
    guest.emit("set-presence", json!({"presence": "busy"})).await;
    let events = until(&mut guest, |event| event[0] == "presence-changed").await;
    assert!(events.iter().any(|event| event[0] == "people-named" && names(&[event.clone()], s.bob, "bob")), "{events:?}");
}

/// How long a member waits for the own reaction with guests in the room.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "a measurement, run by hand"]
async fn measure_a_members_reaction_with_guests_in_the_room() {
    let s = Server::start().await;
    for n in 0..500 {
        let id = s.state.wdb.create_user(&format!("member number {n}"), None, "hash").await.unwrap();
        s.state.wdb.add_channel_member(&s.r, id, MemberRole::Member).await.unwrap();
    }
    let message = s.state.wdb.send_message(&s.r, s.ann, "hello", false, &[]).await.unwrap();
    let mut ann = s.connect(s.ann).await;
    ann.emit("join-channel", json!(s.r)).await;
    ann.event("channel-messages").await;
    let mut guests = Vec::new();
    for count in [0usize, 10, 40] {
        while guests.len() < count {
            let id = s.state.wdb.create_user(&format!("Guest_crowd_{}", guests.len()), None, "").await.unwrap();
            s.state.wdb.add_channel_member(&s.r, id, MemberRole::Member).await.unwrap();
            let mut guest = Client::connect(&s.app, &guest_token(&s.state, id)).await;
            guest.emit("join-channel", json!(s.r)).await;
            guest.event("channel-messages").await;
            guests.push(guest);
        }
        let mut times = Vec::new();
        for n in 0..20 {
            let (send, back) = if n % 2 == 0 { ("add-emoji-reaction", "emoji-reaction-added") } else { ("remove-emoji-reaction", "emoji-reaction-removed") };
            let begin = std::time::Instant::now();
            ann.emit(send, json!({"channelId": s.r, "messageId": message, "emojiId": "1F44D"})).await;
            ann.event(back).await;
            if n % 2 == 0 { times.push(begin.elapsed()); }
        }
        times.sort();
        println!("{count} guests in the room: a member's reaction comes back in {:?} (median of 10)", times[5]);
    }
}
