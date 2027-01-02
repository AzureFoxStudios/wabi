//! Whiteboard policy ownership and live-edit boundaries through real REST/Socket.IO.
use std::{path::Path, sync::Arc, time::Duration};

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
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

/// These fixtures put guest accounts on the server. With no saved join
/// setting guest access is closed (owner's answer 1), and a server whose guest
/// access is closed signs its guests out (answer 2), so the fixture saves
/// guest access open, as a server that has guests would.
fn admit_guests(path: &Path) {
    std::fs::create_dir_all(path).unwrap();
    std::fs::write(
        path.join("admin_policies.json"),
        r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#,
    )
    .unwrap();
}

async fn server(path: &Path) -> Arc<AppState> {
    admit_guests(path);
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "realtime-security-test-only".into(),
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

async fn accounts(state: &AppState) -> (u64, u64, u64) {
    let member = state
        .wdb
        .create_user("member", None, "registered-test-hash")
        .await
        .unwrap();
    let owner = state
        .wdb
        .create_user("owner", None, "registered-test-hash")
        .await
        .unwrap();
    let guest = state.wdb.create_user("guest", None, "").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    (member, owner, guest)
}

fn claims(uid: u64, guest: bool) -> JwtClaims {
    let now = chrono::Utc::now().timestamp();
    JwtClaims {
        sub: uid.to_string(),
        username: format!("account-{uid}"),
        is_guest: guest,
        exp: now + 3600,
        iat: now,
        jti: uuid::Uuid::new_v4().to_string(),
        stepup: false,
        token_type: "access".into(),
    }
}

fn jwt(state: &AppState, claims: &JwtClaims) -> String {
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        claims,
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn app(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

struct SocketClient {
    app: Router,
    sid: String,
    socket_id: String,
    events: Vec<Value>,
}

impl SocketClient {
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
        .expect("socket transport timed out")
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

    async fn namespace(app: &Router, token: &str) -> (Self, String) {
        let open = Self::transport(
            app,
            Method::GET,
            "/socket.io/?EIO=4&transport=polling",
            String::new(),
        )
        .await;
        let open: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self {
            app: app.clone(),
            sid: open["sid"].as_str().unwrap().into(),
            socket_id: String::new(),
            events: vec![],
        };
        Self::transport(
            app,
            Method::POST,
            &client.path(),
            format!("40{}", json!({"token": token})),
        )
        .await;
        let result = client.namespace_answer().await;
        if let Some(socket_id) = socket_connect::accepted_socket_id(&result) {
            client.socket_id = socket_id;
        }
        (client, result)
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
        let (mut client, result) = Self::namespace(app, token).await;
        assert!(result.starts_with("40"), "{result}");
        client
            .emit("join", json!("client-supplied identity is ignored"))
            .await;
        client.event("init").await;
        client
    }

    async fn emit(&self, name: &str, payload: Value) {
        Self::transport(
            &self.app,
            Method::POST,
            &self.path(),
            format!("42{}", json!([name, payload])),
        )
        .await;
    }

    async fn event(&mut self, name: &str) -> Value {
        for _ in 0..20 {
            if let Some(index) = self.events.iter().position(|event| event[0] == name) {
                return self.events.remove(index)[1].clone();
            }
            let result = Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
            for packet in result.split('\u{1e}') {
                if let Some(event) = packet.strip_prefix("42") {
                    self.events.push(serde_json::from_str(event).unwrap());
                } else if packet == "2" {
                    Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await;
                }
            }
        }
        panic!("no {name} event");
    }

    async fn barrier(&mut self) {
        self.emit("get-role-definitions", json!(null)).await;
        self.event("role-definitions-updated").await;
    }
}

async fn unique_channel(state: &AppState, name: &str, kind: ChannelKind, owner: u64) -> String {
    // Whiteboard versions are process-wide. Independent AppStates start their
    // commit sequences at the same value, so create_channel's sequence-derived
    // IDs let parallel fixtures overwrite each other's version entries.
    // A real durable own-stream creation keeps the fixture identity isolated.
    let channel_id = format!("whiteboard-fixture-{}", uuid::Uuid::new_v4());
    let mut channel = wabidb::domain::Channel::new(&channel_id, name, owner);
    channel.channel_kind = kind;
    let engine = state.wdb.engine();
    engine.get_or_create_stream_key(&channel_id).await.unwrap();
    engine
        .run_command(wabidb::sequencer::types::CommandCommit {
            caller_user_id: owner,
            caller_device_id: "fixture".into(),
            command_name: "unique_whiteboard_channel_fixture".into(),
            idempotency_key: None,
            room_owner_precondition: None,
            essential: true,
            response_tx: tokio::sync::oneshot::channel().0,
            events: vec![wabidb::sequencer::types::EventToWrite {
                stream_id: channel_id.clone(),
                event_type: "channel_created".into(),
                stream_kind: 6,
                record_kind: wabidb::format::record::RecordKind::Event,
                plaintext: serde_json::to_vec(&channel).unwrap(),
            }],
        })
        .await
        .unwrap();
    let persisted = state.wdb.get_channel(&channel_id).await.unwrap().unwrap();
    assert_eq!(persisted.channel_id, channel_id);
    assert_eq!(persisted.channel_kind, kind);
    channel_id
}

async fn board(state: &AppState, owner: u64, members: &[u64]) -> String {
    let channel = unique_channel(state, "policy board", ChannelKind::Whiteboard, owner).await;
    for &member in members {
        state
            .wdb
            .add_channel_member(&channel, member, MemberRole::Member)
            .await
            .unwrap();
    }
    format!("channel:{channel}")
}

async fn set_role(state: &AppState, uid: u64, name: &str) {
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({
                "userId":uid, "workspaceId":"default-workspace", "role":name, "assignedBy":uid
            }),
        )
        .await
        .unwrap();
}

async fn saved(state: &AppState, board: &str) -> Value {
    let raw = state.wdb.get_whiteboard_doc(board).await.unwrap().unwrap();
    serde_json::from_str(&raw).unwrap()
}

async fn put_document(
    app: &Router,
    state: &AppState,
    uid: u64,
    board: &str,
    doc: Value,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/whiteboard/boards/{board}/document"))
                .header(
                    "authorization",
                    format!("Bearer {}", jwt(state, &claims(uid, false))),
                )
                .header("content-type", "application/json")
                .body(Body::from(doc.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn policy(role: &str) -> Value {
    json!({"access":"open", "writeAccess":"anyone", "drawRole":role})
}

#[tokio::test]
async fn rest_whiteboard_policy_requires_owner_and_enforces_current_role_rank() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let moderator = state
        .wdb
        .create_user("moderator", None, "registered-test-hash")
        .await
        .unwrap();
    let admin = state
        .wdb
        .create_user("admin", None, "registered-test-hash")
        .await
        .unwrap();
    set_role(&state, moderator, "Moderator").await;
    set_role(&state, admin, "Admin").await;
    let board = board(&state, owner, &[owner, member, moderator, admin]).await;
    let app = app(&state);

    // An absent policy deliberately retains legacy participant drawing.
    assert_eq!(
        put_document(
            &app,
            &state,
            member,
            &board,
            json!({"version":0,"elements":[{"id":"legacy-drawing"}]})
        )
        .await
        .0,
        StatusCode::OK
    );
    for uid in [member, moderator, admin] {
        let before = saved(&state, &board).await;
        let seq = state.wdb.engine().projection_state().applied_commit_seq();
        let mut changed = before.clone();
        changed["policy"] = policy("owner");
        assert_eq!(
            put_document(&app, &state, uid, &board, changed).await.0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(saved(&state, &board).await, before);
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            seq
        );
    }

    for (draw_role, minimum) in [
        ("participants", 1),
        ("moderators", 2),
        ("admins", 3),
        ("owner", 4),
    ] {
        let mut next = saved(&state, &board).await;
        next["policy"] = policy(draw_role);
        let (status, response) = put_document(&app, &state, owner, &board, next).await;
        assert_eq!(status, StatusCode::OK, "owner sets {draw_role}: {response}");
        for (uid, rank) in [(member, 1), (moderator, 2), (admin, 3), (owner, 4)] {
            let before = saved(&state, &board).await;
            let mut drawing = before.clone();
            drawing["elements"] = json!([{"id":format!("drawing-{uid}-{draw_role}")}]);
            let seq = state.wdb.engine().projection_state().applied_commit_seq();
            let (status, response) = put_document(&app, &state, uid, &board, drawing).await;
            if rank >= minimum {
                assert_eq!(
                    status,
                    StatusCode::OK,
                    "{draw_role} rank {rank}: {response}"
                );
                assert_eq!(saved(&state, &board).await["policy"], policy(draw_role));
            } else {
                assert_eq!(status, StatusCode::FORBIDDEN, "{draw_role} rank {rank}");
                assert_eq!(saved(&state, &board).await, before);
                assert_eq!(
                    state.wdb.engine().projection_state().applied_commit_seq(),
                    seq
                );
            }
        }
    }
}

/// A board's files have the address this server writes for them, in what is stored and in what is handed on.
#[tokio::test]
async fn nobody_is_handed_a_board_file_on_another_server() {
    const ELSEWHERE: &str = "https://other.example/api/whiteboard/boards/a/files/b";
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let board = board(&state, owner, &[owner, member]).await;
    let app = app(&state);
    let layer = json!({"id":"paint", "mode":"raster", "assetId":"b", "assetUrl":ELSEWHERE});
    let bad = json!({"version":0, "layers":[layer], "elements":[{"id":"e", "type":"image", "src":ELSEWHERE}]});
    let clean = |board: &Value| {
        assert!(!board.to_string().contains("other.example"), "{board}");
        assert_eq!(board["layers"][0]["id"], "paint");
        assert_eq!(board["elements"][0]["id"], "e");
    };

    // One that was stored by an earlier version, read in both ways.
    state.wdb.put_whiteboard_doc(&board, &bad.to_string()).await.unwrap();
    let mut owner_socket = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    owner_socket.emit("whiteboard:join", json!({"boardId":board})).await;
    clean(&owner_socket.event("whiteboard:joined").await["document"]);
    let answer = app.clone().oneshot(Request::builder().uri(format!("/whiteboard/boards/{board}/document"))
        .header("authorization", format!("Bearer {}", jwt(&state, &claims(owner, false))))
        .body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(answer.status(), StatusCode::OK);
    clean(&serde_json::from_slice(&to_bytes(answer.into_body(), 1024 * 1024).await.unwrap()).unwrap());

    // Live, saved over the connection and saved by a request.
    let mut socket = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    socket.emit("whiteboard:join", json!({"boardId":board})).await;
    socket.event("whiteboard:joined").await;
    for patch in [
        json!({"op":"layer:create", "patchId":"1", "layer":layer}),
        json!({"op":"layer:update", "patchId":"2", "id":"paint", "changes":{"assetId":"b", "assetUrl":ELSEWHERE}}),
        json!({"op":"create", "patchId":"3", "element":{"id":"e", "type":"image", "src":ELSEWHERE}}),
        json!({"op":"create", "patchId":"4", "element":{"id":"e", "type":"image", "src":[ELSEWHERE]}}),
        json!({"op":"update", "patchId":"5", "id":"e", "changes":{"src":ELSEWHERE.replace("https:", "/")}}),
    ] {
        socket.emit("whiteboard:patch", json!({"boardId":board, "patch":patch})).await;
        let heard = owner_socket.event("whiteboard:patch").await;
        assert_eq!(heard["patch"]["patchId"], patch["patchId"]);
        assert!(!heard.to_string().contains("other.example"), "{heard}");
    }
    socket.emit("whiteboard:snapshot", json!({"boardId":board, "document":bad})).await;
    clean(&owner_socket.event("whiteboard:snapshot").await["document"]);
    clean(&saved(&state, &board).await);
    let mut again = bad.clone();
    again["version"] = json!(1);
    assert_eq!(put_document(&app, &state, member, &board, again).await.0, StatusCode::OK);
    clean(&saved(&state, &board).await);
}

/// A page that sends and hears only what changed, or one from before that.
async fn drawing(app: &Router, state: &AppState, uid: u64, board: &str, changes: bool) -> SocketClient {
    let mut socket = SocketClient::connect(app, &jwt(state, &claims(uid, false))).await;
    let mut join = json!({"boardId":board});
    if changes { join["changes"] = json!(true); }
    socket.emit("whiteboard:join", join).await;
    let joined = socket.event("whiteboard:joined").await;
    assert_eq!(joined["capability"]["changes"], changes);
    assert_eq!(joined["capability"]["maxBytes"], 2 * 1024 * 1024);
    socket
}

async fn save(socket: &mut SocketClient, board: &str, base: u64, change: Value) -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    socket.emit("whiteboard:save", json!({"boardId":board, "saveId":id, "base":base, "change":change})).await;
    // By the clock: forty round trips inside one process are over before a busy disk has stored anything.
    let until = tokio::time::Instant::now() + Duration::from_secs(20);
    while tokio::time::Instant::now() < until {
        if let Some(at) = socket.events.iter().position(|event| {
            matches!(event[0].as_str(), Some("whiteboard:ack" | "whiteboard:error")) && event[1]["saveId"] == id.as_str()
        }) {
            return socket.events.remove(at)[1].clone();
        }
        socket.barrier().await;
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("no answer to a save");
}

/// Two people save at once: each keeps what the other did, and only the same thing twice is a conflict.
#[tokio::test]
async fn a_saved_change_goes_into_the_stored_board_and_is_told_in_the_form_each_page_knows() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let board = board(&state, owner, &[owner, member]).await;
    let app = app(&state);
    let stored = json!({"version":0, "elements":[{"id":"a", "x":1, "note":"stays"}, {"id":"b", "x":1}], "layers":[{"id":"l", "blendMode":"multiply"}], "own":"field"});
    assert_eq!(put_document(&app, &state, owner, &board, stored).await.0, StatusCode::OK);

    let mut anna = drawing(&app, &state, owner, &board, true).await;
    let mut ben = drawing(&app, &state, member, &board, true).await;
    let mut old = drawing(&app, &state, member, &board, false).await;

    let moved = json!({"elements":[{"id":"a", "set":{"x":5}}, {"id":"c", "put":{"id":"c", "x":9}}]});
    let answer = save(&mut anna, &board, 1, moved.clone()).await;
    assert_eq!((&answer["version"], &answer["patchId"], answer.get("differs")), (&json!(2), &Value::Null, None));
    let heard = ben.event("whiteboard:saved").await;
    assert_eq!(heard, json!({"boardId":board, "version":2, "change":moved}));
    let whole = old.event("whiteboard:snapshot").await["document"].clone();
    assert_eq!(whole, saved(&state, &board).await);
    assert_eq!(whole["version"], 2);
    assert_eq!(whole["own"], "field");
    assert_eq!(whole["elements"], json!([{"id":"a", "x":5, "note":"stays"}, {"id":"b", "x":1}, {"id":"c", "x":9}]));

    // Measured against the board before that, about another thing: both stay.
    let answer = save(&mut ben, &board, 1, json!({"elements":[{"id":"b", "gone":true}], "board":{"set":{"backgroundColor":"#123456"}}})).await;
    assert_eq!(answer["version"], 3);
    let now = saved(&state, &board).await;
    assert_eq!(now["elements"], json!([{"id":"a", "x":5, "note":"stays"}, {"id":"c", "x":9}]));
    assert_eq!(now["backgroundColor"], "#123456");
    assert_eq!(anna.event("whiteboard:saved").await["version"], 3);

    // The same thing: nothing of it goes in, also not what would have fitted.
    let answer = save(&mut ben, &board, 1, json!({"elements":[{"id":"a", "set":{"x":7}}, {"id":"d", "put":{"id":"d"}}]})).await;
    assert_eq!(answer["code"], "VERSION_CONFLICT");
    // Something that is gone, a version nobody had, and one this server does not remember.
    assert_eq!(save(&mut ben, &board, 3, json!({"elements":[{"id":"b", "set":{"x":7}}]})).await["code"], "VERSION_CONFLICT");
    assert_eq!(save(&mut ben, &board, 9, json!({"elements":[{"id":"d", "put":{"id":"d"}}]})).await["code"], "VERSION_CONFLICT");
    assert_eq!(save(&mut ben, &board, 0, json!({"elements":[{"id":"d", "put":{"id":"d"}}]})).await["code"], "VERSION_CONFLICT");
    assert_eq!(saved(&state, &board).await, now);
    // The answer to the first got lost, so it is sent again: it is already there.
    assert_eq!(save(&mut anna, &board, 1, moved).await["version"], 4);
    assert_eq!(saved(&state, &board).await["elements"], now["elements"]);

    // An old page saves its whole board in between. What it touched is not known.
    old.event("whiteboard:snapshot").await;
    let mut whole = old.event("whiteboard:snapshot").await["document"].clone();
    whole["elements"].as_array_mut().unwrap().push(json!({"id":"old"}));
    old.emit("whiteboard:snapshot", json!({"boardId":board, "document":whole})).await;
    assert_eq!(old.event("whiteboard:ack").await["version"], 5);
    assert_eq!(anna.event("whiteboard:snapshot").await["document"]["version"], 5);
    assert_eq!(save(&mut anna, &board, 4, json!({"elements":[{"id":"e", "put":{"id":"e"}}]})).await["code"], "VERSION_CONFLICT");
    assert_eq!(save(&mut anna, &board, 5, json!({"elements":[{"id":"e", "put":{"id":"e"}}]})).await["version"], 6);

    // Whoever left hears nothing more, in no form.
    for socket in [&mut ben, &mut old] {
        socket.emit("whiteboard:leave", json!({"boardId":board})).await;
        socket.event("whiteboard:left").await;
        socket.events.clear();
    }
    assert_eq!(save(&mut anna, &board, 6, json!({"elements":[{"id":"e", "gone":true}]})).await["version"], 7);
    for socket in [&mut ben, &mut old] {
        socket.barrier().await;
        assert!(!socket.events.iter().any(|event| event[0].as_str().is_some_and(|name| name.starts_with("whiteboard:"))), "{:?}", socket.events);
    }
}

/// A bot can store things without a name. A change speaks of them by name, so they get one, and the same each time.
#[tokio::test]
async fn things_without_a_name_get_one_and_can_be_changed() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let board = board(&state, owner, &[owner, member]).await;
    let app = app(&state);
    // As it was stored before today.
    let stored = json!({"boardId":board, "version":4, "elements":[{"x":1}, {"id":"a"}], "layers":[{"name":"Main"}]});
    state.wdb.put_whiteboard_doc(&board, &stored.to_string()).await.unwrap();
    let mut anna = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    for _ in 0..2 {
        anna.emit("whiteboard:join", json!({"boardId":board, "changes":true})).await;
        let given = anna.event("whiteboard:joined").await["document"].clone();
        assert_eq!((&given["elements"][0]["id"], &given["layers"][0]["id"]), (&json!("unnamed-0"), &json!("unnamed-0")));
    }
    let moved = json!({"elements":[{"id":"unnamed-0", "set":{"x":2}}], "layers":[{"id":"unnamed-0", "set":{"name":"Other"}}]});
    assert_eq!(save(&mut anna, &board, 4, moved).await["version"], 5);
    let now = saved(&state, &board).await;
    assert_eq!(now["elements"], json!([{"id":"unnamed-0", "x":2}, {"id":"a"}]));
    assert_eq!((now["layers"].as_array().unwrap().len(), &now["layers"][0]["name"]), (1, &json!("Other")));
    // And from now on when it is stored.
    let again = json!({"version":5, "elements":[{"x":1}], "layers":[]});
    assert_eq!(put_document(&app, &state, owner, &board, again).await.0, StatusCode::OK);
    assert_eq!(saved(&state, &board).await["elements"][0]["id"], "unnamed-0");
    // The names count: with them it is too large.
    let many = json!({"version":6, "elements":vec![json!({}); 150_000], "layers":[]});
    assert!(many.to_string().len() < 1_000_000);
    assert_eq!(put_document(&app, &state, owner, &board, many.clone()).await.0, StatusCode::PAYLOAD_TOO_LARGE);
    anna.emit("whiteboard:snapshot", json!({"boardId":board, "document":many})).await;
    assert_eq!(anna.event("whiteboard:error").await["code"], "PAYLOAD_TOO_LARGE");
    assert_eq!(saved(&state, &board).await["version"], 6);
}

/// What a save of a change may do is what a save of the whole board may do, and every refusal names the save.
#[tokio::test]
async fn a_saved_change_is_held_to_the_rules_of_a_whole_board() {
    const ELSEWHERE: &str = "https://other.example/api/whiteboard/boards/a/files/b";
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let stranger = state.wdb.create_user("stranger", None, "registered-test-hash").await.unwrap();
    let place = unique_channel(&state, "closed place", ChannelKind::Whiteboard, owner).await;
    for uid in [owner, member] {
        state.wdb.add_channel_member(&place, uid, MemberRole::Member).await.unwrap();
    }
    let group = format!("group-{}", uuid::Uuid::new_v4());
    state.wdb.create_group(&group, "private drawings", owner, &[owner, member]).await.unwrap();
    let app = app(&state);
    let board = format!("channel:{place}");
    let mut anna = drawing(&app, &state, owner, &board, true).await;
    let mut ben = drawing(&app, &state, member, &board, true).await;
    let mut outside = SocketClient::connect(&app, &jwt(&state, &claims(stranger, false))).await;
    let line = json!({"elements":[{"id":"line", "put":{"id":"line"}}]});

    assert_eq!(save(&mut outside, &format!("channel:{group}"), 0, line.clone()).await["code"], "UNAUTHORIZED");
    assert!(state.wdb.get_whiteboard_doc(&format!("channel:{group}")).await.unwrap().is_none());

    assert_eq!(save(&mut ben, &board, 0, line.clone()).await["version"], 1);
    for unreadable in [json!(null), json!({"elements":{}}), json!({"elements":[{"id":"line"}]}), json!({"board":{"set":{"version":99}}}), json!({"board":{"set":{"elements":[]}}})] {
        assert_eq!(save(&mut ben, &board, 1, unreadable).await["code"], "INVALID_CHANGE");
    }
    // Who may draw is the owner's to say.
    let closed = json!({"board":{"set":{"policy":policy("owner")}}});
    let refused = save(&mut ben, &board, 1, closed.clone()).await;
    assert_eq!((&refused["code"], &refused["boardId"]), (&json!("READ_ONLY"), &json!(board)));

    // A full board says so, and by how much it may be filled.
    let mut full = saved(&state, &board).await;
    full["elements"].as_array_mut().unwrap().push(json!({"id":"large", "text":"x".repeat(2 * 1024 * 1024 - 50_000)}));
    assert_eq!(put_document(&app, &state, member, &board, full).await.0, StatusCode::OK);
    let refused = save(&mut ben, &board, 2, json!({"elements":[{"id":"more", "put":{"id":"more", "text":"x".repeat(60_000)}}]})).await;
    assert_eq!((&refused["code"], &refused["maxBytes"]), (&json!("PAYLOAD_TOO_LARGE"), &json!(2 * 1024 * 1024)));
    assert_eq!(save(&mut ben, &board, 2, json!({"elements":[{"id":"large", "gone":true}]})).await["version"], 3);

    // An address of another server is taken out, and the sender is told that what is kept is not what was sent.
    anna.barrier().await;
    anna.events.clear();
    let answer = save(&mut ben, &board, 3, json!({"elements":[{"id":"picture", "put":{"id":"picture", "src":ELSEWHERE}}]})).await;
    assert_eq!((&answer["version"], &answer["differs"]), (&json!(4), &json!(true)));
    let heard = anna.event("whiteboard:saved").await;
    assert_eq!(heard["change"]["elements"][0]["id"], "picture");
    assert!(!heard.to_string().contains("other.example") && !saved(&state, &board).await.to_string().contains("other.example"));

    assert_eq!(save(&mut anna, &board, 4, closed).await["version"], 5);
    assert_eq!(ben.event("whiteboard:saved").await["version"], 5);
    let before = saved(&state, &board).await;
    assert_eq!(before["policy"], policy("owner"));
    assert_eq!(save(&mut ben, &board, 5, json!({"elements":[{"id":"line", "gone":true}]})).await["code"], "READ_ONLY");
    assert_eq!(saved(&state, &board).await, before);
}

/// The marks on a drawing are a board of their own, and belong to the room the drawing is in.
#[tokio::test]
async fn marks_on_a_drawing_are_read_and_saved_by_the_people_of_its_room() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let stranger = state.wdb.create_user("stranger", None, "registered-test-hash").await.unwrap();
    let group = format!("group-{}", uuid::Uuid::new_v4());
    state.wdb.create_group(&group, "private drawings", owner, &[owner, member]).await.unwrap();
    let marks = format!("cad-review:{group}:asset-1");
    let app = app(&state);
    let read = |uid: u64| {
        let request = Request::builder().uri(format!("/whiteboard/boards/{marks}/document"))
            .header("authorization", format!("Bearer {}", jwt(&state, &claims(uid, false)))).body(Body::empty()).unwrap();
        app.clone().oneshot(request)
    };
    let document = json!({"version":0, "elements":[{"id":"mark"}]});
    assert_eq!(put_document(&app, &state, stranger, &marks, document.clone()).await.0, StatusCode::FORBIDDEN);
    assert_eq!(put_document(&app, &state, member, &marks, document).await.0, StatusCode::OK);
    assert_eq!(read(stranger).await.unwrap().status(), StatusCode::FORBIDDEN);
    let answer = read(owner).await.unwrap();
    assert_eq!(answer.status(), StatusCode::OK);
    let answer: Value = serde_json::from_slice(&to_bytes(answer.into_body(), 1024 * 1024).await.unwrap()).unwrap();
    assert_eq!(answer["elements"][0]["id"], "mark");
}

/// A played flow map reaches the others under the name this server knows, leaves the saved board
/// alone, and is refused from whoever may not draw.
#[tokio::test]
async fn played_flow_maps_are_relayed_with_the_servers_name_and_never_stored() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let board = board(&state, owner, &[owner, member]).await;
    let app = app(&state);
    let document = json!({"version":0, "elements":[{"id":"part", "type":"flow-node"}]});
    assert_eq!(put_document(&app, &state, member, &board, document).await.0, StatusCode::OK);
    let mut player = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut watcher = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    for socket in [&mut player, &mut watcher] {
        socket.emit("whiteboard:join", json!({"boardId":board})).await;
        assert_eq!(socket.event("whiteboard:joined").await["capability"]["flowRuns"], true);
    }
    let before = saved(&state, &board).await;
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let run = json!({"op":"flow:run", "turn":7, "id":"tab", "patchId":"play", "by":"somebody else",
        "run":{"round":1, "playing":true, "have":[["part", 3]], "held":[], "grew":[], "moved":[]}});
    player.emit("whiteboard:patch", json!({"boardId":board, "patch":run})).await;
    assert_eq!(player.event("whiteboard:ack").await["patchId"], "play");
    let heard = watcher.event("whiteboard:patch").await;
    assert_eq!(heard["patch"]["run"], run["run"]);
    let by = heard["patch"]["by"].as_str().unwrap();
    assert!(!by.is_empty() && by != "somebody else", "{by}");
    assert_eq!(saved(&state, &board).await, before);
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq);

    let mut closed = before.clone();
    closed["policy"] = policy("owner");
    assert_eq!(put_document(&app, &state, owner, &board, closed).await.0, StatusCode::OK);
    player.emit("whiteboard:patch", json!({"boardId":board, "patch":run})).await;
    assert_eq!(player.event("whiteboard:error").await["code"], "READ_ONLY");
    watcher.barrier().await;
    assert!(!watcher.events.iter().any(|event| event[0] == "whiteboard:patch"));
}

