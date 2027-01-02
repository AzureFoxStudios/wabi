//! Server-side contract for the experimental DM/group encryption boundary.
//!
//! These tests turn the server-provable parts of the checklist in
//! `docs/PRIVACY_STANCE.md` ("Experimental encryption is not a verified E2EE
//! guarantee") into regressions against the real API router, the real
//! Socket.IO layer, the raw `/ws` socket and real WabiDB storage on disposable
//! data directories. They prove what the Authority accepts and stores. They do
//! not prove anything about client cryptography, key verification, attachments
//! or a malicious Authority: the encryption remains experimental and is not an
//! independently verified operator-blind guarantee.
//!
//! The test client never holds real keys. Device "public keys", wrapped room
//! keys and message ciphertext are opaque random strings in the shapes the
//! server validates; the server cannot tell the difference, which is the point.
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    app_router::build_app_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{domain::MemberRole, engine::wabi_store::WabiStore};

const PREFIX: &str = "wabi-e2ee-v1:";

// ---------------------------------------------------------------------------
// Fixture: server, credentials, router
// ---------------------------------------------------------------------------

fn server_config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "dm-encryption-contract-only".into(),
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

async fn server(path: &Path) -> Arc<AppState> {
    open_server(server_config(path)).await
}

/// A restarted writer may briefly still hold the advisory lock while its disk
/// workers drain. Retry only that, never unlink the lock.
async fn open_server(config: ServerConfig) -> Arc<AppState> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        match AppState::new(config.clone()).await {
            Ok(state) => return Arc::new(state),
            Err(error)
                if error
                    .downcast_ref::<wabidb::error::WabiError>()
                    .is_some_and(|e| matches!(e, wabidb::error::WabiError::AlreadyRunning))
                    && tokio::time::Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(error) => panic!("could not open encryption fixture: {error:#}"),
        }
    }
}

fn token(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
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
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn bearer(state: &AppState, uid: u64) -> String {
    format!("Bearer {}", token(state, uid))
}

/// HTTP only. Use this for any phase that is followed by a restart: the
/// Socket.IO layer and `AppState` hold each other, so a server that ever had
/// the socket layer cannot release its WabiDB writer inside one process.
fn http(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone()).with_state(state.clone())
}

fn router(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    authorization: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", authorization);
    let body = if body.is_null() {
        Body::empty()
    } else {
        builder = builder.header("content-type", "application/json");
        Body::from(body.to_string())
    };
    let response = app.clone().oneshot(builder.body(body).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024).await.unwrap();
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
    (status, value)
}

async fn user(state: &AppState, name: &str) -> u64 {
    state
        .wdb
        .create_user(name, None, "registered-test-hash")
        .await
        .unwrap()
}

// ---------------------------------------------------------------------------
// Socket.IO polling client (same protocol fixture as message_delivery_contract)
// ---------------------------------------------------------------------------

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

struct Client {
    app: Router,
    sid: String,
    events: Vec<Value>,
}

impl Client {
    async fn transport(app: &Router, method: Method, path: &str, body: String) -> String {
        let response = tokio::time::timeout(
            Duration::from_secs(5),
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
        String::from_utf8(to_bytes(response.into_body(), 4 * 1024 * 1024).await.unwrap().to_vec())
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
        let open =
            Self::transport(app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new())
                .await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self {
            app: app.clone(),
            sid: handshake["sid"].as_str().unwrap().into(),
            events: vec![],
        };
        Self::transport(app, Method::POST, &client.path(), format!("40{}", json!({"token":token})))
            .await;
        let connected = client.namespace_answer().await;
        assert!(connected.starts_with("40"), "{connected}");
        client.emit("join", json!("encryption contract")).await;
        client.event("init").await;
        client
    }
    async fn emit(&self, event: &str, payload: Value) {
        Self::transport(&self.app, Method::POST, &self.path(), format!("42{}", json!([event, payload])))
            .await;
    }
    async fn event(&mut self, name: &str) -> Value {
        self.event_one_of(&[name]).await.1
    }
    async fn event_one_of(&mut self, names: &[&str]) -> (String, Value) {
        for _ in 0..30 {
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
        panic!("missing {names:?} event; buffered: {:?}", self.events);
    }
    /// Send a chat message and return ("message-accepted" | "message-error", payload).
    async fn send(&mut self, payload: Value) -> (String, Value) {
        self.emit("message", payload).await;
        self.event_one_of(&["message-accepted", "message-error"]).await
    }
    /// Everything this client has seen so far, for leak scans.
    async fn drain(&mut self) -> String {
        let batch = Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
        format!("{batch}{}", serde_json::to_string(&self.events).unwrap())
    }
}

// ---------------------------------------------------------------------------
// Opaque key material and envelopes in the shapes the server validates
// ---------------------------------------------------------------------------

/// 44 base64-alphabet characters: passes the server's public-key shape check.
fn opaque_key() -> String {
    format!("{}AAAAAAAAAAAA", uuid::Uuid::new_v4().simple())
}

fn device_id(uid: u64, n: u32) -> String {
    format!("device-{uid}-{n}")
}

async fn register_device(app: &Router, state: &AppState, uid: u64, device: &str) {
    let (status, body) = request(
        app,
        Method::POST,
        "/e2ee/devices",
        &bearer(state, uid),
        json!({"deviceId":device,"label":"contract","encryptionPublicKey":opaque_key(),"signingPublicKey":opaque_key()}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "device registration refused: {body}");
}

async fn room_status(app: &Router, state: &AppState, uid: u64, ch: &str) -> (StatusCode, Value) {
    request(app, Method::GET, &format!("/e2ee/channels/{ch}"), &bearer(state, uid), Value::Null).await
}

fn wrapped(recipient: u64, recipient_device: &str, sender_device: &str) -> Value {
    json!({
        "recipientUserId": recipient, "recipientDeviceId": recipient_device,
        "ephemeralPublicKey": opaque_key(), "salt": "c2FsdA", "iv": "aXY",
        "ciphertext": format!("wrapped-{}", uuid::Uuid::new_v4().simple()),
        "senderDeviceId": sender_device, "signature": "c2ln",
    })
}

/// Enable (or rekey) the room as `actor` with keys wrapped to `recipients`.
async fn set_room(
    app: &Router,
    state: &AppState,
    actor: (u64, &str),
    ch: &str,
    epoch: u64,
    recipients: &[(u64, String)],
    rekey: bool,
) -> (StatusCode, Value) {
    set_room_without(app, state, actor, ch, epoch, recipients, rekey, &[]).await
}

/// `set_room` by somebody who was told that these AI accounts get no key.
#[allow(clippy::too_many_arguments)]
async fn set_room_without(
    app: &Router,
    state: &AppState,
    actor: (u64, &str),
    ch: &str,
    epoch: u64,
    recipients: &[(u64, String)],
    rekey: bool,
    ai_accounts: &[u64],
) -> (StatusCode, Value) {
    let (_, status) = room_status(app, state, actor.0, ch).await;
    let revision = status["currentMembershipRevision"].as_str().unwrap_or("0").to_string();
    let envelopes: Vec<Value> =
        recipients.iter().map(|(uid, device)| wrapped(*uid, device, actor.1)).collect();
    request(
        app,
        Method::POST,
        &format!("/e2ee/channels/{ch}/{}", if rekey { "rekey" } else { "enable" }),
        &bearer(state, actor.0),
        json!({"senderDeviceId":actor.1,"epoch":epoch,"membershipRevision":revision,"envelopes":envelopes,"withoutAiAccountUserIds":ai_accounts}),
    )
    .await
}

fn b64(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Opaque bytes in the sizes the client's AES-GCM / ECDSA output has.
fn random_bytes(len: usize) -> Vec<u8> {
    (0..len.div_ceil(16)).flat_map(|_| *uuid::Uuid::new_v4().as_bytes()).take(len).collect()
}

fn envelope(ch: &str, epoch: u64, revision: &str, sender_device: &str) -> String {
    format!(
        "{PREFIX}{}",
        json!({
            "v": 1, "room": ch, "epoch": epoch, "membershipRevision": revision,
            "senderDeviceId": sender_device, "iv": b64(&random_bytes(12)),
            "ciphertext": b64(&random_bytes(48)),
            "signature": b64(&random_bytes(64)),
        })
    )
}

async fn current_revision(app: &Router, state: &AppState, uid: u64, ch: &str) -> String {
    let (status, body) = room_status(app, state, uid, ch).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["currentMembershipRevision"].as_str().unwrap().to_string()
}

/// A group of `names` with one registered device each and encryption enabled.
/// Created as an existing (pre-policy) room, so only the room registry entry
/// stands between plaintext and storage: the strictest case for these tests.
struct Room {
    ch: String,
    users: Vec<u64>,
    devices: Vec<String>,
}

impl Room {
    fn device(&self, i: usize) -> (u64, &str) {
        (self.users[i], self.devices[i].as_str())
    }
    fn recipients(&self, members: &[usize]) -> Vec<(u64, String)> {
        members.iter().map(|&i| (self.users[i], self.devices[i].clone())).collect()
    }
    async fn envelope(&self, app: &Router, state: &AppState, sender: usize, epoch: u64) -> String {
        let revision = current_revision(app, state, self.users[sender], &self.ch).await;
        envelope(&self.ch, epoch, &revision, &self.devices[sender])
    }
}

async fn encrypted_group(app: &Router, state: &AppState, id: &str, names: &[&str]) -> Room {
    let mut users = vec![];
    for name in names {
        users.push(user(state, &format!("{id}-{name}")).await);
    }
    let ch = format!("group-{id}");
    state.wdb.create_group(&ch, id, users[0], &users).await.unwrap();
    let mut devices = vec![];
    for &uid in &users {
        let device = device_id(uid, 1);
        register_device(app, state, uid, &device).await;
        devices.push(device);
    }
    let room = Room { ch, users, devices };
    let all: Vec<usize> = (0..room.users.len()).collect();
    let (status, body) =
        set_room(app, state, room.device(0), &room.ch, 1, &room.recipients(&all), false).await;
    assert_eq!(status, StatusCode::OK, "enable: {body}");
    room
}

async fn stored(state: &AppState, ch: &str) -> Vec<String> {
    state
        .wdb
        .list_messages_typed(ch, 1000)
        .await
        .unwrap()
        .into_iter()
        .map(|m| m.content)
        .collect()
}

fn all_ciphertext(contents: &[String]) -> bool {
    contents.iter().all(|c| c.starts_with(PREFIX))
}

// ---------------------------------------------------------------------------
// Message entry paths
// ---------------------------------------------------------------------------

/// A refusal must come from the privacy boundary, not from a malformed probe.
fn policy_refusal(path: &str, status: StatusCode, body: &Value) {
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::BAD_REQUEST,
        "{path} refused for the wrong reason ({status}): {body}"
    );
    assert_policy_reason(path, body);
}

fn assert_policy_reason(path: &str, body: &Value) {
    let text = body.to_string().to_lowercase();
    assert!(
        ["encrypt", "server-readable", "e2ee"].iter().any(|word| text.contains(word)),
        "{path} was refused, but not by the encryption policy: {body}"
    );
}

/// Every server path that can put readable text into a channel, driven with
/// plaintext from a participant. Returns the paths that ACCEPTED plaintext.
async fn plaintext_entry_paths(
    app: &Router,
    state: &AppState,
    sio: &mut Client,
    uid: u64,
    ch: &str,
    marker: &str,
    tag: &str,
) -> Vec<String> {
    let mut accepted = vec![];
    let auth = bearer(state, uid);

    // Socket.IO `message`: plain text.
    let (event, body) = sio
        .send(json!({"channelId":ch,"clientMessageId":format!("{tag}-sio"),"text":format!("{marker} socket")}))
        .await;
    if event == "message-accepted" {
        accepted.push(format!("socket.io message ({body})"));
    } else {
        assert_eq!(body["code"], "e2ee_required", "{body}");
    }

    // Socket.IO `message` shaped as a reply/quote/forward: the client sends
    // quoted or forwarded text in `replyTo`/`entities` beside `text`.
    let (event, body) = sio
        .send(json!({
            "channelId":ch,"clientMessageId":format!("{tag}-reply"),"text":format!("{marker} reply"),
            "replyTo":{"id":"msg_x","text":format!("{marker} quoted")},
            "entities":[{"type":"quote","text":format!("{marker} forwarded")}],
        }))
        .await;
    if event == "message-accepted" {
        accepted.push(format!("socket.io reply/quote ({body})"));
    } else {
        assert_eq!(body["code"], "e2ee_required", "{body}");
    }

    // REST POST /api/messages.
    let (status, body) = request(
        app,
        Method::POST,
        "/messages",
        &auth,
        json!({"channel_id":ch,"content":format!("{marker} rest")}),
    )
    .await;
    if status.is_success() {
        accepted.push(format!("REST /api/messages ({body})"));
    } else {
        policy_refusal("REST /api/messages", status, &body);
    }

    // Shared conversation notes (readable form is a JSON title/text payload).
    let (status, body) = request(
        app,
        Method::POST,
        &format!("/conversation-notes/{ch}"),
        &auth,
        json!({"content": json!({"title":"note","text":format!("{marker} note")}).to_string()}),
    )
    .await;
    if status.is_success() {
        accepted.push(format!("REST conversation note ({body})"));
    } else {
        policy_refusal("REST conversation note", status, &body);
    }

    // Forum thread / post (REST) and thread creation (Socket.IO).
    let (status, body) = request(
        app,
        Method::POST,
        &format!("/forum/{ch}/threads"),
        &auth,
        json!({"title":format!("{marker} thread title"),"body":format!("{marker} thread body")}),
    )
    .await;
    if status.is_success() {
        accepted.push(format!("REST forum thread ({body})"));
        let thread = body["thread_id"].as_str().unwrap_or("").to_string();
        let (status, body) = request(
            app,
            Method::POST,
            &format!("/forum/{ch}/threads/{thread}/posts"),
            &auth,
            json!({"body":format!("{marker} forum post")}),
        )
        .await;
        if status.is_success() {
            accepted.push(format!("REST forum post ({body})"));
        } else {
            policy_refusal("REST forum post", status, &body);
        }
    } else {
        policy_refusal("REST forum thread", status, &body);
    }
    sio.emit("create-thread", json!({"parentChannelId":ch,"name":format!("{marker} socket thread")}))
        .await;
    let (event, body) = sio.event_one_of(&["thread-created", "create-thread-error"]).await;
    if event == "thread-created" {
        accepted.push(format!("socket.io create-thread ({body})"));
    } else {
        assert_policy_reason("socket.io create-thread", &body);
    }
    accepted
}

/// Point 1 for the message-shaped paths: Socket.IO `message` (plain and with
/// reply/quote metadata), REST `/api/messages`, shared conversation notes,
/// forum threads/posts and Socket.IO `create-thread`, the bot post and the
/// Socket.IO edit. Run for an existing room that a participant enabled and
/// for a new DM that went pending -> enabled through the real create path.
/// The other surfaces are covered by
/// `feature_surfaces_refuse_readable_text_in_encrypted_and_pending_conversations`
/// (wiki, albums, gallery, incidents, whiteboards, uploads) and
/// `encrypted_messages_carry_only_server_issued_upload_references` (files).
#[tokio::test]
async fn plaintext_is_refused_on_message_note_forum_bot_and_edit_paths_of_an_encrypted_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let marker = format!("PLAINTEXT-{}", uuid::Uuid::new_v4().simple());

    // (a) existing group, manually enabled.
    let group = encrypted_group(&app, &state, "enc-paths", &["a", "b"]).await;
    // (b) new DM: created pending through the real path, then enabled.
    let a = group.users[0];
    let c = user(&state, "enc-paths-c").await;
    let mut sio_a = Client::connect(&app, &token(&state, a)).await;
    sio_a.emit("create-dm", json!({"targetUserId":format!("user-{c}")})).await;
    let dm = sio_a.event("dm-created").await["channelId"].as_str().unwrap().to_string();
    let c_device = device_id(c, 1);
    register_device(&app, &state, c, &c_device).await;
    let (status, body) = set_room(
        &app,
        &state,
        group.device(0),
        &dm,
        1,
        &[(a, group.devices[0].clone()), (c, c_device.clone())],
        false,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "enable new DM: {body}");

    // A bot that is a participant of the group.
    let bot = user(&state, "enc-paths-bot").await;
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    // Adding it changes the membership revision; the room is rekeyed after the
    // bot probe (a member without a device cannot be included in a rekey).
    state.wdb.add_channel_member(&group.ch, bot, MemberRole::Member).await.unwrap();

    for ch in [group.ch.as_str(), dm.as_str()] {
        let accepted =
            plaintext_entry_paths(&app, &state, &mut sio_a, a, ch, &marker, &format!("p1-{ch}")).await;
        assert!(accepted.is_empty(), "{ch}: plaintext accepted by {accepted:#?}");
    }

    // Bot / webhook-style post: refused whenever the room is encrypted.
    let (status, body) = request(
        &app,
        Method::POST,
        "/bot/send-message",
        &format!("Bot {bot_token}"),
        json!({"channel_id":group.ch,"content":format!("{marker} bot")}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "bot post: {body}");
    assert_policy_reason("bot post", &body);
    state.wdb.remove_channel_member(&group.ch, bot).await.unwrap();
    let all: Vec<usize> = vec![0, 1];
    let (status, body) =
        set_room(&app, &state, group.device(0), &group.ch, 2, &group.recipients(&all), true).await;
    assert_eq!(status, StatusCode::OK, "rekey after bot removal: {body}");

    // Positive control: the same paths accept a valid envelope where they
    // support one, so the refusals above are about plaintext, not breakage.
    let ciphertext = group.envelope(&app, &state, 0, 2).await;
    let (event, body) = sio_a
        .send(json!({"channelId":group.ch,"clientMessageId":"p1-cipher","text":ciphertext}))
        .await;
    assert_eq!(event, "message-accepted", "{body}");
    let cipher_id = body["messageId"].as_str().unwrap().to_string();
    let (status, body) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, a),
        json!({"channel_id":group.ch,"content":group.envelope(&app, &state, 0, 2).await}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "REST envelope: {body}");

    // Wrong room / stale epoch envelopes are refused like plaintext.
    let other_room = envelope(&dm, 2, &current_revision(&app, &state, a, &group.ch).await, &group.devices[0]);
    let stale = group.envelope(&app, &state, 0, 1).await;
    for text in [other_room, stale] {
        let (event, body) = sio_a
            .send(json!({"channelId":group.ch,"clientMessageId":"p1-wrong","text":text}))
            .await;
        assert_eq!(event, "message-error", "{body}");
    }

    // Edit of an existing ciphertext message with plaintext (Socket.IO is the
    // only edit path the server has).
    sio_a
        .emit("edit-message", json!({"channelId":group.ch,"messageId":cipher_id,"newText":format!("{marker} edit")}))
        .await;
    let edit_error = sio_a.event("edit-error").await;
    assert!(edit_error["error"].as_str().unwrap().contains("encrypted"), "{edit_error}");

    // A ciphertext message with plaintext reply/quote/GIF metadata: the
    // envelope is accepted, and that metadata is neither stored nor relayed.
    // (File references beside an envelope have their own test.)
    let quoted = group.envelope(&app, &state, 0, 2).await;
    let (event, body) = sio_a
        .send(json!({
            "channelId":group.ch,"clientMessageId":"p1-quoted","text":quoted,
            "replyTo":{"id":cipher_id,"text":format!("{marker} quoted beside ciphertext")},
            "entities":[{"type":"quote","text":format!("{marker} entity")}],
            "gifUrl": format!("https://example.invalid/{marker}"), "emojiName": format!("{marker} emoji"),
        }))
        .await;
    assert_eq!(event, "message-accepted", "{body}");

    for ch in [group.ch.as_str(), dm.as_str()] {
        let contents = stored(&state, ch).await;
        assert!(all_ciphertext(&contents), "{ch} stored plaintext: {contents:?}");
        assert!(!contents.iter().any(|c| c.contains(&marker)));
        assert!(state.wdb.list_forum_threads(ch).await.unwrap().is_empty(), "{ch} forum threads stored");
        let session = state.session_messages.read().await;
        let cached = serde_json::to_string(&session.get(ch)).unwrap();
        assert!(!cached.contains(&marker), "{ch} session cache kept plaintext: {cached}");
    }
    let seen = sio_a.drain().await;
    assert!(!seen.contains(&format!("{marker} quoted beside")), "relayed reply plaintext: {seen}");
    assert!(!seen.contains(&format!("example.invalid/{marker}")), "relayed GIF URL: {seen}");
    assert!(!seen.contains(&format!("{marker} emoji")), "relayed emoji name: {seen}");
    let notes = std::fs::read_to_string(dir.path().join("conversation_notes.json")).unwrap_or_default();
    assert!(!notes.contains(&marker));
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

fn ws_text(value: Value) -> tokio_tungstenite::tungstenite::Message {
    tokio_tungstenite::tungstenite::Message::Text(value.to_string().into())
}

async fn ws_next(ws: &mut Ws) -> Value {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match ws.next().await.expect("socket ended").unwrap() {
                tokio_tungstenite::tungstenite::Message::Text(text) => {
                    return serde_json::from_str(&text).unwrap()
                }
                tokio_tungstenite::tungstenite::Message::Ping(data) => ws
                    .send(tokio_tungstenite::tungstenite::Message::Pong(data))
                    .await
                    .unwrap(),
                other => return json!({"other": other.to_string()}),
            }
        }
    })
    .await
    .expect("raw socket reply timed out")
}

