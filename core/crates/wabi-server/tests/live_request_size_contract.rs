//! Where no WebSocket gets through, every event is a request of its own. A whole
//! board has to fit into one, a stranger gets no such room, and one that is too
//! large costs nobody the connection.
use std::{net::SocketAddr, path::Path, sync::Arc, time::Duration};

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    app_router::build_app_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

async fn server(path: &Path) -> Arc<AppState> {
    std::fs::write(path.join("admin_policies.json"), r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#).unwrap();
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "live-request-size-contract-only".into(),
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

fn token(state: &AppState, uid: u64, guest: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("account-{uid}"),
            is_guest: guest,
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

struct Client {
    app: Router,
    path: String,
    largest: u64,
    events: Vec<Value>,
}

impl Client {
    async fn ask(app: &Router, method: Method, path: &str, body: String) -> (StatusCode, String) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3210))))
            .header("content-type", "text/plain;charset=UTF-8")
            .header("content-length", body.len())
            .body(Body::from(body))
            .unwrap();
        let answer = tokio::time::timeout(Duration::from_secs(10), app.clone().oneshot(request)).await.unwrap().unwrap();
        let status = answer.status();
        let body = to_bytes(answer.into_body(), 8 * 1024 * 1024).await.unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    /// A connection that has not said yet who it is.
    async fn open(app: &Router) -> Self {
        let (status, hello) = Self::ask(app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
        assert_eq!(status, StatusCode::OK);
        let hello: Value = serde_json::from_str(hello.strip_prefix('0').unwrap()).unwrap();
        Self {
            app: app.clone(),
            path: format!("/socket.io/?EIO=4&transport=polling&sid={}", hello["sid"].as_str().unwrap()),
            largest: hello["maxPayload"].as_u64().unwrap(),
            events: vec![],
        }
    }

    async fn signed_in(app: &Router, token: &str) -> Self {
        let mut client = Self::open(app).await;
        assert_eq!(client.post(format!("40{}", json!({ "token": token }))).await, StatusCode::OK);
        let answer = socket_connect::within_connect_deadline(async {
            loop {
                let batch = client.poll().await;
                let read = socket_connect::read_connect_batch(&batch, &mut client.events);
                for _ in 0..read.pings {
                    client.post("3".into()).await;
                }
                if let Some(answer) = read.answer {
                    return answer;
                }
            }
        })
        .await;
        assert!(answer.starts_with("40"), "{answer}");
        client
    }

    async fn post(&self, body: String) -> StatusCode {
        Self::ask(&self.app, Method::POST, &self.path, body).await.0
    }

    async fn poll(&self) -> String {
        let (status, body) = Self::ask(&self.app, Method::GET, &self.path, String::new()).await;
        assert_eq!(status, StatusCode::OK, "the connection is gone: {body}");
        body
    }

    async fn emit(&self, name: &str, payload: Value) -> StatusCode {
        self.post(format!("42{}", json!([name, payload]))).await
    }

    async fn event(&mut self, name: &str) -> Value {
        for _ in 0..30 {
            if let Some(index) = self.events.iter().position(|event| event[0] == name) {
                return self.events.remove(index)[1].clone();
            }
            for packet in self.poll().await.split('\u{1e}') {
                if let Some(event) = packet.strip_prefix("42") {
                    self.events.push(serde_json::from_str(event).unwrap());
                } else if packet == "2" {
                    self.post("3".into()).await;
                }
            }
        }
        panic!("no {name}");
    }

    /// The connection still does what it is asked.
    async fn still_works(&mut self) {
        assert_eq!(self.emit("get-role-definitions", json!(null)).await, StatusCode::OK);
        self.event("role-definitions-updated").await;
    }
}

struct Place {
    _directory: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    member: String,
    guest: String,
    board: String,
}

async fn place() -> Place {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let guest = state.wdb.create_user("guest", None, "").await.unwrap();
    let channel = state.wdb.create_channel("Drawing", ChannelKind::Whiteboard, owner, false).await.unwrap();
    state.wdb.add_channel_member(&channel, owner, MemberRole::Member).await.unwrap();
    let app = build_app_router(state.clone());
    Place {
        member: token(&state, owner, false),
        guest: token(&state, guest, true),
        board: format!("channel:{channel}"),
        _directory: directory,
        state,
        app,
    }
}