#[tokio::test]
async fn malformed_whiteboard_policies_and_live_replace_are_denied_before_publication() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let board = board(&state, owner, &[owner, member]).await;
    let app = app(&state);
    assert_eq!(
        put_document(
            &app,
            &state,
            member,
            &board,
            json!({"version":0,"elements":[{"id":"legacy"}]})
        )
        .await
        .0,
        StatusCode::OK
    );
    let mut participant = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut owner_socket = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    for socket in [&mut participant, &mut owner_socket] {
        socket
            .emit("whiteboard:join", json!({"boardId":board}))
            .await;
        assert_eq!(
            socket.event("whiteboard:joined").await["capability"]["write"],
            true
        );
    }
    participant
        .emit(
            "whiteboard:patch",
            json!({"boardId":board, "patch":{
                "op":"update", "id":"legacy", "changes":{"x":10}, "patchId":"normal-drawing"
            }}),
        )
        .await;
    assert_eq!(
        participant.event("whiteboard:ack").await["patchId"],
        "normal-drawing"
    );
    assert_eq!(
        owner_socket.event("whiteboard:patch").await["patch"]["patchId"],
        "normal-drawing"
    );

    for sender_is_owner in [false, true] {
        let before = saved(&state, &board).await;
        let seq = state.wdb.engine().projection_state().applied_commit_seq();
        let (sender, observer) = if sender_is_owner {
            (&mut owner_socket, &mut participant)
        } else {
            (&mut participant, &mut owner_socket)
        };
        sender
            .emit(
                "whiteboard:patch",
                json!({"boardId":board,"patch":{
                    "op":"replace", "patchId":"forbidden-replace",
                    "document":{"version":before["version"], "policy":policy("owner"),"elements":[]}
                }}),
            )
            .await;
        let error = sender.event("whiteboard:error").await;
        assert_eq!(error["boardId"], board);
        observer.barrier().await;
        sender.barrier().await;
        assert!(!observer
            .events
            .iter()
            .any(|event| event[0] == "whiteboard:patch"
                && event[1]["patch"]["patchId"] == "forbidden-replace"));
        assert!(!sender.events.iter().any(
            |event| event[0] == "whiteboard:ack" && event[1]["patchId"] == "forbidden-replace"
        ));
        assert_eq!(saved(&state, &board).await, before);
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            seq
        );
    }

    for malformed in [
        Value::Null,
        json!([]),
        json!("open"),
        json!({"drawRole":null}),
        json!({"drawRole":17}),
        json!({"drawRole":{}}),
        json!({"drawRole":"unknown"}),
        json!({"access":null}),
        json!({"access":true}),
        json!({"access":"unknown"}),
        json!({"writeAccess":null}),
        json!({"writeAccess":[]}),
        json!({"writeAccess":"unknown"}),
    ] {
        let before = saved(&state, &board).await;
        let seq = state.wdb.engine().projection_state().applied_commit_seq();
        for uid in [member, owner] {
            let mut incoming = before.clone();
            incoming["policy"] = malformed.clone();
            let (status, _) = put_document(&app, &state, uid, &board, incoming).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "incoming policy {malformed} uid {uid}"
            );
        }
        assert_eq!(saved(&state, &board).await, before);
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            seq
        );

        // This is a stored legacy/UI record, created through a real durable
        // command; current clients may never interpret present malformed policy as open.
        let mut stored = before.clone();
        stored["policy"] = malformed.clone();
        state
            .wdb
            .put_whiteboard_doc(&board, &stored.to_string())
            .await
            .unwrap();
        let denied_seq = state.wdb.engine().projection_state().applied_commit_seq();
        let (status, _) = put_document(&app, &state, member, &board, stored.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "stored policy {malformed}");
        participant
            .emit(
                "whiteboard:snapshot",
                json!({"boardId":board,"document":stored}),
            )
            .await;
        participant.event("whiteboard:error").await;
        participant.emit("whiteboard:patch", json!({"boardId":board,"patch":{
            "op":"update","id":"legacy","changes":{"x":99},"patchId":"malformed-policy-patch"
        }})).await;
        participant.event("whiteboard:error").await;
        owner_socket.barrier().await;
        assert!(!owner_socket
            .events
            .iter()
            .any(|event| event[0] == "whiteboard:snapshot"
                || (event[0] == "whiteboard:patch"
                    && event[1]["patch"]["patchId"] == "malformed-policy-patch")));
        assert_eq!(saved(&state, &board).await["policy"], malformed);
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            denied_seq
        );

        let mut recovery = saved(&state, &board).await;
        recovery["policy"] = policy("participants");
        assert_eq!(
            put_document(&app, &state, owner, &board, recovery).await.0,
            StatusCode::OK,
            "owner recovers malformed stored policy {malformed}"
        );
    }
    participant
        .emit(
            "whiteboard:patch",
            json!({"boardId":board,"patch":{
                "op":"update","id":"legacy","changes":{"x":42},"patchId":"recovered-drawing"
            }}),
        )
        .await;
    assert_eq!(
        participant.event("whiteboard:ack").await["patchId"],
        "recovered-drawing"
    );
    assert_eq!(
        owner_socket.event("whiteboard:patch").await["patch"]["patchId"],
        "recovered-drawing"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn queued_owner_restriction_orders_before_participant_rest_snapshot_and_live_patch() {
    use wabi_server::api::whiteboard_policy::write_gate;

    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let board = board(&state, owner, &[owner, member]).await;
    let app = app(&state);
    assert_eq!(
        put_document(
            &app,
            &state,
            member,
            &board,
            json!({"version":0,"elements":[{"id":"retained-drawing"}]})
        )
        .await
        .0,
        StatusCode::OK
    );
    let mut participant = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut observer = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    for socket in [&mut participant, &mut observer] {
        socket
            .emit("whiteboard:join", json!({"boardId":board}))
            .await;
        assert_eq!(
            socket.event("whiteboard:joined").await["capability"]["write"],
            true
        );
    }
    let before = saved(&state, &board).await;
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let gate = write_gate(&state, &board).lock().await;
    let mut restriction = before.clone();
    restriction["policy"] = policy("owner");
    restriction["canary"] = json!("owner accepted restriction");
    let mut owner_write = Box::pin(put_document(&app, &state, owner, &board, restriction));
    assert!(futures::poll!(owner_write.as_mut()).is_pending());
    // Let the owner-owned worker poll to the held gate before any later writer
    // is dispatched. The current-thread runtime and FIFO mutex preserve order.
    assert!(
        tokio::time::timeout(Duration::from_millis(25), owner_write.as_mut())
            .await
            .is_err()
    );

    let mut stale = before.clone();
    stale["elements"] = json!([{"id":"must-never-publish"}]);
    let mut participant_write = Box::pin(put_document(&app, &state, member, &board, stale.clone()));
    assert!(futures::poll!(participant_write.as_mut()).is_pending());
    assert!(
        tokio::time::timeout(Duration::from_millis(25), participant_write.as_mut())
            .await
            .is_err()
    );
    participant
        .emit(
            "whiteboard:snapshot",
            json!({"boardId":board,"document":stale}),
        )
        .await;
    participant
        .emit(
            "whiteboard:patch",
            json!({"boardId":board,"patch":{
                "op":"update", "id":"retained-drawing", "changes":{"x":900},
                "patchId":"stale-open-policy-patch"
            }}),
        )
        .await;
    participant.barrier().await;
    assert_eq!(saved(&state, &board).await, before);
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );
    assert!(!participant
        .events
        .iter()
        .any(|event| event[0] == "whiteboard:ack"));
    drop(gate);

    let (status, response) = tokio::time::timeout(Duration::from_secs(3), owner_write)
        .await
        .unwrap();
    assert_eq!(status, StatusCode::OK, "owner restriction: {response}");
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), participant_write)
            .await
            .unwrap()
            .0,
        StatusCode::FORBIDDEN
    );
    for _ in 0..2 {
        let error = participant.event("whiteboard:error").await;
        assert_eq!(error["boardId"], board);
        assert_eq!(error["code"], "READ_ONLY");
    }
    participant.barrier().await;
    observer.barrier().await;
    assert!(!participant
        .events
        .iter()
        .any(|event| event[0] == "whiteboard:ack"));
    assert!(!observer
        .events
        .iter()
        .any(|event| event[0] == "whiteboard:snapshot"
            || (event[0] == "whiteboard:patch"
                && event[1]["patch"]["patchId"] == "stale-open-policy-patch")));
    let current = saved(&state, &board).await;
    assert_eq!(current["policy"], policy("owner"));
    assert_eq!(current["elements"], before["elements"]);
    assert_eq!(current["canary"], "owner accepted restriction");
    assert_eq!(
        current["version"].as_u64().unwrap(),
        before["version"].as_u64().unwrap() + 1
    );
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq + 1
    );

    observer.emit("whiteboard:patch", json!({"boardId":board,"patch":{
        "op":"update", "id":"retained-drawing", "changes":{"x":1}, "patchId":"healthy-owner-patch"
    }})).await;
    assert_eq!(
        observer.event("whiteboard:ack").await["patchId"],
        "healthy-owner-patch"
    );
    assert_eq!(
        participant.event("whiteboard:patch").await["patch"]["patchId"],
        "healthy-owner-patch"
    );
}