/// Forum text has no encrypted form. A room's forum keeps working while it is
/// server-readable; once experimental encryption is enabled, neither a new
/// thread nor a rewrite of an existing post is accepted.
#[tokio::test]
async fn forum_text_follows_the_plaintext_boundary_before_and_after_encryption() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let a = user(&state, "forum-a").await;
    let b = user(&state, "forum-b").await;
    let ch = "group-forum-boundary";
    state.wdb.create_group(ch, "forum", a, &[a, b]).await.unwrap();
    let auth = bearer(&state, a);
    let (status, thread) = request(
        &app,
        Method::POST,
        &format!("/forum/{ch}/threads"),
        &auth,
        json!({"title":"readable","body":"written while server-readable"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "readable room forum: {thread}");
    let thread_id = thread["thread_id"].as_str().unwrap().to_string();
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/forum/{ch}/threads/{thread_id}/posts"),
        &auth,
        json!({"body":"readable reply"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    for (uid, device) in [(a, device_id(a, 1)), (b, device_id(b, 1))] {
        register_device(&app, &state, uid, &device).await;
    }
    let (status, body) = set_room(
        &app,
        &state,
        (a, &device_id(a, 1)),
        ch,
        1,
        &[(a, device_id(a, 1)), (b, device_id(b, 1))],
        false,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = request(
        &app,
        Method::PUT,
        &format!("/forum/{ch}/threads/{thread_id}/posts/{thread_id}"),
        &auth,
        json!({"title":"readable","body":"PLAINTEXT rewrite after encryption"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "rewrite after encryption: {body}");
    let posts = state.wdb.list_forum_posts(ch, &thread_id).await.unwrap();
    assert!(!serde_json::to_string(&posts).unwrap().contains("PLAINTEXT rewrite"));
}

/// The raw `/ws` socket is call-state only: it has no message ingress at all,
/// so a message-shaped frame is refused and nothing is written.
#[tokio::test]
async fn raw_websocket_has_no_message_entry_path() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let room = encrypted_group(&app, &state, "raw-ws", &["a", "b"]).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    let serve_state = state.clone();
    let server_task = tokio::spawn(async move {
        axum::serve(
            listener,
            build_app_router(serve_state)
                .into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    ws.send(ws_text(json!({"type":"authenticate","token":token(&state, room.users[0])}))).await.unwrap();
    assert_eq!(ws_next(&mut ws).await["type"], "authenticated");
    for frame in [
        json!({"type":"message","channelId":room.ch,"text":"raw-ws plaintext"}),
        json!({"type":"send_message","channel_id":room.ch,"content":"raw-ws plaintext"}),
        json!({"type":"subscribe_call","session_id":"x","since":0,"content":"raw-ws plaintext"}),
    ] {
        ws.send(ws_text(frame)).await.unwrap();
        assert_eq!(ws_next(&mut ws).await["type"], "error");
    }
    assert!(stored(&state, &room.ch).await.is_empty());
    server_task.abort();
}

// ---------------------------------------------------------------------------
// Point 1 + 2: new rooms in pending-encryption mode
// ---------------------------------------------------------------------------

#[tokio::test]
async fn pending_room_refuses_plaintext_until_each_sender_consents_or_encryption_is_enabled() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let marker = format!("PENDING-{}", uuid::Uuid::new_v4().simple());
    let a = user(&state, "pending-a").await;
    let b = user(&state, "pending-b").await;
    let c = user(&state, "pending-c").await;
    let mut sio_a = Client::connect(&app, &token(&state, a)).await;
    let mut sio_b = Client::connect(&app, &token(&state, b)).await;

    // New group through the real create path (marks pending before the
    // channel becomes visible).
    sio_a
        .emit(
            "create-group",
            json!({"requestId":uuid::Uuid::new_v4().to_string(),"groupName":"pending","userIds":[format!("user-{b}"),format!("user-{c}")]}),
        )
        .await;
    let created = sio_a.event("group-created").await;
    let group = created["channelId"].as_str().unwrap().to_string();
    let (_, status) = room_status(&app, &state, a, &group).await;
    assert_eq!(status["pendingDefault"], true, "{status}");

    for (sio, uid) in [(&mut sio_a, a), (&mut sio_b, b)] {
        let accepted = plaintext_entry_paths(&app, &state, sio, uid, &group, &marker, "pending").await;
        assert!(accepted.is_empty(), "pending room accepted plaintext: {accepted:#?}");
    }
    // An envelope is not accepted either: the room has no key yet.
    let (event, _) = sio_a
        .send(json!({"channelId":group,"clientMessageId":"pending-env","text":envelope(&group, 1, "1", "device-x-1")}))
        .await;
    assert_eq!(event, "message-error");
    assert!(stored(&state, &group).await.is_empty());

    // a explicitly chooses server-readable: only a's plaintext is admitted.
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("/e2ee/channels/{group}/allow-server-readable"),
        &bearer(&state, a),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (event, body) = sio_a
        .send(json!({"channelId":group,"clientMessageId":"a-consented","text":"a chose server-readable"}))
        .await;
    assert_eq!(event, "message-accepted", "{body}");
    let (status, _) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, a),
        json!({"channel_id":group,"content":"a chose server-readable over REST"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // b has not consented: every path still refuses b.
    let accepted = plaintext_entry_paths(&app, &state, &mut sio_b, b, &group, &marker, "b-no-consent").await;
    assert!(accepted.is_empty(), "a's consent admitted b's plaintext via {accepted:#?}");
    let (_, b_status) = room_status(&app, &state, b, &group).await;
    assert_eq!(b_status["serverReadableAllowedByMe"], false);
    assert_eq!(b_status["serverReadableSelected"], true);
    let contents = stored(&state, &group).await;
    assert_eq!(contents.len(), 2, "{contents:?}");
    assert!(!contents.iter().any(|m| m.contains(&marker)));

    // Second pending group: enabling encryption ends the pending state, and
    // consent can no longer be given.
    sio_a
        .emit(
            "create-group",
            json!({"requestId":uuid::Uuid::new_v4().to_string(),"groupName":"pending-2","userIds":[format!("user-{b}")]}),
        )
        .await;
    let second = sio_a.event("group-created").await["channelId"].as_str().unwrap().to_string();
    for (uid, device) in [(a, device_id(a, 1)), (b, device_id(b, 1))] {
        register_device(&app, &state, uid, &device).await;
    }
    let (status, body) = set_room(
        &app,
        &state,
        (a, &device_id(a, 1)),
        &second,
        1,
        &[(a, device_id(a, 1)), (b, device_id(b, 1))],
        false,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/e2ee/channels/{second}/allow-server-readable"),
        &bearer(&state, b),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let accepted = plaintext_entry_paths(&app, &state, &mut sio_b, b, &second, &marker, "enabled").await;
    assert!(accepted.is_empty(), "{accepted:#?}");
}

// ---------------------------------------------------------------------------
// Point 7: no silent downgrade
// ---------------------------------------------------------------------------

#[tokio::test]
async fn encrypted_room_cannot_be_downgraded_by_api_role_membership_or_restart() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = server_config(dir.path());
    let state = open_server(config.clone()).await;
    let app = http(&state);
    let room = encrypted_group(&app, &state, "downgrade", &["owner", "admin", "member"]).await;
    let (owner, admin, member) = (room.users[0], room.users[1], room.users[2]);
    state.wdb.claim_owner(owner).await.unwrap();
    let all = [0usize, 1, 2];
    let (status, body) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, member),
        json!({"channel_id":room.ch,"content":room.envelope(&app, &state, 2, 1).await}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let member_message = body["id"].as_str().unwrap().to_string();
    drop(app);
    drop(state);

    // Restart (with one more admin by configuration): the registry is durable.
    config.admin_user_ids = vec![admin as i64];
    let state = open_server(config.clone()).await;
    *state.owner_user_id.write().await = Some(owner as i64);
    let app = http(&state);
    let (_, status) = room_status(&app, &state, owner, &room.ch).await;
    assert_eq!(status["enabled"], true, "{status}");
    let (status, _) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, owner),
        json!({"channel_id":room.ch,"content":"plaintext after restart"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // A damaged registry fails closed for every room, and is not rewritten.
    let registry = dir.path().join("e2ee_state.json");
    let original = std::fs::read(&registry).unwrap();
    std::fs::write(&registry, b"{damaged").unwrap();
    let (status, _) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, owner),
        json!({"channel_id":room.ch,"content":"plaintext with damaged registry"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/e2ee/channels/{}/allow-server-readable", room.ch),
        &bearer(&state, owner),
        Value::Null,
    )
    .await;
    assert!(!status.is_success());
    assert_eq!(std::fs::read(&registry).unwrap(), b"{damaged");
    std::fs::write(&registry, &original).unwrap();
    drop(app);

    // Staff roles (owner by claim, admin by configuration) do not unlock plaintext.
    let app = router(&state);
    assert!(state.is_admin(admin as i64).await, "fixture: admin role");
    assert!(state.is_owner(owner as i64).await, "fixture: owner role");
    let mut sio_owner = Client::connect(&app, &token(&state, owner)).await;
    let mut sio_admin = Client::connect(&app, &token(&state, admin)).await;
    for (sio, uid, name) in [(&mut sio_owner, owner, "owner"), (&mut sio_admin, admin, "admin")] {
        let (event, body) = sio
            .send(json!({"channelId":room.ch,"clientMessageId":format!("{name}-pt"),"text":format!("{name} plaintext")}))
            .await;
        assert_eq!(event, "message-error", "{name}: {body}");
        // Choosing server-readable on an encrypted room is a conflict for anyone.
        let (status, _) = request(
            &app,
            Method::POST,
            &format!("/e2ee/channels/{}/allow-server-readable", room.ch),
            &bearer(&state, uid),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{name} downgrade");
        // Staff cannot overwrite a member's ciphertext with plaintext.
        sio.emit("edit-message", json!({"channelId":room.ch,"messageId":member_message,"newText":format!("{name} rewrote it")}))
            .await;
        sio.event("edit-error").await;
    }
    // Re-enable (which could reset the room) is refused; a rekey that drops a
    // member device is refused.
    let (status, _) =
        set_room(&app, &state, room.device(0), &room.ch, 1, &room.recipients(&all), false).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) =
        set_room(&app, &state, room.device(0), &room.ch, 2, &room.recipients(&[0, 1]), true).await;
    assert_ne!(status, StatusCode::OK, "rekey that drops a member device");
    let (_, status) = room_status(&app, &state, member, &room.ch).await;
    assert_eq!(status["enabled"], true);
    assert_eq!(status["downgradeAllowed"], false);

    // The author cannot replace their own ciphertext with plaintext either.
    let mut sio_member = Client::connect(&app, &token(&state, member)).await;
    sio_member
        .emit("edit-message", json!({"channelId":room.ch,"messageId":member_message,"newText":"author plaintext edit"}))
        .await;
    sio_member.event("edit-error").await;

    // Device revocation pauses all sends until rekey; it never opens plaintext.
    let (status, _) = request(
        &app,
        Method::DELETE,
        &format!("/e2ee/devices/{}", room.devices[2]),
        &bearer(&state, member),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (event, _) = sio_member
        .send(json!({"channelId":room.ch,"clientMessageId":"after-revoke","text":"plaintext after revoke"}))
        .await;
    assert_eq!(event, "message-error");
    let new_device = device_id(member, 2);
    register_device(&app, &state, member, &new_device).await;
    let mut recipients = room.recipients(&[0, 1]);
    recipients.push((member, new_device.clone()));
    let (status, body) = set_room(&app, &state, room.device(0), &room.ch, 2, &recipients, true).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, status) = room_status(&app, &state, member, &room.ch).await;
    assert_eq!(status["enabled"], true);

    // Membership change: adding someone moves the revision; still no plaintext.
    let late = user(&state, "downgrade-late").await;
    state.wdb.add_channel_member(&room.ch, late, MemberRole::Member).await.unwrap();
    let mut sio_late = Client::connect(&app, &token(&state, late)).await;
    for (sio, name) in [(&mut sio_late, "late"), (&mut sio_member, "member")] {
        let (event, body) = sio
            .send(json!({"channelId":room.ch,"clientMessageId":format!("{name}-after-add"),"text":"plaintext after add"}))
            .await;
        assert_eq!(event, "message-error", "{name}: {body}");
    }
    let contents = stored(&state, &room.ch).await;
    assert_eq!(contents.len(), 1);
    assert!(all_ciphertext(&contents), "{contents:?}");
}

/// FINDING (reported, not fixed): the stance treats a missing
/// `e2ee_state.json` as a fresh install. If the WabiDB data says a room holds
/// ciphertext but the registry file is gone (restored without sidecars,
/// deleted by an operator), the room silently reverts to the earlier
/// server-readable policy and plaintext is accepted. Run with `--ignored` to
/// see it fail; it becomes an ordinary test when the boundary is fixed.
#[tokio::test]
#[ignore = "FINDING: missing e2ee_state.json silently re-admits plaintext in a room whose stored messages are ciphertext"]
async fn missing_registry_does_not_reopen_plaintext_in_a_room_with_ciphertext_history() {
    let dir = tempfile::tempdir().unwrap();
    let config = server_config(dir.path());
    let state = open_server(config.clone()).await;
    let app = http(&state);
    let room = encrypted_group(&app, &state, "missing-registry", &["a", "b"]).await;
    let (status, _) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, room.users[0]),
        json!({"channel_id":room.ch,"content":room.envelope(&app, &state, 0, 1).await}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    drop(app);
    drop(state);
    std::fs::remove_file(dir.path().join("e2ee_state.json")).unwrap();
    let state = open_server(config).await;
    let app = http(&state);
    let (status, body) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, room.users[0]),
        json!({"channel_id":room.ch,"content":"plaintext after registry loss"}),
    )
    .await;
    assert_ne!(status, StatusCode::OK, "plaintext accepted after registry loss: {body}");
}

/// KNOWN GAP RECORD, not a desired behaviour. This test deliberately asserts
/// the vulnerable behaviour that exists today (a missing registry re-admits
/// plaintext), so the gap stays visible in every run. It is to be inverted by
/// the follow-up that adds a durable per-room encryption marker in WabiDB, at
/// which point the ignored test above becomes the real contract.
#[tokio::test]
async fn known_gap_missing_registry_currently_readmits_plaintext() {
    let dir = tempfile::tempdir().unwrap();
    let config = server_config(dir.path());
    let state = open_server(config.clone()).await;
    let app = http(&state);
    let room = encrypted_group(&app, &state, "missing-observed", &["a", "b"]).await;
    let (status, _) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, room.users[0]),
        json!({"channel_id":room.ch,"content":room.envelope(&app, &state, 0, 1).await}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    drop(app);
    drop(state);
    std::fs::remove_file(dir.path().join("e2ee_state.json")).unwrap();
    let state = open_server(config).await;
    let app = http(&state);
    let (_, status) = room_status(&app, &state, room.users[0], &room.ch).await;
    // The room status no longer reports encryption: clients can see it.
    assert_eq!(status["enabled"], false, "{status}");
    let (status, _) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, room.users[0]),
        json!({"channel_id":room.ch,"content":"plaintext after registry loss"}),
    )
    .await;
    // KNOWN GAP: accepted as server-readable. Invert with the follow-up fix.
    assert_eq!(status, StatusCode::OK);
}

// ---------------------------------------------------------------------------
// Point 6: plaintext does not leak into derived data
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Captured(Arc<Mutex<Vec<u8>>>);
impl std::io::Write for Captured {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// One process-wide debug-level subscriber for this test binary.
fn captured_logs() -> Arc<Mutex<Vec<u8>>> {
    static LOGS: OnceLock<Arc<Mutex<Vec<u8>>>> = OnceLock::new();
    LOGS.get_or_init(|| {
        let buffer = Arc::new(Mutex::new(Vec::new()));
        let writer = Captured(buffer.clone());
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::DEBUG)
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .try_init()
            .expect("tracing subscriber for leak capture");
        buffer
    })
    .clone()
}

/// Every file under `root` (recursively) whose bytes contain `needle`.
fn files_containing(root: &Path, needle: &str) -> Vec<PathBuf> {
    let mut hits = vec![];
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if let Ok(bytes) = std::fs::read(&path) {
                if bytes.windows(needle.len()).any(|w| w == needle.as_bytes()) {
                    hits.push(path);
                }
            }
        }
    }
    hits
}

fn files_named(root: &Path) -> Vec<String> {
    let mut names = vec![];
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else {
                names.push(path.strip_prefix(root).unwrap().to_string_lossy().into_owned());
            }
        }
    }
    names
}

#[tokio::test]
async fn refused_plaintext_and_client_plaintext_leave_no_trace_in_server_data_or_logs() {
    let logs = captured_logs();
    let dir = tempfile::tempdir().unwrap();
    let config = server_config(dir.path());
    // CLIENT_MARKER is the plaintext a client would encrypt. It is never sent.
    let client_marker = format!("CLIENTSIDE-{}", uuid::Uuid::new_v4().simple());
    let refused_marker = format!("REFUSED-{}", uuid::Uuid::new_v4().simple());
    // Positive control: readable text in a server-readable room must be
    // findable by the same scans, or the scans prove nothing.
    let control_marker = format!("CONTROL-{}", uuid::Uuid::new_v4().simple());

    // A moderation hook that flags both markers, with private-content
    // automation on: if refused plaintext reached it, a report would appear.
    // Server Center state is loaded at startup, so write it first.
    std::fs::write(
        dir.path().join("server_center.json"),
        serde_json::to_vec(&json!({
            "safety": {"enabled": true, "defaultFlagChannelId": null, "rules": [
                {"id":"r1","enabled":true,"name":"refused","pattern":refused_marker,"match":"contains",
                 "caseSensitive":false,"action":"flag","timeoutMinutes":null,"reason":null},
                {"id":"r2","enabled":true,"name":"control","pattern":control_marker,"match":"contains",
                 "caseSensitive":false,"action":"flag","timeoutMinutes":null,"reason":null}]},
            "privacy": {"defaultRetention":"forever","privateContentAutomation":true,"analyticsMode":"off",
                        "externalProcessing":"none","reportEvidencePreservation":"explicit_report"},
        }))
        .unwrap(),
    )
    .unwrap();
    let state = open_server(config).await;
    let app = router(&state);
    let room = encrypted_group(&app, &state, "leak", &["a", "b"]).await;
    let (a, b) = (room.users[0], room.users[1]);
    let readable = "group-leak-readable".to_string();
    state.wdb.create_group(&readable, "readable", a, &[a, b]).await.unwrap();

    let mut sio_b = Client::connect(&app, &token(&state, b)).await;
    let mut sio_a = Client::connect(&app, &token(&state, a)).await;
    sio_b.emit("join-channel", json!(room.ch)).await;
    sio_b.event("channel-messages").await;

    // Accepted ciphertext (the client plaintext stays on the client).
    let (event, body) = sio_a
        .send(json!({"channelId":room.ch,"clientMessageId":"leak-ct","text":room.envelope(&app, &state, 0, 1).await}))
        .await;
    assert_eq!(event, "message-accepted", "{body}");
    let cipher_id = body["messageId"].as_str().unwrap().to_string();
    // Refused plaintext on every entry path, plus an edit and a link that a
    // server-side unfurler would fetch.
    let refused = format!("{refused_marker} https://{refused_marker}.example.invalid/");
    let accepted = plaintext_entry_paths(&app, &state, &mut sio_a, a, &room.ch, &refused, "leak").await;
    assert!(accepted.is_empty(), "{accepted:#?}");
    sio_a
        .emit("edit-message", json!({"channelId":room.ch,"messageId":cipher_id,"newText":refused}))
        .await;
    sio_a.event("edit-error").await;
    // Control: readable room, consented plaintext.
    let (status, body) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, a),
        json!({"channel_id":readable,"content":format!("{control_marker} readable")}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Push payloads are built without message text (structural: the builder
    // has no content parameter).
    let push = wabi_server::api::push::payload_for(
        wabi_server::api::push::PushKind::DirectMessage,
        "user-a",
        &room.ch,
    );
    let push = push.to_string();
    assert!(!push.contains(&refused_marker) && !push.contains(&client_marker));

    // What the recipient was sent over the socket.
    let delivered = sio_b.drain().await;
    for marker in [&client_marker, &refused_marker] {
        assert!(!delivered.contains(marker.as_str()), "delivered to recipient: {marker}");
    }
    // In-memory read paths and the moderation queue.
    let everything = serde_json::to_string(&state.wdb.list_all_messages_typed().await.unwrap()).unwrap();
    assert!(everything.contains(&control_marker), "control missing from the read model");
    let session = serde_json::to_string(&*state.session_messages.read().await).unwrap();
    let server_center = std::fs::read_to_string(dir.path().join("server_center.json")).unwrap();
    let reports: Value = serde_json::from_str(&server_center).unwrap();
    let report_count = reports["reports"].as_array().map(Vec::len).unwrap_or(0);
    assert_eq!(report_count, 1, "only the control message reaches the moderation hook: {server_center}");
    for marker in [&client_marker, &refused_marker] {
        assert!(!everything.contains(marker.as_str()), "read model: {marker}");
        assert!(!session.contains(marker.as_str()), "session cache: {marker}");
    }

    // Everything on disk: the database and its log, the other files, uploads.
    // The safety rule patterns live in server_center.json by design, so that
    // file is excluded (it is checked separately above for reports).
    let hits = |marker: &str| -> Vec<PathBuf> {
        files_containing(dir.path(), marker).into_iter().filter(|p| !p.ends_with("server_center.json")).collect()
    };
    let control_hits = hits(&control_marker);
    assert!(
        !control_hits.is_empty(),
        "positive control: readable text was not found in the data dir, so the scan is blind; \
         found {control_hits:?} among {:?}",
        files_named(dir.path())
    );
    for marker in [&client_marker, &refused_marker] {
        let found = hits(marker);
        assert!(found.is_empty(), "{marker} written to {found:?}");
    }
    eprintln!("leak scan: control marker found in {control_hits:?}");

    // Debug-level tracing for the whole run.
    let logs = String::from_utf8_lossy(&logs.lock().unwrap()).into_owned();
    assert!(logs.contains("[e2ee] rejected message"), "log capture is not working");
    for marker in [&client_marker, &refused_marker] {
        assert!(!logs.contains(marker.as_str()), "{marker} in tracing output");
    }
}

// ---------------------------------------------------------------------------
// Point 2 as far as the server can show it: no server-unwrappable room key
// ---------------------------------------------------------------------------

#[tokio::test]
async fn server_stores_only_public_device_keys_and_keys_wrapped_to_registered_devices() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let room = encrypted_group(&app, &state, "escrow", &["a", "b"]).await;
    let (a, b) = (room.users[0], room.users[1]);
    let outsider = user(&state, "escrow-outsider").await;
    let outsider_device = device_id(outsider, 1);
    register_device(&app, &state, outsider, &outsider_device).await;

    // A room key or device private key a client might mistakenly send is not
    // a field the server accepts or keeps.
    let raw_room_key = format!("RAWROOMKEY-{}", uuid::Uuid::new_v4().simple());
    let private_key = format!("PRIVATEKEY-{}", uuid::Uuid::new_v4().simple());
    let (status, _) = request(
        &app,
        Method::POST,
        "/e2ee/devices",
        &bearer(&state, a),
        json!({"deviceId":device_id(a, 9),"encryptionPublicKey":opaque_key(),"signingPublicKey":opaque_key(),
               "privateKey":private_key,"encryptionPrivateKey":private_key}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // a now has two devices; rekey to both, plus a stray plaintext room key.
    let revision = current_revision(&app, &state, a, &room.ch).await;
    let mut envelopes = vec![
        wrapped(a, &room.devices[0], &room.devices[0]),
        wrapped(a, &device_id(a, 9), &room.devices[0]),
        wrapped(b, &room.devices[1], &room.devices[0]),
    ];
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("/e2ee/channels/{}/rekey", room.ch),
        &bearer(&state, a),
        json!({"senderDeviceId":room.devices[0],"epoch":2,"membershipRevision":revision,
               "envelopes":envelopes,"roomKey":raw_room_key,"rawKey":raw_room_key}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Escrow attempts: an extra recipient that is not a registered device, or
    // a registered device outside the conversation, is refused.
    for (uid, device) in [(a, "server-escrow-device".to_string()), (outsider, outsider_device.clone())] {
        envelopes.push(wrapped(uid, &device, &room.devices[0]));
        let (status, body) = request(
            &app,
            Method::POST,
            &format!("/e2ee/channels/{}/rekey", room.ch),
            &bearer(&state, a),
            json!({"senderDeviceId":room.devices[0],"epoch":3,"membershipRevision":revision,"envelopes":envelopes}),
        )
        .await;
        assert_ne!(status, StatusCode::OK, "escrow recipient accepted: {body}");
        envelopes.pop();
    }
    // An envelope set that omits a member device is refused too (so a server
    // cannot be handed a set it would later "complete" itself).
    let (status, _) = request(
        &app,
        Method::POST,
        &format!("/e2ee/channels/{}/rekey", room.ch),
        &bearer(&state, a),
        json!({"senderDeviceId":room.devices[0],"epoch":3,"membershipRevision":revision,"envelopes":envelopes[..2]}),
    )
    .await;
    assert_ne!(status, StatusCode::OK);

    // The stored registry: only the documented fields, every wrapped key is
    // addressed to an active registered device of a current member.
    let registry: Value =
        serde_json::from_slice(&std::fs::read(dir.path().join("e2ee_state.json")).unwrap()).unwrap();
    let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
    for key in keys(&registry) {
        assert!(["devices", "rooms", "newRoomPolicies", "albumAgreements"].contains(&key.as_str()), "registry field {key}");
    }
    let device_fields = [
        "userId", "deviceId", "label", "encryptionPublicKey", "signingPublicKey", "createdAt",
        "lastSeenAt", "revokedAt",
    ];
    let mut registered = std::collections::BTreeSet::new();
    for device in registry["devices"].as_array().unwrap() {
        for key in keys(device) {
            assert!(device_fields.contains(&key.as_str()), "device field {key}");
        }
        if device["revokedAt"].is_null() {
            registered.insert((device["userId"].as_u64().unwrap(), device["deviceId"].as_str().unwrap().to_string()));
        }
    }
    let envelope_fields = [
        "recipientUserId", "recipientDeviceId", "ephemeralPublicKey", "salt", "iv", "ciphertext",
        "senderDeviceId", "signature",
    ];
    let room_fields = [
        "channelId", "enabled", "epoch", "membershipRevision", "enabledByUserId", "enabledAt",
        "rekeyedAt", "envelopes",
    ];
    let members: std::collections::BTreeSet<u64> = [a, b].into();
    let stored_room = &registry["rooms"][&room.ch];
    for key in keys(stored_room) {
        assert!(room_fields.contains(&key.as_str()), "room field {key}");
    }
    for envelope in stored_room["envelopes"].as_array().unwrap() {
        for key in keys(envelope) {
            assert!(envelope_fields.contains(&key.as_str()), "wrapped-key field {key}");
        }
        let recipient = (
            envelope["recipientUserId"].as_u64().unwrap(),
            envelope["recipientDeviceId"].as_str().unwrap().to_string(),
        );
        assert!(registered.contains(&recipient), "wrapped to unregistered device {recipient:?}");
        assert!(members.contains(&recipient.0), "wrapped to non-member {recipient:?}");
    }
    assert_eq!(stored_room["envelopes"].as_array().unwrap().len(), 3);
    // Nothing anywhere under the data directory holds the stray secrets.
    for secret in [&raw_room_key, &private_key] {
        assert!(files_containing(dir.path(), secret).is_empty(), "a room key or private key was stored under the data directory");
    }
    // A member only ever receives the wrapped keys addressed to them.
    let (_, status) = room_status(&app, &state, b, &room.ch).await;
    for envelope in status["keyEnvelopes"].as_array().unwrap() {
        assert_eq!(envelope["recipientUserId"].as_u64(), Some(b));
    }
}

// ---------------------------------------------------------------------------
// Membership: removal and account deletion require a rekey
// ---------------------------------------------------------------------------

#[tokio::test]
async fn removed_or_deleted_members_force_rekey_and_lose_access_to_new_wrapped_keys() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let room = encrypted_group(&app, &state, "membership", &["a", "b", "removed", "deleted"]).await;
    let (a, removed, deleted) = (room.users[0], room.users[2], room.users[3]);
    let send = |content: String| {
        let app = app.clone();
        let auth = bearer(&state, a);
        let ch = room.ch.clone();
        async move {
            request(&app, Method::POST, "/messages", &auth, json!({"channel_id":ch,"content":content})).await
        }
    };

    // Removal.
    let before = room.envelope(&app, &state, 0, 1).await;
    state.wdb.remove_channel_member(&room.ch, removed).await.unwrap();
    let (status, body) = send(before.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "old-revision envelope after removal: {body}");
    assert!(body.to_string().contains("Rekey"), "{body}");
    let (status, _) = send("plaintext after removal".into()).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = room_status(&app, &state, removed, &room.ch).await;
    assert!(!status.is_success(), "removed member still reads room key state");
    // Rekey cannot keep wrapping to the removed member's device.
    let (status, _) =
        set_room(&app, &state, room.device(0), &room.ch, 2, &room.recipients(&[0, 1, 2, 3]), true).await;
    assert_ne!(status, StatusCode::OK);
    let (status, body) =
        set_room(&app, &state, room.device(0), &room.ch, 2, &room.recipients(&[0, 1, 3]), true).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = send(room.envelope(&app, &state, 0, 2).await).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _) = room_status(&app, &state, removed, &room.ch).await;
    assert!(!status.is_success(), "removed member fetched new wrapped keys");
    let registry = std::fs::read_to_string(dir.path().join("e2ee_state.json")).unwrap();
    let registry: Value = serde_json::from_str(&registry).unwrap();
    assert!(registry["rooms"][&room.ch]["envelopes"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["recipientUserId"].as_u64() != Some(removed)));
    // The removed member's own sends are refused (no participation).
    let (status, _) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, removed),
        json!({"channel_id":room.ch,"content":envelope(&room.ch, 2, &current_revision(&app, &state, a, &room.ch).await, &room.devices[2])}),
    )
    .await;
    assert_ne!(status, StatusCode::OK);

    // Account deletion (user_deleted cascade, PRs 349/350) is a membership change too.
    let before = room.envelope(&app, &state, 0, 2).await;
    state.wdb.delete_user(deleted).await.unwrap();
    let (status, body) = send(before).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "old-revision envelope after deletion: {body}");
    let (status, _) = room_status(&app, &state, deleted, &room.ch).await;
    assert_ne!(status, StatusCode::OK, "deleted account still reads room key state");
    let (status, _) =
        set_room(&app, &state, room.device(0), &room.ch, 3, &room.recipients(&[0, 1, 3]), true).await;
    assert_ne!(status, StatusCode::OK, "rekey wrapped to a deleted account");
    let (status, body) =
        set_room(&app, &state, room.device(0), &room.ch, 3, &room.recipients(&[0, 1]), true).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = send(room.envelope(&app, &state, 0, 3).await).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(all_ciphertext(&stored(&state, &room.ch).await));
}