fn letters(bytes: usize) -> String {
    "a".repeat(bytes)
}

#[tokio::test]
async fn a_whole_board_is_saved_in_one_request() {
    let place = place().await;
    let mut member = Client::signed_in(&place.app, &place.member).await;
    // The app splits what waits at this size, so that a guest's queue is not refused as one.
    assert_eq!(member.largest, 100_000);
    member.emit("join", json!("nobody")).await;
    member.event("init").await;
    member.emit("whiteboard:join", json!({ "boardId": place.board })).await;
    let joined = member.event("whiteboard:joined").await;
    let mut document = joined["document"].clone();
    if !document.is_object() {
        document = json!({ "version": 0, "elements": [], "layers": [] });
    }
    // Twenty times the old limit, and just under what a board may weigh.
    document["elements"] = Value::Array((0..20)
        .map(|n| json!({ "id": format!("text-{n}"), "type": "text", "x": n, "y": n, "text": letters(100_000) }))
        .collect());
    let sent = member.emit("whiteboard:snapshot", json!({ "boardId": place.board, "document": document })).await;
    assert_eq!(sent, StatusCode::OK);
    member.still_works().await;
    let mut kept = 0;
    for _ in 0..100 {
        kept = place.state.wdb.get_whiteboard_doc(&place.board).await.unwrap().map_or(0, |kept| kept.len());
        if kept > 2_000_000 { break; }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(kept > 2_000_000, "kept {kept} bytes; heard {:?}", member.events);
}

#[tokio::test]
async fn one_that_is_too_large_is_said_and_the_connection_stays() {
    let place = place().await;
    let mut member = Client::signed_in(&place.app, &place.member).await;
    for _ in 0..3 {
        assert_eq!(member.emit("whiteboard:snapshot", json!({ "boardId": place.board, "document": { "a": letters(3_000_000) } })).await, StatusCode::OK);
        let told = member.event("request-too-large").await;
        assert_eq!(told["most"], 3_000_000);
        assert!(told["error"].as_str().unwrap().contains("too large"));
    }
    member.still_works().await;
    // Nothing that large is even read to its end.
    assert_eq!(member.post(letters(16_000_001)).await, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn strangers_and_guests_get_no_such_room() {
    let place = place().await;
    let stranger = Client::open(&place.app).await;
    assert_eq!(stranger.post(format!("40{}", json!({ "token": letters(100_000) }))).await, StatusCode::PAYLOAD_TOO_LARGE);

    let mut guest = Client::signed_in(&place.app, &place.guest).await;
    assert_eq!(guest.emit("message", json!({ "text": letters(100_000) })).await, StatusCode::OK);
    assert_eq!(guest.event("request-too-large").await["most"], 100_000);
    guest.still_works().await;
}

#[tokio::test]
async fn only_the_name_the_app_was_given_leads_to_a_connection() {
    let place = place().await;
    let mut member = Client::signed_in(&place.app, &place.member).await;
    let given = member.path.rsplit("sid=").next().unwrap().to_owned();
    let inner = place.state.socket_io().unwrap().sockets()[0].id.to_string();
    assert!(given.starts_with(&inner) && given.len() == 48);
    let nearly = format!("{}{}", &given[..47], if given.ends_with('0') { '1' } else { '0' });
    let other = Client::open(&place.app).await.path.rsplit("sid=").next().unwrap().to_owned();
    let mixed = format!("{inner}{}", &other[16..]);
    for wrong in ["", "x", "AAAAAAAAAAAAAAHs", &inner, &nearly, &mixed, &format!("{inner}&sid={given}")] {
        for (method, body) in [(Method::POST, "41"), (Method::GET, "")] {
            let path = format!("/socket.io/?EIO=4&transport=polling&sid={wrong}");
            let (status, said) = Client::ask(&place.app, method, &path, body.into()).await;
            assert_eq!((status, said.contains("Session ID unknown")), (StatusCode::BAD_REQUEST, true), "{wrong}: {said}");
        }
    }
    member.still_works().await;
}

#[tokio::test]
async fn a_message_under_another_name_or_after_signing_out_goes_nowhere() {
    let place = place().await;
    let owner = place.state.owner_user_id.read().await.unwrap() as u64;
    let room = place.state.wdb.create_channel("Talk", ChannelKind::Text, owner, false).await.unwrap();
    place.state.wdb.add_channel_member(&room, owner, MemberRole::Member).await.unwrap();
    let message = |text: &str| format!("42{}", json!(["message", { "channelId": room, "clientMessageId": text, "text": text }]));
    let texts = || async { place.state.wdb.list_messages_typed(&room, 100).await.unwrap().into_iter().map(|kept| kept.content).collect::<Vec<_>>() };

    let mut member = Client::signed_in(&place.app, &place.member).await;
    assert_eq!(member.post(message("mine")).await, StatusCode::OK);
    member.event("message-accepted").await;
    let inner = place.state.socket_io().unwrap().sockets()[0].id.to_string();
    let path = format!("/socket.io/?EIO=4&transport=polling&sid={inner}");
    assert_eq!(Client::ask(&place.app, Method::POST, &path, message("not mine")).await.0, StatusCode::BAD_REQUEST);
    member.still_works().await;

    let signed_out = Request::post("/api/auth/logout")
        .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3210))))
        .header("authorization", format!("Bearer {}", place.member))
        .body(Body::empty())
        .unwrap();
    assert_eq!(place.app.clone().oneshot(signed_out).await.unwrap().status(), StatusCode::OK);
    // The first request may still find the connection, with nobody signed in on it. That ends it.
    let first = member.post(message("too late")).await;
    let mut refused = first == StatusCode::BAD_REQUEST;
    for _ in 0..100 {
        if refused { break; }
        tokio::time::sleep(Duration::from_millis(50)).await;
        refused = member.post(message("too late")).await == StatusCode::BAD_REQUEST;
    }
    assert!(refused, "the name still leads somewhere");
    assert_eq!(texts().await, ["mine"]);
}