async fn publish_board_updates(
    state: &AppState,
    sender: &mut SocketClient,
    retained: &mut SocketClient,
    board: &str,
    canary: &str,
) {
    let version = state
        .wdb
        .get_whiteboard_doc(board)
        .await
        .unwrap()
        .map(|raw| {
            serde_json::from_str::<Value>(&raw).unwrap()["version"]
                .as_u64()
                .unwrap()
        })
        .unwrap_or(0);
    sender
        .emit(
            "whiteboard:snapshot",
            json!({"boardId":board,"document":{
                "version":version, "policy":policy("participants"),
                "elements":[{"id":canary}], "canary":canary
            }}),
        )
        .await;
    let ack = sender.event("whiteboard:ack").await;
    assert_eq!(ack["boardId"], board);
    assert_eq!(ack["version"], version + 1);
    let snapshot = retained.event("whiteboard:snapshot").await;
    assert_eq!(snapshot["boardId"], board);
    assert_eq!(snapshot["document"]["canary"], canary);
    sender
        .emit(
            "whiteboard:patch",
            json!({"boardId":board,"patch":{
                "op":"update", "id":canary, "changes":{"x":42}, "patchId":canary
            }}),
        )
        .await;
    assert_eq!(sender.event("whiteboard:ack").await["patchId"], canary);
    let patch = retained.event("whiteboard:patch").await;
    assert_eq!(patch["boardId"], board);
    assert_eq!(patch["patch"]["patchId"], canary);
    sender
        .emit(
            "whiteboard:cursor",
            json!({"boardId":board,"cursor":{
                "x":9,"y":11,"canary":canary
            }}),
        )
        .await;
    let cursor = retained.event("whiteboard:cursor").await;
    assert_eq!(cursor["boardId"], board);
    assert_eq!(cursor["cursor"]["canary"], canary);
}