// ---------------------------------------------------------------------------
// Round 2: feature surfaces that store readable text against a conversation
// ---------------------------------------------------------------------------

fn multipart(field: &str, file_name: &str, mime: &str, bytes: &[u8]) -> (String, Vec<u8>) {
    let boundary = format!("wabi-contract-{}", uuid::Uuid::new_v4().simple());
    let mut body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"{file_name}\"\r\nContent-Type: {mime}\r\n\r\n"
    )
    .into_bytes();
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

async fn raw_request(
    app: &Router,
    method: Method,
    path: &str,
    authorization: &str,
    headers: &[(&str, String)],
    body: Vec<u8>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(path).header("authorization", authorization);
    for (name, value) in headers {
        builder = builder.header(*name, value);
    }
    let response = app.clone().oneshot(builder.body(Body::from(body)).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024).await.unwrap();
    let value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
    (status, value)
}

/// Resumable upload bound to `ch`: init, one chunk, complete. Returns the
/// first non-success step, or the final response.
async fn resumable_upload(
    app: &Router,
    auth: &str,
    ch: &str,
    file_name: &str,
    mime: &str,
    bytes: &[u8],
) -> (StatusCode, Value) {
    let (status, init) = request(
        app,
        Method::POST,
        "/upload/resumable/init",
        auth,
        json!({"fileName":file_name,"fileSize":bytes.len(),"mimeType":mime,"channelId":ch}),
    )
    .await;
    if !status.is_success() {
        return (status, init);
    }
    let upload_id = init["uploadId"].as_str().unwrap().to_string();
    let upload_token = init["uploadToken"].as_str().unwrap().to_string();
    let (status, chunk) = raw_request(
        app,
        Method::PUT,
        &format!("/upload/resumable/chunk?uploadId={upload_id}&offset=0"),
        auth,
        &[("x-upload-token", upload_token.clone()), ("content-type", "application/octet-stream".into())],
        bytes.to_vec(),
    )
    .await;
    if !status.is_success() {
        return (status, chunk);
    }
    request(
        app,
        Method::POST,
        "/upload/resumable/complete",
        auth,
        json!({"uploadId":upload_id,"uploadToken":upload_token}),
    )
    .await
}