/// Others in a room see who is in it. What they see never opens a request in that person's place.
#[tokio::test]
async fn the_name_in_a_call_list_is_no_way_in() {
    let place = place().await;
    let state = &place.state;
    let owner = state.owner_user_id.read().await.unwrap() as u64;
    let second = state.wdb.create_user("second", None, "registered-test-hash").await.unwrap();
    let (mut rooms, wanted) = (vec![], [ChannelKind::Voice, ChannelKind::Text]);
    for kind in wanted {
        let room = state.wdb.create_channel("Room", kind, owner, false).await.unwrap();
        for person in [owner, second] {
            state.wdb.add_channel_member(&room, person, MemberRole::Member).await.unwrap();
        }
        rooms.push(room);
    }
    let mut first = Client::signed_in(&place.app, &place.member).await;
    first.emit("join", json!("owner")).await;
    first.event("init").await;
    first.emit("voice-channel-join", json!({ "channelId": rooms[0], "requestId": "a" })).await;
    first.event("voice-channel-admitted").await;
    let mut other = Client::signed_in(&place.app, &token(state, second, false)).await;
    other.emit("join", json!("second")).await;
    other.event("init").await;
    other.emit("voice-channel-join", json!({ "channelId": rooms[0], "requestId": "b" })).await;
    let list = other.event("voice-channel-state").await;
    let name = list["members"].as_array().unwrap().iter()
        .find(|person| person["userId"] == format!("user-{owner}")).unwrap()["socketId"].as_str().unwrap().to_owned();
    assert!(first.path.contains(&format!("sid={name}")), "the list names the connection");
    let path = format!("/socket.io/?EIO=4&transport=polling&sid={name}");
    let body = format!("42{}", json!(["message", { "channelId": rooms[1], "clientMessageId": "x", "text": "x" }]));
    let (status, said) = Client::ask(&place.app, Method::POST, &path, body).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{said}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(state.wdb.list_messages_typed(&rooms[1], 100).await.unwrap().is_empty());
    first.still_works().await;
    other.still_works().await;
}