async fn assert_board_updates_received(socket: &mut SocketClient, board: &str, canary: &str) {
    let snapshot = socket.event("whiteboard:snapshot").await;
    assert_eq!(snapshot["boardId"], board);
    assert_eq!(snapshot["document"]["canary"], canary);
    let patch = socket.event("whiteboard:patch").await;
    assert_eq!(patch["boardId"], board);
    assert_eq!(patch["patch"]["patchId"], canary);
    let cursor = socket.event("whiteboard:cursor").await;
    assert_eq!(cursor["boardId"], board);
    assert_eq!(cursor["cursor"]["canary"], canary);
}

async fn assert_no_board_updates(socket: &mut SocketClient, boards: &[String]) {
    // This unrelated authorized response is a delivery barrier. The removed
    // socket stays idle through publication and remains a healthy account.
    socket.barrier().await;
    assert!(
        !socket.events.iter().any(|event| {
            matches!(
                event[0].as_str(),
                Some("whiteboard:snapshot" | "whiteboard:saved" | "whiteboard:patch" | "whiteboard:cursor")
            ) && boards
                .iter()
                .any(|board| event[1]["boardId"] == board.as_str())
        }),
        "removed idle socket received whiteboard content: {:?}",
        socket.events
    );
}

#[tokio::test]
async fn tightened_channel_role_gate_evicts_idle_standard_and_cad_whiteboard_receivers() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let retained = state
        .wdb
        .create_user("allowed admin", None, "registered-test-hash")
        .await
        .unwrap();
    set_role(&state, retained, "Admin").await;
    let channel = unique_channel(&state, "role gated drawing", ChannelKind::Text, owner).await;
    for uid in [owner, member, retained] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let boards = [
        format!("channel:{channel}"),
        format!("cad-review:{channel}:asset-role-test"),
    ];
    let app = app(&state);
    let mut author = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut allowed = SocketClient::connect(&app, &jwt(&state, &claims(retained, false))).await;
    let mut removed = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    for (index, board) in boards.iter().enumerate() {
        for socket in [&mut author, &mut allowed, &mut removed] {
            socket
                .emit("whiteboard:join", json!({"boardId":board}))
                .await;
            assert_eq!(
                socket.event("whiteboard:joined").await["boardId"],
                board.as_str()
            );
        }
        let canary = format!("before-role-gate-{index}");
        publish_board_updates(&state, &mut author, &mut allowed, board, &canary).await;
        assert_board_updates_received(&mut removed, board, &canary).await;
    }
    removed.barrier().await;
    removed.events.clear();
    let response = app
        .clone()
        .oneshot(
            Request::put(format!("/server-center/channel-gates/{channel}"))
                .header(
                    "authorization",
                    format!("Bearer {}", jwt(&state, &claims(owner, false))),
                )
                .header("content-type", "application/json")
                .body(Body::from(json!({"minRole":"admin"}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        wabi_server::channel_access::require_access(&state, member as i64, &channel)
            .await
            .is_err()
    );
    assert!(
        wabi_server::channel_access::require_access(&state, retained as i64, &channel)
            .await
            .is_ok()
    );
    // Removed member sends no board message or rejoin after the policy changes.
    for (index, board) in boards.iter().enumerate() {
        publish_board_updates(
            &state,
            &mut author,
            &mut allowed,
            board,
            &format!("after-role-gate-{index}"),
        )
        .await;
    }
    assert_no_board_updates(&mut removed, &boards).await;
}

#[tokio::test]
async fn group_kick_and_leave_evict_idle_standard_and_cad_whiteboard_receivers() {
    for operation in ["kick", "leave"] {
        let directory = tempfile::tempdir().unwrap();
        let state = server(directory.path()).await;
        let (member, owner, _) = accounts(&state).await;
        let retained = state
            .wdb
            .create_user("retained member", None, "registered-test-hash")
            .await
            .unwrap();
        let group = format!("group-{}", uuid::Uuid::new_v4());
        let revision = state
            .wdb
            .create_group(
                &group,
                "private drawings",
                owner,
                &[owner, member, retained],
            )
            .await
            .unwrap();
        let boards = [
            format!("channel:{group}"),
            format!("cad-review:{group}:asset-group-test"),
        ];
        let app = app(&state);
        let mut author = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
        let mut allowed = SocketClient::connect(&app, &jwt(&state, &claims(retained, false))).await;
        let mut removed = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
        for (index, board) in boards.iter().enumerate() {
            for socket in [&mut author, &mut allowed, &mut removed] {
                socket
                    .emit("whiteboard:join", json!({"boardId":board}))
                    .await;
                assert_eq!(
                    socket.event("whiteboard:joined").await["boardId"],
                    board.as_str()
                );
            }
            let canary = format!("before-{operation}-{index}");
            publish_board_updates(&state, &mut author, &mut allowed, board, &canary).await;
            assert_board_updates_received(&mut removed, board, &canary).await;
        }
        removed.barrier().await;
        removed.events.clear();
        let request_id = uuid::Uuid::new_v4().to_string();
        let change = json!({"channelId":group,"requestId":request_id,
            "expectedRevision":revision.to_string(), "userId":format!("user-{member}"),
            "targetUserId":format!("user-{member}")});
        let result = if operation == "kick" {
            author.emit("kick-group-member", change).await;
            author.event("group-operation-result").await
        } else {
            removed.emit("leave-group", change).await;
            removed.event("group-operation-result").await
        };
        assert_eq!(result["ok"], true, "{operation}: {result}");
        assert_eq!(result["requestId"], request_id);
        assert!(
            result["membershipRevision"]
                .as_str()
                .unwrap()
                .parse::<u64>()
                .unwrap()
                > revision
        );
        assert!(
            wabi_server::channel_access::require_access(&state, member as i64, &group)
                .await
                .is_err()
        );
        assert!(
            wabi_server::channel_access::require_access(&state, retained as i64, &group)
                .await
                .is_ok()
        );
        for (index, board) in boards.iter().enumerate() {
            publish_board_updates(
                &state,
                &mut author,
                &mut allowed,
                board,
                &format!("after-{operation}-{index}"),
            )
            .await;
        }
        assert_no_board_updates(&mut removed, &boards).await;
    }
}

#[tokio::test(flavor = "current_thread")]
async fn persisted_channel_ban_orders_pending_board_joins_before_completed_eviction() {
    use wabi_server::api::whiteboard_policy::write_gate;

    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let retained = state
        .wdb
        .create_user("retained viewer", None, "registered-test-hash")
        .await
        .unwrap();
    let channel = unique_channel(&state, "ban race drawings", ChannelKind::Text, owner).await;
    for uid in [owner, member, retained] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let boards = [
        format!("channel:{channel}"),
        format!("cad-review:{channel}:asset-ban-race"),
    ];
    assert!(std::ptr::eq(
        write_gate(&state, &channel),
        write_gate(&state, &boards[0])
    ));
    assert!(std::ptr::eq(
        write_gate(&state, &channel),
        write_gate(&state, &boards[1])
    ));
    let app = app(&state);
    let io = state.socket_io().unwrap();
    let mut author = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut allowed = SocketClient::connect(&app, &jwt(&state, &claims(retained, false))).await;
    let mut removed = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    for (index, board) in boards.iter().enumerate() {
        for socket in [&mut author, &mut allowed, &mut removed] {
            socket
                .emit("whiteboard:join", json!({"boardId":board}))
                .await;
            socket.event("whiteboard:joined").await;
        }
        let canary = format!("before-ban-{index}");
        publish_board_updates(&state, &mut author, &mut allowed, board, &canary).await;
        assert_board_updates_received(&mut removed, board, &canary).await;
    }
    removed.barrier().await;
    removed.events.clear();
    // A second, never-admitted device also tries to enter while the transition
    // is queued; the old device tries to restore its existing rooms.
    let mut pending = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let gate = write_gate(&state, &channel).lock().await;
    for board in &boards {
        removed
            .emit("whiteboard:join", json!({"boardId":board}))
            .await;
        pending
            .emit("whiteboard:join", json!({"boardId":board}))
            .await;
    }
    removed.barrier().await;
    pending.barrier().await;
    assert!(!removed
        .events
        .iter()
        .any(|event| event[0] == "whiteboard:joined"));
    assert!(!pending
        .events
        .iter()
        .any(|event| event[0] == "whiteboard:joined"));

    // Automatic safety/report bans persist before requesting this public
    // eviction seam; the same sequence is exercised without classifier inputs.
    let blacklist = state.get_blacklist().await.unwrap();
    blacklist
        .restrict_channel(&channel, member as i64, "persisted race regression", None)
        .await
        .unwrap();
    assert!(blacklist
        .is_channel_banned(&channel, member as i64)
        .await
        .is_some());
    assert!(!std::fs::read(&state.config.blacklist_file)
        .unwrap()
        .is_empty());
    let mut eviction = Box::pin(wabi_server::socketio::evict_channel_user(
        &io,
        &state,
        &channel,
        member as i64,
    ));
    assert!(
        futures::poll!(eviction.as_mut()).is_pending(),
        "completed eviction must wait for the same channel board gate"
    );
    drop(gate);
    tokio::time::timeout(Duration::from_secs(3), eviction)
        .await
        .unwrap();
    for socket in [&mut removed, &mut pending] {
        let mut denied = Vec::new();
        for _ in 0..boards.len() {
            let error = socket.event("whiteboard:error").await;
            assert_eq!(error["code"], "UNAUTHORIZED");
            denied.push(error["boardId"].as_str().unwrap().to_owned());
        }
        denied.sort();
        let mut expected = boards.to_vec();
        expected.sort();
        assert_eq!(denied, expected);
        socket.barrier().await;
        assert!(
            !socket
                .events
                .iter()
                .any(|event| event[0] == "whiteboard:joined"),
            "pending join restored a receiver after the completed ban"
        );
    }
    for (index, board) in boards.iter().enumerate() {
        publish_board_updates(
            &state,
            &mut author,
            &mut allowed,
            board,
            &format!("after-completed-ban-{index}"),
        )
        .await;
    }
    assert_no_board_updates(&mut removed, &boards).await;
    assert_no_board_updates(&mut pending, &boards).await;
}

#[tokio::test]
async fn whiteboard_cursor_label_is_server_attested() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let board = board(&state, owner, &[owner, member]).await;
    let app = app(&state);
    let mut forger = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut viewer = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    for socket in [&mut forger, &mut viewer] {
        socket
            .emit("whiteboard:join", json!({"boardId":board}))
            .await;
        assert_eq!(socket.event("whiteboard:joined").await["boardId"], board.as_str());
    }
    forger
        .emit(
            "whiteboard:cursor",
            json!({"boardId":board,"username":"owner","color":"#000000","cursor":{
                "x":1,"y":2,"username":"owner","color":"#000000"
            }}),
        )
        .await;
    let cursor = viewer.event("whiteboard:cursor").await;
    assert_eq!(cursor["userId"], format!("user-{member}"));
    assert_eq!(cursor["username"], "member");
    assert_eq!(cursor["cursor"]["username"], "member");
    assert_eq!(cursor["cursor"]["x"], 1);
    assert_eq!(cursor["cursor"]["y"], 2);
}

fn whiteboard_upload_files(state: &AppState) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(&state.config.uploads_dir) else {
        return vec![];
    };
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("wbi-") || name.starts_with("wbf-"))
        .collect();
    names.sort();
    names
}