/// Objects created while a room is still server-readable, so that the update
/// paths can be probed after encryption is enabled.
struct Seeds {
    page: String,
    album: String,
    work: String,
    incident: String,
}

async fn seed_readable_features(app: &Router, auth: &str, ch: &str) -> Seeds {
    let ok = |what: &str, status: StatusCode, body: &Value| {
        assert!(status.is_success(), "seed {what} in a server-readable room: {status} {body}");
    };
    let (s, page) = request(app, Method::POST, &format!("/wiki/{ch}/pages"), auth, json!({"title":"seed","body":"seed"})).await;
    ok("wiki page", s, &page);
    let (s, album) = request(app, Method::POST, "/albums", auth, json!({"scopeType":"dm","scopeId":ch,"name":"seed"})).await;
    ok("album", s, &album);
    let (s, work) = request(
        app,
        Method::POST,
        &format!("/gallery/{ch}/works"),
        auth,
        json!({"title":"seed","caption":"seed","attachmentUrl":"/uploads/x.png","mimeType":"image/png","category":"art","isWip":false}),
    )
    .await;
    ok("gallery work", s, &work);
    let (s, incident) = request(app, Method::POST, &format!("/incidents/{ch}"), auth, json!({"title":"seed","description":"seed","severity":"low"})).await;
    ok("incident", s, &incident);
    let seeds = Seeds {
        page: page["page_id"].as_str().or(page["pageId"].as_str()).unwrap().to_string(),
        album: album["album"]["id"].as_str().or(album["album"]["album_id"].as_str()).unwrap().to_string(),
        work: work["work_id"].as_str().or(work["workId"].as_str()).unwrap().to_string(),
        incident: incident["incident_id"].as_str().or(incident["incidentId"].as_str()).unwrap().to_string(),
    };
    // Every update probe is valid in the readable room too.
    let accepted = feature_text_paths(app, auth, None, ch, "seed-probe", Some(&seeds), false).await;
    assert_eq!(accepted.len(), feature_path_count(true), "readable room must accept every probe: {accepted:#?}");
    seeds
}

fn feature_path_count(with_seeds: bool) -> usize {
    // wiki, album, gallery work, incident, whiteboard doc, image, font, upload
    8 + if with_seeds { 5 } else { 0 }
}

/// Probe every feature path that stores readable text against `ch`. With
/// `expect_refusal`, each refusal must name the encryption policy.
async fn feature_text_paths(
    app: &Router,
    auth: &str,
    mut sio: Option<&mut Client>,
    ch: &str,
    m: &str,
    seeds: Option<&Seeds>,
    expect_refusal: bool,
) -> Vec<String> {
    let mut accepted = vec![];
    let mut check = |path: &str, status: StatusCode, body: &Value| {
        if status.is_success() {
            accepted.push(format!("{path} ({status})"));
        } else if expect_refusal {
            policy_refusal(path, status, body);
        } else {
            panic!("{path} refused in a readable room: {status} {body}");
        }
    };
    let (s, b) = request(app, Method::POST, &format!("/wiki/{ch}/pages"), auth, json!({"title":format!("{m} wiki title"),"body":format!("{m} wiki body")})).await;
    check("POST wiki page", s, &b);
    let (s, b) = request(app, Method::POST, "/albums", auth, json!({"scopeType":"dm","scopeId":ch,"name":format!("{m} album name")})).await;
    check("POST album", s, &b);
    let (s, b) = request(
        app,
        Method::POST,
        &format!("/gallery/{ch}/works"),
        auth,
        json!({"title":format!("{m} work title"),"caption":format!("{m} work caption"),"attachmentUrl":"/uploads/x.png","mimeType":"image/png","category":"art","isWip":false}),
    )
    .await;
    check("POST gallery work", s, &b);
    let (s, b) = request(app, Method::POST, &format!("/incidents/{ch}"), auth, json!({"title":format!("{m} incident"),"description":format!("{m} incident body"),"severity":"low"})).await;
    check("POST incident", s, &b);
    let (_, doc) = request(app, Method::GET, &format!("/whiteboard/boards/{ch}/document"), auth, Value::Null).await;
    let version = doc["document"]["version"].as_u64().or(doc["version"].as_u64()).unwrap_or(0);
    let (s, b) = request(
        app,
        Method::PUT,
        &format!("/whiteboard/boards/{ch}/document"),
        auth,
        json!({"version":version,"elements":[{"id":"t1","type":"text","text":format!("{m} whiteboard text")}]}),
    )
    .await;
    check("PUT whiteboard document", s, &b);
    let (content_type, body) = multipart("file", &format!("{m}-sketch.png"), "image/png", format!("\u{89}PNG {m} image bytes").as_bytes());
    let (s, b) = raw_request(app, Method::POST, &format!("/whiteboard/boards/{ch}/images"), auth, &[("content-type", content_type)], body).await;
    check("POST whiteboard image", s, &b);
    let (content_type, body) = multipart("file", &format!("{m}-font.woff2"), "font/woff2", format!("wOF2 {m} font bytes").as_bytes());
    let (s, b) = raw_request(app, Method::POST, &format!("/whiteboard/boards/{ch}/fonts"), auth, &[("content-type", content_type)], body).await;
    check("POST whiteboard font", s, &b);
    let (s, b) = resumable_upload(app, auth, ch, &format!("{m}-secret-plan.txt"), "text/plain", format!("{m} upload bytes").as_bytes()).await;
    check("resumable upload (plaintext name and bytes)", s, &b);

    if let Some(seeds) = seeds {
        let (_, page) = request(app, Method::GET, &format!("/wiki/{ch}/pages/{}", seeds.page), auth, Value::Null).await;
        let updated = page["updated_at_micros"].as_i64().or(page["updatedAtMicros"].as_i64()).unwrap_or_else(|| panic!("wiki page: {page}"));
        let (s, b) = request(
            app,
            Method::PUT,
            &format!("/wiki/{ch}/pages/{}", seeds.page),
            auth,
            json!({"expectedUpdatedAtMicros":updated,"title":format!("{m} wiki edit"),"body":format!("{m} wiki edit body")}),
        )
        .await;
        check("PUT wiki page", s, &b);
        let (s, b) = request(
            app,
            Method::POST,
            &format!("/albums/{}/items", seeds.album),
            auth,
            json!({"attachmentUrl":"/uploads/x.png","attachmentName":format!("{m}-holiday.png"),"caption":format!("{m} album caption")}),
        )
        .await;
        check("POST album item", s, &b);
        let (s, b) = request(
            app,
            Method::PUT,
            &format!("/gallery/{ch}/works/{}", seeds.work),
            auth,
            json!({"title":format!("{m} work edit"),"caption":format!("{m} caption edit"),"category":"art","isWip":false}),
        )
        .await;
        check("PUT gallery work", s, &b);
        let (s, b) = request(
            app,
            Method::POST,
            &format!("/gallery/{ch}/works/{}/feedback", seeds.work),
            auth,
            json!({"comment":format!("{m} feedback"),"xPercent":1.0,"yPercent":1.0}),
        )
        .await;
        check("POST gallery feedback", s, &b);
        let (s, b) = request(
            app,
            Method::PUT,
            &format!("/incidents/{ch}/{}", seeds.incident),
            auth,
            json!({"title":format!("{m} incident edit"),"description":format!("{m} incident edit body")}),
        )
        .await;
        check("PUT incident", s, &b);
    }

    if let Some(sio) = sio.as_deref_mut() {
        let (_, doc) = request(app, Method::GET, &format!("/whiteboard/boards/{ch}/document"), auth, Value::Null).await;
        let version = doc["document"]["version"].as_u64().or(doc["version"].as_u64()).unwrap_or(0);
        sio.emit("whiteboard:join", json!({"boardId":ch})).await;
        let _ = sio.event_one_of(&["whiteboard:joined", "whiteboard:error"]).await;
        sio.emit(
            "whiteboard:snapshot",
            json!({"boardId":ch,"document":{"version":version,"elements":[{"id":"s1","type":"text","text":format!("{m} socket snapshot")}]}}),
        )
        .await;
        let (event, body) = sio.event_one_of(&["whiteboard:ack", "whiteboard:error"]).await;
        if event == "whiteboard:ack" {
            accepted.push("socket.io whiteboard:snapshot".into());
        } else if expect_refusal {
            assert_policy_reason("socket.io whiteboard:snapshot", &body);
        }
        let (_, doc) = request(app, Method::GET, &format!("/whiteboard/boards/{ch}/document"), auth, Value::Null).await;
        let version = doc["document"]["version"].as_u64().or(doc["version"].as_u64()).unwrap_or(0);
        sio.emit(
            "whiteboard:save",
            json!({"boardId":ch,"saveId":"s1","base":version,"change":{"elements":[{"id":"s2","put":{"id":"s2","type":"text","text":format!("{m} socket save")}}]}}),
        )
        .await;
        let (event, body) = sio.event_one_of(&["whiteboard:ack", "whiteboard:error"]).await;
        if event == "whiteboard:ack" {
            accepted.push("socket.io whiteboard:save".into());
        } else if expect_refusal {
            assert_policy_reason("socket.io whiteboard:save", &body);
        }
        sio.emit(
            "whiteboard:patch",
            json!({"boardId":ch,"patch":{"op":"create","patchId":"p1","element":{"id":"p1","type":"text","text":format!("{m} socket patch")}}}),
        )
        .await;
        let (event, body) = sio.event_one_of(&["whiteboard:ack", "whiteboard:error"]).await;
        if event == "whiteboard:ack" {
            accepted.push("socket.io whiteboard:patch".into());
        } else if expect_refusal {
            assert_policy_reason("socket.io whiteboard:patch", &body);
        }
    }
    accepted
}

#[tokio::test]
async fn feature_surfaces_refuse_readable_text_in_encrypted_and_pending_conversations() {
    let logs = captured_logs();
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let m = format!("FEATURE-{}", uuid::Uuid::new_v4().simple());
    let a = user(&state, "feature-a").await;
    let b = user(&state, "feature-b").await;
    let auth = bearer(&state, a);
    let mut sio_a = Client::connect(&app, &token(&state, a)).await;

    // Existing group: every probe is accepted while server-readable...
    let group = "group-feature-surfaces".to_string();
    state.wdb.create_group(&group, "features", a, &[a, b]).await.unwrap();
    let seeds = seed_readable_features(&app, &auth, &group).await;
    // ...and refused once experimental encryption is enabled.
    for (uid, device) in [(a, device_id(a, 1)), (b, device_id(b, 1))] {
        register_device(&app, &state, uid, &device).await;
    }
    let (status, body) = set_room(&app, &state, (a, &device_id(a, 1)), &group, 1, &[(a, device_id(a, 1)), (b, device_id(b, 1))], false).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let accepted = feature_text_paths(&app, &auth, Some(&mut sio_a), &group, &m, Some(&seeds), true).await;
    let mut failures = vec![format!("encrypted group: {accepted:?}")];
    let mut any = !accepted.is_empty();

    // New group and new DM, created pending through the real paths.
    sio_a.emit("create-group", json!({"requestId":uuid::Uuid::new_v4().to_string(),"groupName":"pending","userIds":[format!("user-{b}")]})).await;
    let pending_group = sio_a.event("group-created").await["channelId"].as_str().unwrap().to_string();
    let c = user(&state, "feature-c").await;
    sio_a.emit("create-dm", json!({"targetUserId":format!("user-{c}")})).await;
    let pending_dm = sio_a.event("dm-created").await["channelId"].as_str().unwrap().to_string();
    for (name, ch) in [("pending group", &pending_group), ("pending DM", &pending_dm)] {
        let accepted = feature_text_paths(&app, &auth, Some(&mut sio_a), ch, &m, None, true).await;
        any |= !accepted.is_empty();
        failures.push(format!("{name}: {accepted:?}"));
    }
    assert!(!any, "readable text accepted:\n{}", failures.join("\n"));

    // The opaque upload shape the shipped client sends is still accepted in
    // the encrypted room; nothing names the original file.
    let opaque = format!("e2ee-{}.wabi", uuid::Uuid::new_v4());
    let (status, body) = resumable_upload(&app, &auth, &group, &opaque, "application/octet-stream", b"opaque-ciphertext-bytes").await;
    assert!(status.is_success(), "opaque encrypted upload refused: {status} {body}");

    // Per-sender consent: after a chooses server-readable in the pending
    // group, a's feature writes are admitted and b's are still refused.
    let (status, _) = request(&app, Method::POST, &format!("/e2ee/channels/{pending_group}/allow-server-readable"), &auth, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = request(&app, Method::POST, &format!("/wiki/{pending_group}/pages"), &auth, json!({"title":"a consented","body":"a consented"})).await;
    assert_eq!(status, StatusCode::OK, "consenting sender: {body}");
    let accepted = feature_text_paths(&app, &bearer(&state, b), None, &pending_group, &m, None, true).await;
    assert!(accepted.is_empty(), "a's consent admitted b's readable text: {accepted:?}");

    let hits: Vec<_> = files_containing(dir.path(), &m)
        .into_iter()
        .chain(files_containing(Path::new(&state.config.uploads_dir), &m))
        .collect();
    assert!(hits.is_empty(), "{m} written to {hits:?}");
    let logs = String::from_utf8_lossy(&logs.lock().unwrap()).into_owned();
    assert!(!logs.contains(&m), "{m} in tracing output");
}

// ---------------------------------------------------------------------------
// Round 2: what may ride beside or inside an envelope; reactions; bots
// ---------------------------------------------------------------------------

/// Upload an opaque, client-encrypted file to `ch` and return its served URL.
async fn opaque_upload(app: &Router, auth: &str, ch: &str) -> String {
    let name = format!("e2ee-{}.wabi", uuid::Uuid::new_v4());
    let (status, body) = resumable_upload(app, auth, ch, &name, "application/octet-stream", &random_bytes(64)).await;
    assert!(status.is_success(), "opaque upload: {status} {body}");
    body["fileUrl"].as_str().unwrap_or_else(|| panic!("no fileUrl: {body}")).to_string()
}

#[tokio::test]
async fn encrypted_messages_carry_only_server_issued_upload_references() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let room = encrypted_group(&app, &state, "attach", &["a", "b"]).await;
    let other = encrypted_group(&app, &state, "attach-other", &["c", "d"]).await;
    let a = room.users[0];
    let auth = bearer(&state, a);
    let m = format!("ATTACH-{}", uuid::Uuid::new_v4().simple());
    let issued = opaque_upload(&app, &auth, &room.ch).await;
    let foreign = opaque_upload(&app, &bearer(&state, other.users[0]), &other.ch).await;
    let mut sio = Client::connect(&app, &token(&state, a)).await;

    for (name, extra) in [
        ("free-text fileUrl", json!({"fileUrl":format!("https://example.invalid/{m}"),"fileName":"x"})),
        ("free-text files[] under the app's names", json!({"files":[{"fileUrl":format!("https://example.invalid/{m}"),"fileName":"x","fileSize":1}]})),
        ("free-text files[]", json!({"files":[{"file_url":format!("/uploads/{m} meet at noon"),"file_name":"x","file_size":1}]})),
        ("another room's upload", json!({"files":[{"file_url":foreign,"file_name":"x","file_size":1}]})),
        ("path escape", json!({"files":[{"file_url":format!("/uploads/../{m}"),"file_name":"x","file_size":1}]})),
    ] {
        let mut payload = json!({"channelId":room.ch,"clientMessageId":name,"text":room.envelope(&app, &state, 0, 1).await});
        for (key, value) in extra.as_object().unwrap() {
            payload[key] = value.clone();
        }
        let (event, body) = sio.send(payload).await;
        assert_eq!(event, "message-error", "{name}: {body}");
        assert_eq!(body["code"], "e2ee_attachment_invalid", "{name}: {body}");
    }
    let (event, body) = sio
        .send(json!({"channelId":room.ch,"clientMessageId":"issued","text":room.envelope(&app, &state, 0, 1).await,
                     "files":[{"fileUrl":issued,"fileName":format!("{m}-original.pdf"),"fileSize":12345}]}))
        .await;
    assert_eq!(event, "message-accepted", "{body}");
    let messages = state.wdb.list_messages_typed(&room.ch, 10).await.unwrap();
    assert_eq!(messages.len(), 1);
    let stored = serde_json::to_string(&messages).unwrap();
    assert!(!stored.contains(&m), "beside-envelope text stored: {stored}");
    assert_eq!(messages[0].files.len(), 1);
    assert_eq!(messages[0].files[0].file_url, issued);
    assert_eq!(messages[0].files[0].file_name, "encrypted.bin");
    let seen = sio.drain().await;
    assert!(!seen.contains(&m), "beside-envelope text relayed: {seen}");
    // Readers never get the placeholders: an app would offer them for download.
    assert!(!seen.contains("encrypted.bin"), "placeholder relayed: {seen}");
    state.session_messages.write().await.clear();
    sio.emit("load-history", json!({"channelId":room.ch,"limit":10,"requestId":"stored"})).await;
    let history = sio.event("history-loaded").await;
    assert_eq!(history["messages"][0]["encrypted"], true);
    assert_eq!(history["messages"][0]["files"], json!([]), "{history}");
}

#[tokio::test]
async fn envelopes_must_have_the_client_shape_and_nothing_else() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let room = encrypted_group(&app, &state, "shape", &["a", "b"]).await;
    let a = room.users[0];
    let revision = current_revision(&app, &state, a, &room.ch).await;
    let valid: Value = serde_json::from_str(room.envelope(&app, &state, 0, 1).await.strip_prefix(PREFIX).unwrap()).unwrap();
    let send = |content: String| {
        let (app, auth, ch) = (app.clone(), bearer(&state, a), room.ch.clone());
        async move { request(&app, Method::POST, "/messages", &auth, json!({"channel_id":ch,"content":content})).await }
    };
    let variant = |edit: &dyn Fn(&mut Value)| {
        let mut envelope = valid.clone();
        edit(&mut envelope);
        format!("{PREFIX}{envelope}")
    };
    let cases: Vec<(&str, String)> = vec![
        ("extra plaintext field", variant(&|e| e["plaintext"] = json!("meet at noon"))),
        ("extra preview field", variant(&|e| e["preview"] = json!("meet at noon"))),
        ("readable ciphertext", variant(&|e| e["ciphertext"] = json!("meet at noon, bring the documents"))),
        ("base64 of a short readable value", variant(&|e| e["ciphertext"] = json!(b64(b"hi there")))),
        ("empty iv", variant(&|e| e["iv"] = json!(""))),
        ("empty signature", variant(&|e| e["signature"] = json!(""))),
        ("wrong iv length", variant(&|e| e["iv"] = json!(b64(&random_bytes(16))))),
        ("wrong signature length", variant(&|e| e["signature"] = json!(b64(&random_bytes(32))))),
        ("signature not base64", variant(&|e| e["signature"] = json!("not base64 at all!"))),
        ("version 2", variant(&|e| e["v"] = json!(2))),
        ("membership revision as a number", variant(&|e| e["membershipRevision"] = json!(revision.parse::<u64>().unwrap()))),
    ];
    for (name, content) in cases {
        let (status, body) = send(content).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{name}: {body}");
    }
    let (status, body) = send(format!("{PREFIX}{valid}")).await;
    assert_eq!(status, StatusCode::OK, "the client's exact shape: {body}");
    let stored = stored(&state, &room.ch).await;
    assert_eq!(stored.len(), 1);
    assert!(!stored[0].contains("meet at noon"));

    // An envelope is refused outright in a room that is not encrypted.
    let plain = "group-shape-readable";
    state.wdb.create_group(plain, "readable", a, &[a, room.users[1]]).await.unwrap();
    let (status, _) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, a),
        json!({"channel_id":plain,"content":envelope(plain, 1, "1", &room.devices[0])}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn reactions_are_emoji_identifiers_not_free_text() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let a = user(&state, "react-a").await;
    let b = user(&state, "react-b").await;
    let ch = "group-react";
    state.wdb.create_group(ch, "react", a, &[a, b]).await.unwrap();
    let message = state.wdb.send_message(ch, a, "hello", false, &[]).await.unwrap();
    let mut sio = Client::connect(&app, &token(&state, a)).await;
    for emoji in ["meet me at the station at noon", "x", "emo_", "emo_has space", "1F44D-hello", &"1F44D-".repeat(12)] {
        sio.emit("add-emoji-reaction", json!({"channelId":ch,"messageId":message,"emojiId":emoji})).await;
        let error = sio.event("reaction-error").await;
        assert_eq!(error["error"], "Unknown emoji", "{emoji}: {error}");
    }
    assert!(state.wdb.list_reactions(&message).await.unwrap().is_empty());
    sio.emit("join-channel", json!(ch)).await;
    sio.event("channel-messages").await;
    for emoji in ["1F44D", "1F468-200D-1F469-200D-1F467", "emo_party_parrot", "👍", "👍🏽"] {
        sio.emit("add-emoji-reaction", json!({"channelId":ch,"messageId":message,"emojiId":emoji})).await;
        assert_eq!(sio.event("emoji-reaction-added").await["emojiId"], emoji);
    }
    let stored = serde_json::to_string(&state.wdb.list_reactions(&message).await.unwrap()).unwrap();
    for emoji in ["1F44D", "1F468-200D-1F469-200D-1F467", "emo_party_parrot", "👍🏽"] {
        assert!(stored.contains(emoji), "{emoji} missing from {stored}");
    }
}

#[tokio::test]
async fn bots_post_in_a_new_room_only_after_every_human_member_chose_server_readable() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let a = user(&state, "botrule-a").await;
    let b = user(&state, "botrule-b").await;
    let bot = user(&state, "botrule-bot").await;
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    let mut sio_a = Client::connect(&app, &token(&state, a)).await;
    sio_a
        .emit("create-group", json!({"requestId":uuid::Uuid::new_v4().to_string(),"groupName":"botrule","userIds":[format!("user-{b}")]}))
        .await;
    let group = sio_a.event("group-created").await["channelId"].as_str().unwrap().to_string();
    state.wdb.add_channel_member(&group, bot, MemberRole::Member).await.unwrap();
    // This test is about encryption consent, not triggers. A DM or group never
    // takes an unprompted exception, so the bot answers a person's call the
    // ordinary way (replyTo), and each refusal below is checked by its text so
    // a trigger refusal cannot pass for the consent rule.
    let post = |text: &str, reply_to: Option<String>| {
        let (app, credential, ch, text) = (app.clone(), format!("Bot {bot_token}"), group.clone(), text.to_string());
        async move {
            request(&app, Method::POST, "/bot/send-message", &credential, json!({"channel_id":ch,"content":text,"replyTo":reply_to}))
                .await
        }
    };
    let consent = |uid: u64| {
        let (app, auth, ch) = (app.clone(), bearer(&state, uid), group.clone());
        async move { request(&app, Method::POST, &format!("/e2ee/channels/{ch}/allow-server-readable"), &auth, Value::Null).await.0 }
    };

    // Nobody can post readable text yet, so there is no call to answer; the
    // pending refusal comes before the trigger rule and is checked by its text.
    let (status, body) = post("bot while pending", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "pending: {body}");
    // The pending refusal itself, not only the every-member rule that would
    // also refuse here (nobody has chosen server-readable yet).
    assert!(body.to_string().contains("pending or enabled"), "pending: {body}");
    assert_eq!(consent(a).await, StatusCode::OK);
    // a, having chosen server-readable, calls the bot in the room.
    let call_text = "@botrule-bot please answer";
    let (status, call) =
        request(&app, Method::POST, "/messages", &bearer(&state, a), json!({"channel_id":group,"content":call_text})).await;
    assert_eq!(status, StatusCode::OK, "{call}");
    let call = call["id"].as_str().unwrap().to_string();
    let (status, body) = post("bot after one member chose", Some(call.clone())).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "b has not chosen server-readable: {body}");
    assert_policy_reason("bot before every member chose", &body);
    assert!(body.to_string().contains("only after every member"), "not the every-member rule: {body}");
    assert_eq!(consent(b).await, StatusCode::OK);
    let (status, body) = post("bot after everyone chose", Some(call)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let contents = stored(&state, &group).await;
    let mut contents_sorted = contents.clone();
    contents_sorted.sort();
    assert_eq!(contents_sorted, vec![call_text.to_string(), "bot after everyone chose".to_string()], "{contents:?}");
}