#[tokio::test]
async fn guest_cannot_publish_whiteboard_image_or_font() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let channel = unique_channel(&state, "guest uploads", ChannelKind::Text, owner).await;
    for uid in [owner, member, guest] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let app = app(&state);

    for (route, name) in [("images", "x.html"), ("fonts", "f.woff2")] {
        for (uid, is_guest, expected) in [
            (guest, true, StatusCode::FORBIDDEN),
            (member, false, StatusCode::OK),
        ] {
            let before = whiteboard_upload_files(&state);
            let boundary = "wabi-boundary";
            let body = format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: application/octet-stream\r\n\r\nupload-canary\r\n--{boundary}--\r\n"
            );
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(format!("/whiteboard/boards/channel%3A{channel}/{route}"))
                        .header(
                            "authorization",
                            format!("Bearer {}", jwt(&state, &claims(uid, is_guest))),
                        )
                        .header(
                            "content-type",
                            format!("multipart/form-data; boundary={boundary}"),
                        )
                        .body(Body::from(body))
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
            assert_eq!(
                status,
                expected,
                "{route} uid {uid}: {}",
                String::from_utf8_lossy(&bytes)
            );
            let after = whiteboard_upload_files(&state);
            if expected == StatusCode::OK {
                assert_eq!(after.len(), before.len() + 1, "{route} member upload published");
            } else {
                assert_eq!(after, before, "{route}: nothing the guest sent was published");
            }
        }
    }
    assert_eq!(whiteboard_upload_files(&state).len(), 2);
}