/// A bot post holds its rechecked credential until the message is stored, so
/// a rotation queues behind it. The checks that run under that credential
/// (here the trigger author) must not read the bot registry again: a second
/// reader would wait behind the queued rotation for ever while the post holds
/// the first. The post takes retention before its credential, so the test
/// pauses it later, on the Live-room label read, with both already held.
#[tokio::test]
async fn bot_post_does_not_deadlock_when_rotation_queues_while_it_holds_its_credential() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let a = user(&state, "botlock-a").await;
    let b = user(&state, "botlock-b").await;
    let bot = user(&state, "botlock-bot").await;
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    let mut sio_a = Client::connect(&app, &token(&state, a)).await;
    sio_a
        .emit("create-group", json!({"requestId":uuid::Uuid::new_v4().to_string(),"groupName":"botlock","userIds":[format!("user-{b}")]}))
        .await;
    let group = sio_a.event("group-created").await["channelId"].as_str().unwrap().to_string();
    state.wdb.add_channel_member(&group, bot, MemberRole::Member).await.unwrap();
    for uid in [a, b] {
        let (status, body) =
            request(&app, Method::POST, &format!("/e2ee/channels/{group}/allow-server-readable"), &bearer(&state, uid), Value::Null)
                .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let call_text = "@botlock-bot please answer";
    let (status, call) =
        request(&app, Method::POST, "/messages", &bearer(&state, a), json!({"channel_id":group,"content":call_text})).await;
    assert_eq!(status, StatusCode::OK, "{call}");
    let call = call["id"].as_str().unwrap().to_string();

    let labels = state.channel_auto_delete_label.write().await;
    let baseline = Arc::strong_count(&state.membership_gate);
    let post = {
        let (app, credential, ch, call) = (app.clone(), format!("Bot {bot_token}"), group.clone(), call.clone());
        tokio::spawn(async move {
            request(&app, Method::POST, "/bot/send-message", &credential, json!({"channel_id":ch,"content":"bot answer","replyTo":call}))
                .await
        })
    };
    // Past the extractor and holding admission, then holding its credential
    // reader (a writer cannot start), before the rotation is queued.
    tokio::time::timeout(Duration::from_secs(5), async {
        while Arc::strong_count(&state.membership_gate) <= baseline || !state.bot_registry.credential_write_blocked() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the bot post never took its credential");
    assert!(!post.is_finished(), "the bot post must wait for the Live-room label read");
    let rotate = {
        let registry = state.bot_registry.clone();
        tokio::spawn(async move { registry.rotate(bot).await })
    };
    // The registry lock is write-preferring: once the rotation's writer is
    // queued behind the post's credential, a new reader blocks too.
    tokio::time::timeout(Duration::from_secs(5), async {
        while tokio::time::timeout(Duration::from_millis(20), state.bot_registry.authenticate("wbt_queue_probe")).await.is_ok() {}
    })
    .await
    .expect("the rotation never queued behind the admitted bot post");
    assert!(!rotate.is_finished(), "a rotation must wait for the admitted bot post");
    drop(labels);

    let (post, rotate) = tokio::time::timeout(Duration::from_secs(5), async { (post.await.unwrap(), rotate.await.unwrap()) })
        .await
        .expect("the bot post and the queued rotation deadlocked");
    assert_eq!(post.0, StatusCode::OK, "{}", post.1);
    assert!(rotate.unwrap().is_some());
    let mut contents = stored(&state, &group).await;
    contents.sort();
    assert_eq!(contents, vec![call_text.to_string(), "bot answer".to_string()], "{contents:?}");
}

/// Holders of the retention lock ask whether an account is a bot (`is_admin`
/// in a socket edit, `require_access` in a person's send). Those reads must
/// answer while a rotation waits, and a bot post must not wait on retention
/// while it holds its credential: the rotation would then wait on it too.
#[tokio::test]
async fn a_retention_holder_reading_the_bot_registry_does_not_deadlock_with_a_bot_post_and_a_rotation() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let a = user(&state, "tri-a").await;
    let b = user(&state, "tri-b").await;
    let bot = user(&state, "tri-bot").await;
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    let mut sio_a = Client::connect(&app, &token(&state, a)).await;
    sio_a
        .emit("create-group", json!({"requestId":uuid::Uuid::new_v4().to_string(),"groupName":"tri","userIds":[format!("user-{b}")]}))
        .await;
    let group = sio_a.event("group-created").await["channelId"].as_str().unwrap().to_string();
    state.wdb.add_channel_member(&group, bot, MemberRole::Member).await.unwrap();
    for uid in [a, b] {
        let (status, body) =
            request(&app, Method::POST, &format!("/e2ee/channels/{group}/allow-server-readable"), &bearer(&state, uid), Value::Null)
                .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, call) =
        request(&app, Method::POST, "/messages", &bearer(&state, a), json!({"channel_id":group,"content":"@tri-bot please answer"})).await;
    assert_eq!(status, StatusCode::OK, "{call}");
    let call = call["id"].as_str().unwrap().to_string();

    // Party 1 holds retention, as a socket edit or a person's send does.
    let retention = state.retention_policy_lock.write().await;
    let baseline = Arc::strong_count(&state.membership_gate);
    // Party 2: the bot post, past its extractor and holding admission, then
    // given time to reach the retention lock.
    let post = {
        let (app, credential, ch, call) = (app.clone(), format!("Bot {bot_token}"), group.clone(), call.clone());
        tokio::spawn(async move {
            request(&app, Method::POST, "/bot/send-message", &credential, json!({"channel_id":ch,"content":"bot answer","replyTo":call}))
                .await
        })
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        while Arc::strong_count(&state.membership_gate) <= baseline {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the bot post never took admission");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!post.is_finished(), "the bot post must wait for the retention lock");
    // Party 3: the owner rotates the bot's token.
    let rotate = {
        let registry = state.bot_registry.clone();
        tokio::spawn(async move { registry.rotate(bot).await })
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    // Party 1 now reads the registry while it still holds retention.
    let admin = tokio::time::timeout(Duration::from_secs(5), state.is_admin(a as i64)).await;
    assert!(admin.is_ok(), "is_admin under retention deadlocked behind a queued rotation and a held bot credential");
    // The rotation needs nothing the retention holder has.
    let rotated = tokio::time::timeout(Duration::from_secs(5), rotate)
        .await
        .expect("a rotation waited on a bot post that waits on retention")
        .unwrap();
    assert!(rotated.unwrap().is_some());
    drop(retention);
    let (status, body) = tokio::time::timeout(Duration::from_secs(5), post).await.expect("the bot post never finished").unwrap();
    assert_eq!(status, StatusCode::UNAUTHORIZED, "a rotation that returned must refuse the old token: {body}");
    assert_eq!(stored(&state, &group).await, vec!["@tri-bot please answer".to_string()]);
}

#[tokio::test]
async fn a_bot_member_cannot_choose_server_readable_for_a_new_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let a = user(&state, "botchoice-a").await;
    let b = user(&state, "botchoice-b").await;
    let bot = user(&state, "botchoice-bot").await;
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    let mut sio_a = Client::connect(&app, &token(&state, a)).await;
    sio_a
        .emit("create-group", json!({"requestId":uuid::Uuid::new_v4().to_string(),"groupName":"botchoice","userIds":[format!("user-{b}")]}))
        .await;
    let group = sio_a.event("group-created").await["channelId"].as_str().unwrap().to_string();
    state.wdb.add_channel_member(&group, bot, MemberRole::Member).await.unwrap();
    let policy = || {
        let data: Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("e2ee_state.json")).unwrap()).unwrap();
        data["newRoomPolicies"][group.as_str()].clone()
    };
    let before = policy();
    assert_eq!(before["mode"], "pending_encryption", "{before}");

    let (status, body) = request(
        &app,
        Method::POST,
        &format!("/e2ee/channels/{group}/allow-server-readable"),
        &format!("Bot {bot_token}"),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a bot chose server-readable: {body}");
    let message = body["error"].as_str().unwrap_or_default();
    assert!(
        message.contains("server-readable"),
        "the refusal must name the server-readable choice, not private-room mode: {body}"
    );
    assert!(!message.contains("private-room"), "{body}");
    assert_eq!(policy(), before, "the refused choice changed the room's policy");
    let (_, room) = room_status(&app, &state, a, &group).await;
    assert_eq!(room["pendingDefault"], true, "{room}");
    assert_eq!(room["serverReadableSelected"], false, "{room}");

    // A human member still makes the choice for themselves, and the bot is
    // not counted among those who consented.
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("/e2ee/channels/{group}/allow-server-readable"),
        &bearer(&state, a),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let after = policy();
    assert_eq!(after["mode"], "server_readable", "{after}");
    assert_eq!(after["chosenByUserId"], json!(a), "{after}");
    assert_eq!(after["consentingUserIds"], json!([a]), "{after}");
}

// ---------------------------------------------------------------------------
// Round 2: one test per check that a mutation run showed was unguarded
// ---------------------------------------------------------------------------

#[tokio::test]
async fn new_forum_post_in_existing_thread_is_refused_after_encryption_and_on_a_damaged_registry() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let a = user(&state, "forum2-a").await;
    let b = user(&state, "forum2-b").await;
    let ch = "group-forum2";
    state.wdb.create_group(ch, "forum2", a, &[a, b]).await.unwrap();
    let auth = bearer(&state, a);
    let (status, thread) = request(&app, Method::POST, &format!("/forum/{ch}/threads"), &auth, json!({"title":"t","body":"before"})).await;
    assert_eq!(status, StatusCode::OK, "{thread}");
    let thread_id = thread["thread_id"].as_str().unwrap().to_string();
    for (uid, device) in [(a, device_id(a, 1)), (b, device_id(b, 1))] {
        register_device(&app, &state, uid, &device).await;
    }
    let (status, _) = set_room(&app, &state, (a, &device_id(a, 1)), ch, 1, &[(a, device_id(a, 1)), (b, device_id(b, 1))], false).await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("/forum/{ch}/threads/{thread_id}/posts"),
        &auth,
        json!({"body":"PLAINTEXT reply after encryption"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    // Damaged registry: conversations fail closed. An ordinary room never
    // reads the registry, so its forum keeps working.
    let text = state.wdb.create_channel("general", wabidb::domain::ChannelKind::Text, a, false).await.unwrap();
    state.wdb.add_channel_member(&text, a, MemberRole::Member).await.unwrap();
    std::fs::write(dir.path().join("e2ee_state.json"), b"{damaged").unwrap();
    let (status, body) = request(&app, Method::POST, &format!("/forum/{ch}/threads"), &auth, json!({"title":"t","body":"damaged"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "conversation with damaged registry: {body}");
    let (status, body) = request(&app, Method::POST, &format!("/forum/{text}/threads"), &auth, json!({"title":"t","body":"public"})).await;
    assert_eq!(status, StatusCode::OK, "ordinary room must not depend on the registry: {body}");
    assert!(state.wdb.list_forum_posts(ch, &thread_id).await.unwrap().iter().all(|p| !p.body.contains("PLAINTEXT")));
}

#[tokio::test]
async fn revision_device_set_and_sender_checks_each_refuse_on_their_own() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let room = encrypted_group(&app, &state, "standalone", &["a", "b"]).await;
    let (a, b) = (room.users[0], room.users[1]);
    let send = |content: String| {
        let (app, auth, ch) = (app.clone(), bearer(&state, a), room.ch.clone());
        async move { request(&app, Method::POST, "/messages", &auth, json!({"channel_id":ch,"content":content})).await }
    };
    let revision = current_revision(&app, &state, a, &room.ch).await;

    // Sender device must be registered to the sending account.
    let (status, body) = send(envelope(&room.ch, 1, &revision, &room.devices[1])).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a used b's device: {body}");
    assert!(body.to_string().contains("unregistered or revoked device"), "{body}");

    // Device set changes, revision does not: only the device-set check refuses.
    let old = envelope(&room.ch, 1, &revision, &room.devices[0]);
    register_device(&app, &state, b, &device_id(b, 2)).await;
    assert_eq!(current_revision(&app, &state, a, &room.ch).await, revision);
    let (status, body) = send(old.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "device set changed: {body}");
    assert!(body.to_string().contains("device set changed"), "{body}");
    let mut recipients = room.recipients(&[0, 1]);
    recipients.push((b, device_id(b, 2)));
    let (status, body) = set_room(&app, &state, room.device(0), &room.ch, 2, &recipients, true).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Revision changes, device set does not (the new member has no device yet,
    // so the expected devices are unchanged): only the revision check refuses.
    let fresh = envelope(&room.ch, 2, &revision, &room.devices[0]);
    let late = user(&state, "standalone-late").await;
    state.wdb.add_channel_member(&room.ch, late, MemberRole::Member).await.unwrap();
    assert_ne!(current_revision(&app, &state, a, &room.ch).await, revision);
    let (status, body) = send(fresh).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "membership changed: {body}");
    assert!(body.to_string().contains("membership changed"), "{body}");
}

#[tokio::test]
async fn device_identities_cannot_be_silently_replaced_or_restored() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let a = user(&state, "devices-a").await;
    let device = device_id(a, 1);
    register_device(&app, &state, a, &device).await;
    let (status, _) = request(
        &app,
        Method::POST,
        "/e2ee/devices",
        &bearer(&state, a),
        json!({"deviceId":device,"encryptionPublicKey":opaque_key(),"signingPublicKey":opaque_key()}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "same device id, different keys");
    let registry = std::fs::read_to_string(dir.path().join("e2ee_state.json")).unwrap();
    let (status, _) = request(&app, Method::DELETE, &format!("/e2ee/devices/{device}"), &bearer(&state, a), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let original: Value = serde_json::from_str(&registry).unwrap();
    let keys = &original["devices"][0];
    let (status, _) = request(
        &app,
        Method::POST,
        "/e2ee/devices",
        &bearer(&state, a),
        json!({"deviceId":device,"encryptionPublicKey":keys["encryptionPublicKey"],"signingPublicKey":keys["signingPublicKey"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "revoked device restored with its own keys");
    let after: Value = serde_json::from_slice(&std::fs::read(dir.path().join("e2ee_state.json")).unwrap()).unwrap();
    assert!(!after["devices"][0]["revokedAt"].is_null());
}

#[tokio::test]
async fn another_account_cannot_revoke_or_list_my_e2ee_devices() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let b = user(&state, "owned-devices-b").await;
    let c = user(&state, "owned-devices-outsider").await;
    let (b_device, c_device) = (device_id(b, 1), device_id(c, 1));
    register_device(&app, &state, b, &b_device).await;
    register_device(&app, &state, c, &c_device).await;
    let list = |uid: u64| {
        let (app, auth) = (app.clone(), bearer(&state, uid));
        async move {
            let (status, body) = request(&app, Method::GET, "/e2ee/devices", &auth, Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body["devices"].as_array().unwrap().clone()
        }
    };

    // Another account's device id is not found for the caller, and stays active.
    let (status, body) =
        request(&app, Method::DELETE, &format!("/e2ee/devices/{b_device}"), &bearer(&state, c), Value::Null).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert!(body.to_string().contains("E2EE device not found"), "{body}");
    let b_devices = list(b).await;
    let entry = b_devices.iter().find(|d| d["deviceId"] == b_device.as_str()).expect("b's device listed");
    assert!(entry["revokedAt"].is_null(), "another account revoked b's device: {entry}");

    // The device list is scoped to the caller.
    let c_devices = list(c).await;
    assert_eq!(c_devices.len(), 1, "{c_devices:?}");
    assert_eq!(c_devices[0]["deviceId"], c_device.as_str());
    assert!(c_devices.iter().all(|d| d["userId"].as_u64() == Some(c)), "{c_devices:?}");
    assert!(!c_devices.iter().any(|d| d["userId"].as_u64() == Some(b)), "{c_devices:?}");

    // Control: the owner revokes its own device.
    let (status, body) =
        request(&app, Method::DELETE, &format!("/e2ee/devices/{b_device}"), &bearer(&state, b), Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["rekeyRequired"], true);
    let b_devices = list(b).await;
    assert!(!b_devices.iter().find(|d| d["deviceId"] == b_device.as_str()).unwrap()["revokedAt"].is_null());
}

#[tokio::test]
async fn non_participant_cannot_enable_or_rekey_a_conversation() {
    // Both refusals come from private_room_members, which set_room calls first.
    // It refuses an outsider twice: channel_access::require_access, then the
    // conversation membership check. These cases fail only if that call, or
    // both of its refusals, are removed; neither line alone is the guard.
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let c = user(&state, "setroom-outsider").await;
    let c_device = device_id(c, 1);
    register_device(&app, &state, c, &c_device).await;

    // Rekey of an encrypted room at epoch 1.
    let room = encrypted_group(&app, &state, "outsider-rekey", &["a", "b"]).await;
    let all = room.recipients(&[0, 1]);
    let (status, body) = set_room(&app, &state, (c, &c_device), &room.ch, 2, &all, true).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "outsider rekey: {body}");
    let (_, status) = room_status(&app, &state, room.users[1], &room.ch).await;
    assert_eq!(status["epoch"], 1, "{status}");
    let (status, body) = set_room(&app, &state, room.device(0), &room.ch, 2, &all, true).await;
    assert_eq!(status, StatusCode::OK, "member rekey control: {body}");
    let (_, status) = room_status(&app, &state, room.users[1], &room.ch).await;
    assert_eq!(status["epoch"], 2, "{status}");

    // Enable of a group that is not encrypted yet.
    let a = user(&state, "outsider-enable-a").await;
    let b = user(&state, "outsider-enable-b").await;
    let ch = "group-outsider-enable";
    state.wdb.create_group(ch, "outsider-enable", a, &[a, b]).await.unwrap();
    let pending = Room { ch: ch.into(), users: vec![a, b], devices: vec![device_id(a, 1), device_id(b, 1)] };
    register_device(&app, &state, a, &pending.devices[0]).await;
    register_device(&app, &state, b, &pending.devices[1]).await;
    let members = pending.recipients(&[0, 1]);
    let (status, body) = set_room(&app, &state, (c, &c_device), ch, 1, &members, false).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "outsider enable: {body}");
    let (_, status) = room_status(&app, &state, a, ch).await;
    assert_eq!(status["enabled"], false, "{status}");
    assert_eq!(status["epoch"], 0, "{status}");
    let (status, body) = set_room(&app, &state, pending.device(0), ch, 1, &members, false).await;
    assert_eq!(status, StatusCode::OK, "member enable control: {body}");
}

#[tokio::test]
async fn room_key_changes_require_current_revision_registered_sender_next_epoch_and_every_member_device() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let room = encrypted_group(&app, &state, "setroom", &["a", "b"]).await;
    let (a, b) = (room.users[0], room.users[1]);
    let revision = current_revision(&app, &state, a, &room.ch).await;
    let rekey = |epoch: u64, revision: String, sender: String, recipients: Vec<(u64, String)>| {
        let (app, auth, ch) = (app.clone(), bearer(&state, a), room.ch.clone());
        async move {
            let envelopes: Vec<Value> = recipients.iter().map(|(uid, device)| wrapped(*uid, device, &sender)).collect();
            request(&app, Method::POST, &format!("/e2ee/channels/{ch}/rekey"), &auth,
                json!({"senderDeviceId":sender,"epoch":epoch,"membershipRevision":revision,"envelopes":envelopes})).await.0
        }
    };
    let all = room.recipients(&[0, 1]);
    let stale = (revision.parse::<u64>().unwrap() - 1).to_string();
    assert_eq!(rekey(2, stale, room.devices[0].clone(), all.clone()).await, StatusCode::CONFLICT, "stale revision");
    assert_eq!(rekey(2, revision.clone(), device_id(a, 7), all.clone()).await, StatusCode::FORBIDDEN, "unregistered sender device");
    assert_eq!(rekey(2, revision.clone(), room.devices[1].clone(), all.clone()).await, StatusCode::FORBIDDEN, "another account's device");
    assert_eq!(rekey(3, revision.clone(), room.devices[0].clone(), all.clone()).await, StatusCode::CONFLICT, "epoch skipped");
    assert_eq!(rekey(1, revision.clone(), room.devices[0].clone(), all.clone()).await, StatusCode::CONFLICT, "epoch repeated");
    assert_eq!(rekey(2, revision.clone(), room.devices[0].clone(), all.clone()).await, StatusCode::OK, "control");

    // Enabling requires every member to have a device.
    let c = user(&state, "setroom-c").await;
    let ch = "group-setroom-nodevice";
    state.wdb.create_group(ch, "nodevice", a, &[a, b, c]).await.unwrap();
    let (status, body) = set_room(&app, &state, room.device(0), ch, 1, &room.recipients(&[0, 1]), false).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(body.to_string().contains("Every participant needs an E2EE device"), "{body}");
    let (_, status) = room_status(&app, &state, a, ch).await;
    assert_eq!(status["enabled"], false);
}

/// Apps take the time for the number of a new key, so that none comes twice when the server lost a
/// conversation or was put back to an earlier day. They say which key it follows, and of two devices
/// that follow the same one only the first gets through.
#[tokio::test]
async fn a_new_room_key_takes_any_higher_number_and_names_the_key_it_follows() {
    async fn set(app: &Router, state: &AppState, room: &Room, member: usize, step: &str, epoch: u64, follows: Option<u64>) -> StatusCode {
        let (uid, sender) = room.device(member);
        let envelopes: Vec<Value> = room.recipients(&[0, 1]).iter().map(|(uid, device)| wrapped(*uid, device, sender)).collect();
        let revision = current_revision(app, state, uid, &room.ch).await;
        request(app, Method::POST, &format!("/e2ee/channels/{}/{step}", room.ch), &bearer(state, uid),
            json!({"senderDeviceId":sender,"epoch":epoch,"basedOnEpoch":follows,"membershipRevision":revision,"envelopes":envelopes})).await.0
    }
    const NOW: u64 = 1_798_867_200;
    const FURTHEST: u64 = u32::MAX as u64;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    // The same people and devices, in a conversation that was never encrypted.
    let room = Room { ch: "group-numbers-first".into(), ..encrypted_group(&app, &state, "numbers", &["a", "b"]).await };
    state.wdb.create_group(&room.ch, "first", room.users[0], &room.users).await.unwrap();
    assert_eq!(room_status(&app, &state, room.users[0], &room.ch).await.1["freeEpochs"], true);

    for (epoch, follows, expected, why) in [
        (NOW, Some(1), StatusCode::CONFLICT, "it follows a key that never was"),
        (NOW, None, StatusCode::CONFLICT, "an app that says nothing counts one on"),
        (0, Some(0), StatusCode::BAD_REQUEST, "0 says that there is no key"),
        (FURTHEST + 1, Some(0), StatusCode::BAD_REQUEST, "too far"),
        (NOW, Some(0), StatusCode::OK, "the time"),
    ] {
        assert_eq!(set(&app, &state, &room, 0, "enable", epoch, follows).await, expected, "{why}");
    }
    assert_eq!(set(&app, &state, &room, 1, "rekey", NOW + 60, Some(NOW)).await, StatusCode::OK, "the first of two");
    for (epoch, follows, expected, why) in [
        (NOW + 61, Some(NOW), StatusCode::CONFLICT, "the second of two"),
        (NOW + 60, Some(NOW + 60), StatusCode::BAD_REQUEST, "the same number again"),
        (NOW, Some(NOW + 60), StatusCode::BAD_REQUEST, "a lower one"),
        (u64::MAX, Some(NOW + 60), StatusCode::BAD_REQUEST, "nothing could follow it"),
        (u64::MAX, None, StatusCode::CONFLICT, "nor this"),
    ] {
        assert_eq!(set(&app, &state, &room, 0, "rekey", epoch, follows).await, expected, "{why}");
    }
    let send = async |epoch: u64| {
        let content = room.envelope(&app, &state, 0, epoch).await;
        request(&app, Method::POST, "/messages", &bearer(&state, room.users[0]), json!({"channel_id":room.ch,"content":content})).await.0
    };
    assert_eq!(send(NOW + 60).await, StatusCode::OK, "the key that counts is the one that got through");
    assert_ne!(send(NOW + 61).await, StatusCode::OK);
    assert_eq!(set(&app, &state, &room, 0, "rekey", NOW + 61, None).await, StatusCode::OK, "an older app goes on from any number");

    // One member alone could take the furthest number. From there it goes on in small steps, so there is always a next one.
    for (epoch, follows, expected, why) in [
        (FURTHEST + 1, Some(NOW + 61), StatusCode::BAD_REQUEST, "beyond every time"),
        (FURTHEST, Some(NOW + 61), StatusCode::OK, "the furthest time"),
        (FURTHEST + 65_537, Some(FURTHEST), StatusCode::BAD_REQUEST, "a big step beyond it"),
        (FURTHEST + 65_536, Some(FURTHEST), StatusCode::OK, "a small one"),
        (FURTHEST + 65_537, None, StatusCode::OK, "an older app goes on there too"),
    ] {
        assert_eq!(set(&app, &state, &room, 0, "rekey", epoch, follows).await, expected, "{why}");
    }
}

/// An app turns encryption on by itself once everybody has a device. Somebody can choose server-readable
/// messages between its question and that: then only a person turns it on.
#[tokio::test]
async fn encryption_that_starts_by_itself_gives_way_to_a_server_readable_choice() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let (a, b) = (user(&state, "itself-a").await, user(&state, "itself-b").await);
    let (mine, theirs) = (device_id(a, 1), device_id(b, 1));
    register_device(&app, &state, a, &mine).await;
    register_device(&app, &state, b, &theirs).await;
    let mut sio = Client::connect(&app, &token(&state, a)).await;
    for (chosen, by_itself, expected) in [
        (false, true, StatusCode::OK),
        (true, true, StatusCode::CONFLICT),
        (true, false, StatusCode::OK),
    ] {
        sio.emit("create-group", json!({"requestId":uuid::Uuid::new_v4().to_string(),"groupName":"itself","userIds":[format!("user-{b}")]})).await;
        let ch = sio.event("group-created").await["channelId"].as_str().unwrap().to_string();
        let revision = current_revision(&app, &state, a, &ch).await;
        if chosen {
            let (status, body) = request(&app, Method::POST, &format!("/e2ee/channels/{ch}/allow-server-readable"), &bearer(&state, b), Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
        let (status, body) = request(&app, Method::POST, &format!("/e2ee/channels/{ch}/enable"), &bearer(&state, a),
            json!({"senderDeviceId":mine,"epoch":1,"basedOnEpoch":0,"byItself":by_itself,"membershipRevision":revision,
                "envelopes":[wrapped(a, &mine, &mine), wrapped(b, &theirs, &mine)]})).await;
        assert_eq!(status, expected, "chosen: {chosen}, by itself: {by_itself}: {body}");
        let (_, now) = room_status(&app, &state, a, &ch).await;
        assert_eq!((&now["enabled"], &now["serverReadableSelected"]), (&json!(expected == StatusCode::OK), &json!(expected != StatusCode::OK)), "{now}");
    }
}

#[tokio::test]
async fn staff_cannot_replace_a_members_ciphertext_even_with_a_valid_envelope() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = server_config(dir.path());
    let state = open_server(config.clone()).await;
    let app = http(&state);
    let room = encrypted_group(&app, &state, "staffedit", &["member", "admin"]).await;
    let (member, admin) = (room.users[0], room.users[1]);
    let (status, body) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, member),
        json!({"channel_id":room.ch,"content":room.envelope(&app, &state, 0, 1).await}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let message = body["id"].as_str().unwrap().to_string();
    drop(app);
    drop(state);
    // Restart (HTTP-only phase above) with the second account as a configured admin.
    config.admin_user_ids = vec![admin as i64];
    let state = open_server(config).await;
    let app = router(&state);
    assert!(state.is_admin(admin as i64).await);
    let original = stored(&state, &room.ch).await;
    let mut sio_admin = Client::connect(&app, &token(&state, admin)).await;
    sio_admin
        .emit("edit-message", json!({"channelId":room.ch,"messageId":message,"newText":room.envelope(&app, &state, 1, 1).await}))
        .await;
    let error = sio_admin.event("edit-error").await;
    assert_eq!(error["error"], "Cannot edit others' messages", "{error}");
    assert_eq!(stored(&state, &room.ch).await, original);
}

/// Albums are server-readable. In an encrypted conversation they open only
/// while every current member has agreed, each for themselves; one member's
/// agreement or withdrawal decides nothing for the others, and messages stay
/// encrypted throughout.
#[tokio::test]
async fn albums_in_an_encrypted_room_need_every_members_own_agreement() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = router(&state);
    let room = encrypted_group(&app, &state, "album-agree", &["a", "b"]).await;
    let (a, b) = (room.users[0], room.users[1]);
    let ch = room.ch.clone();
    let create = |uid: u64, name: &'static str| {
        let (app, auth, ch) = (app.clone(), bearer(&state, uid), ch.clone());
        async move {
            request(&app, Method::POST, "/albums", &auth, json!({"scopeType":"dm","scopeId":ch,"name":name})).await
        }
    };
    let agree = |uid: u64, agree: bool| {
        let (app, auth, ch) = (app.clone(), bearer(&state, uid), ch.clone());
        async move {
            request(&app, Method::POST, &format!("/e2ee/channels/{ch}/albums-agreement"), &auth, json!({"agree":agree})).await
        }
    };

    // Nobody agreed: refused.
    let (status, body) = create(a, "before").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    // Only a agreed: still refused, for a and for b.
    let (status, body) = agree(a, true).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["albumsAgreed"], false);
    assert_eq!(create(a, "a-alone").await.0, StatusCode::FORBIDDEN);
    assert_eq!(create(b, "b-not-agreed").await.0, StatusCode::FORBIDDEN);
    let (_, b_status) = room_status(&app, &state, b, &ch).await;
    assert_eq!(b_status["albumsAgreedByMe"], false);
    assert_eq!(b_status["albumsAgreed"], false);
    assert_eq!(b_status["albumsAgreedUserIds"], json!([a]));

    // Both agreed: albums open, and the room is still encrypted.
    let (status, body) = agree(b, true).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["albumsAgreed"], true);
    let (status, album) = create(b, "shared").await;
    assert_eq!(status, StatusCode::OK, "{album}");
    let album_id = album["album"]["id"].as_str().or(album["album"]["album_id"].as_str()).unwrap().to_string();
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("/albums/{album_id}/items"),
        &bearer(&state, a),
        json!({"attachmentUrl":"/uploads/x.png","attachmentName":"site.png"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let first = body["item"]["id"].as_str().unwrap().to_owned();
    let second = state.wdb.add_item(&album_id, "/uploads/x.png", "two", None, None, None, a).await.unwrap();
    let arrange = |uid: u64, order: [&String; 2]| {
        let (app, auth, path) = (app.clone(), bearer(&state, uid), format!("/albums/{album_id}/items/reorder"));
        let ids = json!({"itemIds": order});
        async move { request(&app, Method::PUT, &path, &auth, ids).await.0 }
    };
    assert_eq!(arrange(b, [&second, &first]).await, StatusCode::OK, "the album is b's");
    assert_eq!(arrange(a, [&first, &second]).await, StatusCode::FORBIDDEN);
    let (_, a_status) = room_status(&app, &state, a, &ch).await;
    assert_eq!(a_status["enabled"], true);
    assert_eq!(a_status["albumsAgreed"], true);
    let (status, _) = request(
        &app,
        Method::POST,
        "/messages",
        &bearer(&state, a),
        json!({"channel_id":ch,"content":"plaintext after album agreement"}),
    )
    .await;
    assert_ne!(status, StatusCode::OK, "album agreement must not admit plaintext messages");

    // A picture for the album follows the album agreement; the same picture as
    // a chat attachment stays refused, because messages stay encrypted.
    let album_picture = |uid: u64, for_album: bool| {
        let (app, auth, ch) = (app.clone(), bearer(&state, uid), ch.clone());
        async move {
            request(
                &app,
                Method::POST,
                "/upload/resumable/init",
                &auth,
                json!({"fileName":"cat.png","fileSize":4,"mimeType":"image/png","channelId":ch,"forAlbum":for_album}),
            )
            .await
        }
    };
    let (status, started) = album_picture(a, true).await;
    assert_eq!(status, StatusCode::OK, "{started}");
    assert_eq!(album_picture(a, false).await.0, StatusCode::FORBIDDEN);
    let (upload_id, upload_token) = (
        started["uploadId"].as_str().unwrap().to_string(),
        started["uploadToken"].as_str().unwrap().to_string(),
    );
    let (status, body) = raw_request(
        &app,
        Method::PUT,
        &format!("/upload/resumable/chunk?uploadId={upload_id}&offset=0"),
        &bearer(&state, a),
        &[("x-upload-token", upload_token.clone()), ("content-type", "application/octet-stream".into())],
        b"cat!".to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // a withdraws: closed again for both.
    let (status, body) = agree(a, false).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["albumsAgreed"], false);
    assert_eq!(create(b, "after-withdrawal").await.0, StatusCode::FORBIDDEN);
    assert_eq!(arrange(b, [&first, &second]).await, StatusCode::FORBIDDEN, "arranging stores names and captions again");
    // The picture that was under way can no longer be published, and no new one starts.
    let (status, body) = request(
        &app,
        Method::POST,
        "/upload/resumable/complete",
        &bearer(&state, a),
        json!({"uploadId":upload_id,"uploadToken":upload_token}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(album_picture(b, true).await.0, StatusCode::FORBIDDEN);

    // A non-member cannot agree for the room.
    let outsider = user(&state, "album-agree-outsider").await;
    assert_ne!(agree(outsider, true).await.0, StatusCode::OK);
}

/// Clients wrap room keys for the devices the server lists, so a device
/// registered with a bot key would be given them without anyone deciding it.
/// Refusing it changes nothing about a private chat people already have.
#[tokio::test]
async fn bot_key_cannot_register_an_encryption_device() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let room = encrypted_group(&app, &state, "bot-device", &["one", "two"]).await;
    let before = room_status(&app, &state, room.users[0], &room.ch).await;
    let sidecar = || {
        let files = files_containing(dir.path(), &room.devices[0]);
        assert_eq!(files.len(), 1, "one file holds the devices: {files:?}");
        std::fs::read(&files[0]).unwrap()
    };
    let stored = sidecar();

    let bot = user(&state, "device-bot").await;
    let (key, _) = state.bot_registry.create(bot).await.unwrap();
    let bundle = |device: &str| json!({"deviceId":device,"label":"contract","encryptionPublicKey":opaque_key(),"signingPublicKey":opaque_key()});
    let (status, body) =
        request(&app, Method::POST, "/e2ee/devices", &format!("Bot {key}"), bundle("bot-device-one")).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"], "AI accounts cannot register encryption devices", "{body}");
    // The same account with an account token instead of its key.
    let (status, body) =
        request(&app, Method::POST, "/e2ee/devices", &bearer(&state, bot), bundle("bot-device-two")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    assert_eq!(sidecar(), stored, "a refused registration wrote something");

    // The people's chat is as it was, and a person can still add a device.
    assert_eq!(room_status(&app, &state, room.users[0], &room.ch).await, before);
    register_device(&app, &state, room.users[1], &device_id(room.users[1], 2)).await;
}

/// A timeout placed in the chat itself stops its key changes and readable-mode
/// choice like it stops its messages. Taking an own agreement back stays open.
#[tokio::test]
async fn member_timed_out_in_the_chat_cannot_change_how_it_is_encrypted() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let room = encrypted_group(&app, &state, "restricted", &["owner", "timed"]).await;
    let timed = room.users[1];
    let agree = |uid: u64, agree: bool| {
        let (app, auth, ch) = (app.clone(), bearer(&state, uid), room.ch.clone());
        async move { request(&app, Method::POST, &format!("/e2ee/channels/{ch}/albums-agreement"), &auth, json!({"agree": agree})).await.0 }
    };
    assert_eq!(agree(timed, true).await, StatusCode::OK);
    let until = chrono::Utc::now().timestamp() as u64 + 600;
    state.get_blacklist().await.unwrap().restrict_channel(&room.ch, timed as i64, "timeout", Some(until)).await.unwrap();

    let all = room.recipients(&[0, 1]);
    let (status, body) = set_room(&app, &state, room.device(1), &room.ch, 2, &all, true).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "rekey: {body}");
    assert_eq!(room_status(&app, &state, timed, &room.ch).await.1["epoch"], 1);
    assert_eq!(agree(timed, false).await, StatusCode::OK, "taking it back");
    assert_eq!(agree(timed, true).await, StatusCode::FORBIDDEN, "agreeing");
    let (status, body) = set_room(&app, &state, room.device(0), &room.ch, 2, &all, true).await;
    assert_eq!(status, StatusCode::OK, "the others can: {body}");

    // The same for a chat that is not encrypted yet, and for readable mode.
    let ch = "group-restricted-pending";
    state.wdb.create_group(ch, "pending", room.users[0], &room.users).await.unwrap();
    state.get_blacklist().await.unwrap().restrict_channel(ch, timed as i64, "timeout", Some(until)).await.unwrap();
    let (status, body) = set_room(&app, &state, room.device(1), ch, 1, &all, false).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "enable: {body}");
    let path = format!("/e2ee/channels/{ch}/allow-server-readable");
    let (status, body) = request(&app, Method::POST, &path, &bearer(&state, timed), Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "readable mode: {body}");
    let (status, body) = set_room(&app, &state, room.device(0), ch, 1, &all, false).await;
    assert_eq!(status, StatusCode::OK, "the others can: {body}");
}

/// A person's account that became an AI account, with a device from before that.
/// Returns its bot credential.
async fn becomes_ai(state: &AppState, uid: u64) -> String {
    format!("Bot {}", state.bot_registry.create(uid).await.unwrap().0)
}

/// The device an AI account registered before that was refused is still stored. It
/// is not listed, no key is taken for it, and none it was given is handed out.
#[tokio::test]
async fn a_stored_device_of_an_ai_account_gets_no_room_key() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    // Encrypted while all three were people.
    let room = encrypted_group(&app, &state, "old-ai-device", &["one", "two", "helper"]).await;
    let ai = room.users[2];
    let key = becomes_ai(&state, ai).await;

    let (_, seen) = room_status(&app, &state, room.users[0], &room.ch).await;
    assert!(seen["devices"].as_array().unwrap().iter().all(|device| device["userId"] != ai), "{seen}");
    assert_eq!((&seen["aiAccountUserIds"], &seen["missingUserIds"], &seen["needsRekey"]), (&json!([ai]), &json!([]), &json!(true)), "{seen}");

    // The key it holds is good for nothing new: no send before a new one.
    let send = async |sender: usize, epoch: u64| {
        let content = room.envelope(&app, &state, sender, epoch).await;
        request(&app, Method::POST, "/messages", &bearer(&state, room.users[sender]), json!({"channel_id":room.ch,"content":content})).await
    };
    let (status, body) = send(0, 1).await;
    assert_ne!(status, StatusCode::OK, "{body}");
    assert!(body.to_string().contains("device set changed"), "{body}");

    // A client that still wraps for it is refused, and nothing changes.
    let everyone = room.recipients(&[0, 1, 2]);
    assert_eq!(set_room(&app, &state, room.device(0), &room.ch, 2, &everyone, true).await.0, StatusCode::BAD_REQUEST);
    let swapped = room.recipients(&[0, 2]);
    assert_eq!(set_room(&app, &state, room.device(0), &room.ch, 2, &swapped, true).await.0, StatusCode::CONFLICT);
    assert_eq!(room_status(&app, &state, room.users[0], &room.ch).await.1["epoch"], 1);

    // The AI itself: not handed the key of before, and it changes no key.
    let path = format!("/e2ee/channels/{}", room.ch);
    let (status, own) = request(&app, Method::GET, &path, &key, Value::Null).await;
    assert_eq!((status, &own["keyEnvelopes"]), (StatusCode::OK, &json!([])), "{own}");
    let revision = seen["currentMembershipRevision"].clone();
    let wraps: Vec<Value> = room.recipients(&[0, 1]).iter().map(|(uid, device)| wrapped(*uid, device, &room.devices[2])).collect();
    let (status, body) = request(&app, Method::POST, &format!("{path}/rekey"), &key,
        json!({"senderDeviceId":room.devices[2],"epoch":2,"membershipRevision":revision,"envelopes":wraps})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    // The people go on without it.
    let (status, body) = set_room(&app, &state, room.device(0), &room.ch, 2, &room.recipients(&[0, 1]), true).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for sender in [0, 1] {
        let (status, body) = send(sender, 2).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
}

/// A group with an AI account in it can be encrypted. The AI stays a member and is
/// named, gets no key, and cannot post, add files or open albums there.
#[tokio::test]
async fn a_group_with_an_ai_account_is_encrypted_without_it() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let (one, two, ai) = (user(&state, "enc-one").await, user(&state, "enc-two").await, user(&state, "enc-helper").await);
    let key = becomes_ai(&state, ai).await;
    let ch = "group-enc-ai";
    state.wdb.create_group(ch, "enc-ai", one, &[one, two, ai]).await.unwrap();
    let recipients = [(one, device_id(one, 1)), (two, device_id(two, 1))];
    register_device(&app, &state, one, &recipients[0].1).await;

    // A person without a device is waited for in any case.
    let enable = async |to: &[(u64, String)], without: &[u64]| set_room_without(&app, &state, (one, &recipients[0].1), ch, 1, to, false, without).await;
    let (_, seen) = room_status(&app, &state, one, ch).await;
    assert_eq!((&seen["missingUserIds"], &seen["aiAccountUserIds"]), (&json!([two, ai]), &json!([ai])), "{seen}");
    assert_eq!(enable(&recipients[..1], &[ai]).await.0, StatusCode::CONFLICT);
    register_device(&app, &state, two, &recipients[1].1).await;
    // An app that does not know about this goes on waiting, and does not shut the AI
    // out behind everybody's back. Nor does one that was told of another AI.
    assert_eq!(room_status(&app, &state, one, ch).await.1["missingUserIds"], json!([ai]));
    for told in [&[][..], &[two], &[ai, 999]] {
        let (status, body) = enable(&recipients, told).await;
        assert_eq!(status, StatusCode::CONFLICT, "{told:?} {body}");
    }
    assert_eq!(room_status(&app, &state, one, ch).await.1["enabled"], false);
    let (status, body) = enable(&recipients, &[ai]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, seen) = room_status(&app, &state, two, ch).await;
    assert_eq!((&seen["enabled"], &seen["needsRekey"], &seen["aiAccountUserIds"]), (&json!(true), &json!(false), &json!([ai])), "{seen}");
    assert!(seen["memberUserIds"].as_array().unwrap().contains(&json!(ai)), "it stays a member: {seen}");
    let content = envelope(ch, 1, seen["currentMembershipRevision"].as_str().unwrap(), &recipients[1].1);
    let (status, body) = request(&app, Method::POST, "/messages", &bearer(&state, two), json!({"channel_id":ch,"content":content})).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let before = stored(&state, ch).await;
    let (status, body) = request(&app, Method::POST, "/bot/send-message", &key, json!({"channel_id":ch,"content":"hello"})).await;
    assert!(status.is_client_error(), "{status} {body}");
    let opaque = json!({"fileName":format!("e2ee-{}.wabi", uuid::Uuid::new_v4()),"fileSize":4,"mimeType":"application/octet-stream","channelId":ch});
    let (status, body) = request(&app, Method::POST, "/upload/resumable/init", &key, opaque.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(request(&app, Method::POST, "/upload/resumable/init", &bearer(&state, one), opaque).await.0, StatusCode::OK);
    assert_eq!(stored(&state, ch).await, before);

    // Albums are readable for every member, so they stay closed while the AI is here,
    // whoever agrees. The AI does not agree to anything.
    let agree = async |who: &str| request(&app, Method::POST, &format!("/e2ee/channels/{ch}/albums-agreement"), who, json!({"agree":true})).await;
    assert_eq!(agree(&key).await.0, StatusCode::FORBIDDEN);
    for person in [one, two] {
        let (status, body) = agree(&bearer(&state, person)).await;
        assert_eq!((status, &body["albumsAgreed"]), (StatusCode::OK, &json!(false)), "{body}");
    }
    let album = async || request(&app, Method::POST, "/albums", &bearer(&state, one), json!({"scopeType":"dm","scopeId":ch,"name":"trip"})).await;
    let (status, body) = album().await;
    assert!(status == StatusCode::FORBIDDEN && body.to_string().contains("AI account"), "{body}");
    assert_eq!(room_status(&app, &state, one, ch).await.1["albumsAgreed"], false);
    state.wdb.remove_channel_member(ch, ai).await.unwrap();
    let (status, made) = album().await;
    assert_eq!(status, StatusCode::OK, "{made}");

    // An AI that comes in later does not read the albums that are there already.
    state.wdb.add_channel_member(ch, ai, MemberRole::Member).await.unwrap();
    let id = made["album"]["id"].as_str().unwrap();
    for path in [format!("/albums?scopeType=dm&scopeId={ch}"), format!("/albums/{id}"), format!("/albums/{id}/items")] {
        let (status, body) = request(&app, Method::GET, &path, &key, Value::Null).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path} {body}");
        assert_eq!(request(&app, Method::GET, &path, &bearer(&state, two), Value::Null).await.0, StatusCode::OK, "{path}");
    }
    // Nor what people wrote about a picture in one, which has an address of its own.
    let album = state.wdb.create_album("channel", ch, "older", one).await.unwrap();
    let item = state.wdb.add_item(&album, "/uploads/x.png", "x", None, None, None, one).await.unwrap();
    let work = format!("album-{album}-item-{item}");
    state.wdb.add_gallery_feedback(ch, &work, "about the picture", 1.0, 1.0, two).await.unwrap();
    let path = format!("/gallery/{ch}/works/{work}/feedback");
    let (status, body) = request(&app, Method::GET, &path, &bearer(&state, one), Value::Null).await;
    assert!(status == StatusCode::OK && body.to_string().contains("about the picture"), "{body}");
    let (status, body) = request(&app, Method::GET, &path, &key, Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
}

/// One person and an AI: encryption would leave them alone, so the chat waits for the
/// person's own choice, as before. If the others left later, that person can go on.
#[tokio::test]
async fn one_person_with_an_ai_account_is_not_encrypted_by_itself() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = http(&state);
    let (one, ai) = (user(&state, "alone-one").await, user(&state, "alone-helper").await);
    becomes_ai(&state, ai).await;
    let device = device_id(one, 1);
    register_device(&app, &state, one, &device).await;
    let ch = "group-alone-ai";
    state.wdb.create_group(ch, "alone-ai", one, &[one, ai]).await.unwrap();
    let mine = [(one, device.clone())];
    assert_eq!(room_status(&app, &state, one, ch).await.1["missingUserIds"], json!([ai]));
    let (status, body) = set_room_without(&app, &state, (one, &device), ch, 1, &mine, false, &[ai]).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");

    let two = user(&state, "alone-two").await;
    let others = device_id(two, 1);
    register_device(&app, &state, two, &others).await;
    state.wdb.add_channel_member(ch, two, MemberRole::Member).await.unwrap();
    assert_eq!(set_room_without(&app, &state, (one, &device), ch, 1, &[mine[0].clone(), (two, others)], false, &[ai]).await.0, StatusCode::OK);
    state.wdb.remove_channel_member(ch, two).await.unwrap();
    assert_eq!(room_status(&app, &state, one, ch).await.1["missingUserIds"], json!([]));
    let (status, body) = set_room(&app, &state, (one, &device), ch, 2, &mine, true).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}