async fn upload_whiteboard_file(
    app: &Router,
    state: &AppState,
    uid: u64,
    channel: &str,
    route: &str,
    name: &str,
) -> (StatusCode, Value) {
    let boundary = "wabi-boundary";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: application/octet-stream\r\n\r\nupload-canary\r\n--{boundary}--\r\n"
    );
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/whiteboard/boards/channel%3A{channel}/{route}"))
                .header(
                    "authorization",
                    format!("Bearer {}", jwt(state, &claims(uid, false))),
                )
                .header(
                    "content-type",
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn fetch_whiteboard_file(
    app: &Router,
    state: &AppState,
    uid: u64,
    channel: &str,
    file_id: &str,
) -> (StatusCode, Vec<u8>) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!(
                    "/whiteboard/boards/channel%3A{channel}/files/{}",
                    urlencoding::encode(file_id)
                ))
                .header(
                    "authorization",
                    format!("Bearer {}", jwt(state, &claims(uid, false))),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, bytes.to_vec())
}

/// A group whose participants are `member` and a second member; the server
/// owner is not in it.
async fn group_without_owner(state: &AppState, member: u64) -> (String, u64) {
    let member2 = state
        .wdb
        .create_user("member2", None, "registered-test-hash")
        .await
        .unwrap();
    let group = unique_channel(state, "group-wb", ChannelKind::GroupDm, member).await;
    for uid in [member, member2] {
        state
            .wdb
            .add_channel_member(&group, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    (group, member2)
}

#[tokio::test]
async fn non_participant_cannot_upload_whiteboard_images_or_fonts_even_as_owner() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let (group, _) = group_without_owner(&state, member).await;
    let app = app(&state);

    for (route, name) in [("images", "x.png"), ("fonts", "f.woff2")] {
        let before = whiteboard_upload_files(&state);
        let (status, body) = upload_whiteboard_file(&app, &state, owner, &group, route, name).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{route}: {body}");
        assert_eq!(body, json!({"success": false, "error": "Access denied"}), "{route}");
        assert_eq!(
            whiteboard_upload_files(&state),
            before,
            "{route}: nothing the owner sent to a group they are not in was published"
        );

        let (status, body) = upload_whiteboard_file(&app, &state, member, &group, route, name).await;
        assert_eq!(status, StatusCode::OK, "{route}: {body}");
        assert_eq!(body["success"], true, "{route}");
        assert_eq!(
            whiteboard_upload_files(&state).len(),
            before.len() + 1,
            "{route}: the participant's upload was published"
        );
    }
}

// These pin the /api/whiteboard/.../files route only. The canonical
// /uploads/{id} URL stays a capability URL without a per-member ACL
// (docs/PROJECT_STATUS.md, "Upload URLs remain capability URLs"), so these
// tests are not a file ACL.
#[tokio::test]
async fn whiteboard_file_route_refuses_a_non_participant() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let (group, _) = group_without_owner(&state, member).await;
    let app = app(&state);

    for (route, name, id_field) in [("images", "x.png", "fileId"), ("fonts", "f.woff2", "fontId")] {
        let (status, uploaded) = upload_whiteboard_file(&app, &state, member, &group, route, name).await;
        assert_eq!(status, StatusCode::OK, "{route}: {uploaded}");
        let file_id = uploaded[id_field].as_str().unwrap().to_string();

        let (status, bytes) = fetch_whiteboard_file(&app, &state, owner, &group, &file_id).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{route}");
        assert_eq!(
            bytes, b"Access denied",
            "{route}: the whiteboard file route gave the owner no bytes"
        );

        let (status, bytes) = fetch_whiteboard_file(&app, &state, member, &group, &file_id).await;
        assert_eq!(status, StatusCode::OK, "{route}");
        assert_eq!(bytes, b"upload-canary", "{route}");

        // By design, anyone holding the id reads it at the canonical URL,
        // signed in or not: a capability URL, not a file ACL.
        let response = wabi_server::app_router::build_app_router(state.clone())
            .oneshot(
                Request::get(format!("/uploads/{file_id}"))
                    .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                        [127, 0, 0, 1],
                        3001,
                    ))))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            StatusCode::OK,
            "{route}: /uploads/{{id}} is a capability URL, not a file ACL"
        );
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        assert_eq!(&bytes[..], b"upload-canary", "{route}");
    }
}

// Pins the /api/whiteboard/.../files route only; see the note above
// whiteboard_file_route_refuses_a_non_participant.
#[tokio::test]
async fn a_board_file_cannot_be_fetched_through_another_boards_path() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, _owner, _) = accounts(&state).await;
    let (group, member2) = group_without_owner(&state, member).await;
    let other = unique_channel(&state, "other board", ChannelKind::Text, member2).await;
    state
        .wdb
        .add_channel_member(&other, member2, MemberRole::Member)
        .await
        .unwrap();
    let app = app(&state);

    for (route, name, id_field) in [("images", "x.png", "fileId"), ("fonts", "f.woff2", "fontId")] {
        let (status, uploaded) = upload_whiteboard_file(&app, &state, member, &group, route, name).await;
        assert_eq!(status, StatusCode::OK, "{route}: {uploaded}");
        let file_id = uploaded[id_field].as_str().unwrap().to_string();

        // member2 reads both boards, but the group's file is not the other board's.
        let (status, bytes) = fetch_whiteboard_file(&app, &state, member2, &other, &file_id).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{route}");
        assert_eq!(bytes, b"Access denied", "{route}");

        let (status, bytes) = fetch_whiteboard_file(&app, &state, member2, &group, &file_id).await;
        assert_eq!(status, StatusCode::OK, "{route}");
        assert_eq!(bytes, b"upload-canary", "{route}");
    }
}

#[tokio::test]
async fn custom_member_draw_role_excludes_guest_accounts() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let board = board(&state, owner, &[owner, member, guest]).await;
    let app = app(&state);

    let mut doc = json!({"version":0,"elements":[{"id":"owner-drawing"}]});
    doc["policy"] = json!({"access":"open","writeAccess":"anyone",
        "drawRole":"custom","drawRoles":["member"]});
    let (status, response) = put_document(&app, &state, owner, &board, doc).await;
    assert_eq!(status, StatusCode::OK, "{response}");

    // A registered member with no stored role is admitted as 'member'.
    let mut drawing = saved(&state, &board).await;
    drawing["elements"] = json!([{"id":"member-drawing"}]);
    let (status, response) = put_document(&app, &state, member, &board, drawing).await;
    assert_eq!(status, StatusCode::OK, "{response}");

    // A guest row (empty password hash) does not count as 'member'.
    let before = saved(&state, &board).await;
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let mut wipe = before.clone();
    wipe["elements"] = json!([]);
    assert_eq!(
        put_document(&app, &state, guest, &board, wipe).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(saved(&state, &board).await, before);
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );
}

#[tokio::test]
async fn custom_draw_roles_ignore_a_staff_or_member_role_stored_for_a_bot() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _guest) = accounts(&state).await;
    let bot = state
        .wdb
        .create_user("draw-bot", None, "registered-test-hash")
        .await
        .unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let board = board(&state, owner, &[owner, member, bot]).await;
    let app = app(&state);

    for (stored, allowed) in [("Admin", "admin"), ("Moderator", "mod"), ("Member", "member")] {
        set_role(&state, bot, stored).await;
        set_role(&state, member, stored).await;
        let mut doc = json!({"version":0,"elements":[]});
        if let Some(current) = state.wdb.get_whiteboard_doc(&board).await.unwrap() {
            doc = serde_json::from_str(&current).unwrap();
        }
        doc["policy"] = json!({"access":"open","writeAccess":"anyone",
            "drawRole":"custom","drawRoles":[allowed]});
        let (status, response) = put_document(&app, &state, owner, &board, doc).await;
        assert_eq!(status, StatusCode::OK, "{response}");

        // A person holding the role still draws.
        let mut drawing = saved(&state, &board).await;
        drawing["elements"] = json!([{"id": format!("member-{allowed}")}]);
        let (status, response) = put_document(&app, &state, member, &board, drawing).await;
        assert_eq!(status, StatusCode::OK, "{stored}: {response}");

        // A bot holding the same stored role is refused and nothing is committed.
        let before = saved(&state, &board).await;
        let seq = state.wdb.engine().projection_state().applied_commit_seq();
        let mut wipe = before.clone();
        wipe["elements"] = json!([]);
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri(format!("/whiteboard/boards/{board}/document"))
                    .header("authorization", format!("Bot {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(wipe.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{stored}");
        assert_eq!(saved(&state, &board).await, before);
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            seq
        );
    }
}
