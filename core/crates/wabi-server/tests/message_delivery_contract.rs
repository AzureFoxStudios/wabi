//! Real Socket.IO → WabiStore completion → sender/recipient outcome contract.
//! Temporary engines only; no fault injection or account changes on live data.
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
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
    projections::messages::{self, MessagesProjection},
};

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "message-delivery-contract-only".into(),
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

fn router(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

async fn seed(state: &AppState) -> (u64, u64, String) {
    let sender = state
        .wdb
        .create_user("sender", None, "registered-test-hash")
        .await
        .unwrap();
    let recipient = state
        .wdb
        .create_user("recipient", None, "registered-test-hash")
        .await
        .unwrap();
    let channel = state
        .wdb
        .create_channel("Delivery", ChannelKind::Text, sender, false)
        .await
        .unwrap();
    for user in [sender, recipient] {
        state
            .wdb
            .add_channel_member(&channel, user, MemberRole::Member)
            .await
            .unwrap();
    }
    (sender, recipient, channel)
}

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

struct Client {
    app: Router,
    sid: String,
    events: Vec<Value>,
    /// What `init` said about messages that come twice.
    knows_repeats: Value,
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
            knows_repeats: Value::Null,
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
        if !token.is_empty() {
            client.emit("join", json!("test client")).await;
            client.knows_repeats = client.event("init").await["knowsRepeats"].clone();
        }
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
    async fn join_channel(&mut self, channel: &str) {
        self.emit("join-channel", json!(channel)).await;
        assert_eq!(self.event("channel-messages").await["channelId"], channel);
    }
    async fn assert_no_delivery(&mut self) {
        // Read-only socket round trip drains prior events, without a timeout
        // standing in for the sender's correlated application outcome.
        self.emit("get-role-definitions", json!(null)).await;
        self.event("role-definitions-updated").await;
        assert!(
            !self.events.iter().any(|event| matches!(
                event[0].as_str(),
                Some("message" | "message-accepted" | "retry-message-ack")
            )),
            "{:?}",
            self.events
        );
    }
}

struct WebhookProbe {
    url: String,
    received: tokio::sync::mpsc::UnboundedReceiver<Value>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for WebhookProbe {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl WebhookProbe {
    async fn start() -> Self {
        let (sent, received) = tokio::sync::mpsc::unbounded_channel();
        let app = Router::new().route(
            "/",
            axum::routing::post(move |Json(payload): Json<Value>| {
                let sent = sent.clone();
                async move {
                    sent.send(payload).unwrap();
                    StatusCode::NO_CONTENT
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Self {
            url,
            received,
            task,
        }
    }
    async fn next(&mut self) -> Value {
        tokio::time::timeout(Duration::from_secs(3), self.received.recv())
            .await
            .expect("webhook not received")
            .unwrap()
    }
}

/// From here on nothing can be saved, and reading still works.
fn stop_saving(state: &AppState) {
    state.wdb.engine().close();
    assert!(!state.wdb.engine().is_healthy());
}

#[tokio::test]
async fn instance_pause_holds_a_real_socket_message_until_release() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, channel) = seed(&state).await;
    let app = router(&state);
    let mut sender = Client::connect(&app, &token(&state, sender_id)).await;
    let mut recipient = Client::connect(&app, &token(&state, recipient_id)).await;
    recipient.join_channel(&channel).await;
    let before = state.wdb.engine().applied_commit_seq();
    let paused = state.instance_operations.quiesce().await.unwrap();
    // The fixture's Engine.IO transport is outside API middleware, so a 200
    // here demonstrates callback admission rather than an HTTP-only pause.
    sender
        .emit(
            "message",
            json!({
                "channelId":channel, "clientMessageId":"after-pause", "text":"held then committed",
            }),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(3), async {
        while state.instance_operations.waiting_operations() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(state.wdb.engine().applied_commit_seq(), before);
    assert!(state
        .wdb
        .list_messages_typed(&channel, 10)
        .await
        .unwrap()
        .is_empty());
    assert!(state
        .session_messages
        .read()
        .await
        .get(&channel)
        .is_none_or(Vec::is_empty));
    drop(paused);
    let accepted = sender.event("message-accepted").await;
    assert_eq!(accepted["clientMessageId"], "after-pause");
    let id = accepted["messageId"].as_str().unwrap();
    assert_eq!(recipient.event("message").await["message"]["id"], id);
    let messages = state.wdb.list_messages_typed(&channel, 10).await.unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].message_id, id);
    assert_eq!(messages[0].content, "held then committed");
    assert_eq!(state.wdb.engine().applied_commit_seq(), before + 1);
}

#[tokio::test]
async fn committed_text_is_accepted_but_failed_text_and_file_writes_have_no_success_effects() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, channel) = seed(&state).await;
    let mut webhook = WebhookProbe::start().await;
    state
        .wdb
        .upsert_webhook(&channel, "delivery fixture", &webhook.url)
        .await
        .unwrap();
    let app = router(&state);
    let mut sender = Client::connect(&app, &token(&state, sender_id)).await;
    let mut recipient = Client::connect(&app, &token(&state, recipient_id)).await;
    recipient.join_channel(&channel).await;
    sender
        .emit(
            "message",
            json!({"channelId":channel,"clientMessageId":"committed","text":"durable control"}),
        )
        .await;
    let accepted = sender.event("message-accepted").await;
    assert_eq!(accepted["clientMessageId"], "committed");
    let id = accepted["messageId"].as_str().unwrap();
    assert!(id.starts_with("msg_"));
    assert_eq!(
        state
            .wdb
            .get_message_typed(id)
            .await
            .unwrap()
            .unwrap()
            .content,
        "durable control"
    );
    assert_eq!(recipient.event("message").await["message"]["id"], id);
    assert_eq!(
        webhook.next().await["message_id"],
        id,
        "positive control proves webhook delivery is active"
    );
    let cached = state.session_messages.read().await.clone();
    stop_saving(&state);
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    for (nonce, kind) in [("failed-text", "text"), ("failed-file", "file")] {
        sender
            .emit(
                "message",
                json!({"channelId":channel,"clientMessageId":nonce,"text":"must not publish",
            "type":kind,"fileUrl":"/uploads/fixture.txt","fileName":"fixture.txt","fileSize":1}),
            )
            .await;
        let (event, error) = sender
            .event_one_of(&["message-error", "message-accepted"])
            .await;
        assert_eq!(
            event, "message-error",
            "failed persistence must never be accepted"
        );
        assert_eq!(
            error,
            json!({
                "channelId":channel,"clientMessageId":nonce,"code":"persistence_unconfirmed","outcome":"unknown",
                "error":"Delivery could not be confirmed. Check history before sending again."
            }),
            "wire errors are correlated and never expose database internals"
        );
        sender.assert_no_delivery().await;
        recipient.assert_no_delivery().await;
        assert_eq!(*state.session_messages.read().await, cached);
        assert_eq!(
            state
                .wdb
                .list_messages_typed(&channel, 100)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            watermark
        );
    }
    // The only negative network observation is bounded, with an actual HTTP
    // positive control above. No external destination or timing sleep is used.
    assert!(
        tokio::time::timeout(Duration::from_millis(200), webhook.received.recv())
            .await
            .is_err(),
        "a rejected/unknown send must not trigger a webhook"
    );
}

fn database_files(data: &Path) -> Vec<PathBuf> {
    let folder = data.join("wabidb");
    let mut files: Vec<_> = std::fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().path()).collect();
    files.retain(|path| path.file_name().is_some_and(|name| name.to_string_lossy().starts_with("wabi.sqlite3")));
    files.sort();
    assert!(!files.is_empty());
    files
}

/// The messages of a busy room share a save. Nobody may notice: every open app gets each
/// of them once and in the stored order, also one that opens the room in the middle.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_busy_room_shows_everybody_the_stored_order() {
    use wabi_server::channel_access::{message_turn_beside_others, publication_gate};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, channel) = seed(&state).await;
    let app = router(&state);
    let mut reader = Client::connect(&app, &token(&state, recipient_id)).await;
    reader.join_channel(&channel).await;
    let mut late = Client::connect(&app, &token(&state, recipient_id)).await;
    let mut senders = Vec::new();
    for _ in 0..4 {
        senders.push(Client::connect(&app, &token(&state, sender_id)).await);
    }
    let send = |numbers: std::ops::Range<usize>| {
        futures::future::join_all(numbers.map(|n| {
            let text = format!("message {n}");
            senders[n % 4].emit("message", json!({"channelId": channel, "text": text, "clientMessageId": text}))
        }))
    };

    let slow_disk = state.wdb.engine().hold_changes().await;
    send(0..20).await;
    let gate = publication_gate(&state, &channel);
    socket_connect::within_connect_deadline(async {
        while gate.try_write().is_ok() {
            tokio::task::yield_now().await;
        }
        // One of them is waiting for the disk, and the next one does not wait for it.
        drop(message_turn_beside_others(&state, &channel).await);
    })
    .await;
    late.emit("join-channel", json!(channel)).await;
    send(20..40).await;
    assert!(state.wdb.list_messages_typed(&channel, 100).await.unwrap().is_empty());
    drop(slow_disk);

    let mut seen = Vec::new();
    while seen.len() < 40 {
        seen.push(reader.event("message").await["message"]["id"].clone());
    }
    let mut seen_late: Vec<Value> = late.event("channel-messages").await["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["id"].clone())
        .collect();
    while seen_late.len() < 40 {
        seen_late.push(late.event("message").await["message"]["id"].clone());
    }
    let stored = state.wdb.list_messages_typed(&channel, 100).await.unwrap();
    let ids: Vec<Value> = stored.iter().map(|message| json!(message.message_id)).collect();
    assert_eq!(ids.len(), 40);
    assert_eq!(seen, ids, "who had the room open");
    assert_eq!(seen_late, ids, "who opened it in the middle");
    assert!(stored.is_sorted_by_key(|message| message.created_at_micros));
    reader.assert_no_delivery().await;
    late.assert_no_delivery().await;
}

/// A message is stored a moment before the room is told of it. Who reacts to it in that
/// moment is told of after it: an app drops a reaction to a message it does not have.
#[tokio::test]
async fn a_reaction_is_told_after_its_message() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, channel) = seed(&state).await;
    let app = router(&state);
    let mut sender = Client::connect(&app, &token(&state, sender_id)).await;
    let mut recipient = Client::connect(&app, &token(&state, recipient_id)).await;
    recipient.join_channel(&channel).await;

    // One before it is still on its way to the room.
    let earlier = wabi_server::channel_access::message_turn_beside_others(&state, &channel).await.handed_over();
    sender.emit("message", json!({"channelId":channel,"clientMessageId":"1","text":"hello"})).await;
    let id = sender.event("message-accepted").await["messageId"].as_str().unwrap().to_owned();
    let reaction = json!({"channelId":channel,"messageId":id,"emojiId":"1F44D"});
    sender.emit("add-emoji-reaction", reaction.clone()).await;
    socket_connect::within_connect_deadline(async {
        while state.wdb.list_reactions(&id).await.unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await;
    recipient.assert_no_delivery().await;
    drop(earlier);
    let news = ["message", "emoji-reaction-added", "emoji-reaction-removed"];
    assert_eq!(recipient.event_one_of(&news).await.0, "message");
    assert_eq!(recipient.event_one_of(&news).await.0, "emoji-reaction-added");
    sender.emit("remove-emoji-reaction", reaction).await;
    assert_eq!(recipient.event_one_of(&news).await.0, "emoji-reaction-removed");
}

/// The list of reports cannot be saved just now. The message is stored, so the room gets it,
/// and nobody hears that they should send it again.
#[cfg(unix)]
#[tokio::test]
async fn a_marked_message_reaches_the_room_when_its_report_cannot_be_saved() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("server_center.json"),
        json!({"safety": {"enabled": true, "defaultFlagChannelId": null, "rules": [
            {"id":"flagged","enabled":true,"name":"flagged","pattern":"flagword","match":"contains",
             "caseSensitive":false,"action":"flag","timeoutMinutes":null,"reason":null}
        ]}})
        .to_string(),
    )
    .unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, channel) = seed(&state).await;
    let app = router(&state);
    let mut sender = Client::connect(&app, &token(&state, sender_id)).await;
    let mut recipient = Client::connect(&app, &token(&state, recipient_id)).await;
    sender.join_channel(&channel).await;
    recipient.join_channel(&channel).await;

    let nothing_new_in_it = |yes: bool| {
        let mode = if yes { 0o555 } else { 0o755 };
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(mode)).unwrap();
    };
    nothing_new_in_it(true);
    sender.emit("message", json!({"channelId":channel,"clientMessageId":"1","text":"a flagword"})).await;
    let (said, sent) = sender.event_one_of(&["message-accepted", "message-error"]).await;
    assert_eq!(said, "message-accepted", "{sent}");
    assert_eq!(recipient.event("message").await["message"]["id"], sent["messageId"]);
    let edit = json!({"channelId":channel,"messageId":sent["messageId"],"newText":"another flagword"});
    sender.emit("edit-message", edit).await;
    let (said, answer) = sender.event_one_of(&["message-edited", "edit-error"]).await;
    assert_eq!(said, "message-edited", "{answer}");
    assert_eq!(recipient.event("message-edited").await["newText"], "another flagword");
    nothing_new_in_it(false);
}

#[tokio::test]
async fn live_text_is_accepted_and_broadcast_without_a_durable_write() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, channel) = seed(&state).await;
    state.wdb.set_keep_time(&channel, "live", &[], 1).await.unwrap();
    let app = router(&state);
    let mut sender = Client::connect(&app, &token(&state, sender_id)).await;
    let mut recipient = Client::connect(&app, &token(&state, recipient_id)).await;
    recipient.join_channel(&channel).await;
    let sizes = || database_files(dir.path()).iter().map(|path| std::fs::metadata(path).unwrap().len()).collect::<Vec<_>>();
    let before = sizes();
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    sender
        .emit(
            "message",
            json!({"channelId":channel,"clientMessageId":"live-control","text":"session only"}),
        )
        .await;
    let accepted = sender.event("message-accepted").await;
    assert_eq!(accepted["clientMessageId"], "live-control");
    assert!(accepted["messageId"].as_str().unwrap().starts_with("live_"));
    assert_eq!(
        recipient.event("message").await["message"]["id"],
        accepted["messageId"]
    );
    assert_eq!(
        state.session_messages.read().await[&channel][0]["text"],
        "session only"
    );
    assert!(state
        .wdb
        .list_messages_typed(&channel, 100)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        watermark
    );
    assert_eq!(sizes(), before, "nothing was written for it");
    state.wdb.engine().close();
    for file in database_files(dir.path()) {
        let bytes = std::fs::read(&file).unwrap();
        assert!(!bytes.windows(12).any(|part| part == b"session only"), "it is in {}", file.display());
    }
}

#[tokio::test]
async fn prewrite_validation_auth_access_and_mute_denials_are_correlated_rejections() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member_id, outsider_id, channel) = seed(&state).await;
    let private = state
        .wdb
        .create_channel("Private", ChannelKind::GroupDm, member_id, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&private, member_id, MemberRole::Member)
        .await
        .unwrap();
    let app = router(&state);
    // Anonymous clients fail namespace admission before they can emit
    // an application message; test the real handshake rejection.
    let open = Client::transport(
        &app,
        Method::GET,
        "/socket.io/?EIO=4&transport=polling",
        String::new(),
    )
    .await;
    let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
    let mut anonymous = Client {
        app: app.clone(),
        sid: handshake["sid"].as_str().unwrap().into(),
        events: vec![],
        knows_repeats: Value::Null,
    };
    Client::transport(&app, Method::POST, &anonymous.path(), "40{}".into()).await;
    let denied = anonymous.namespace_answer().await;
    assert!(denied.starts_with("44"), "{denied}");
    assert!(denied.contains("auth-failed: missing token"), "{denied}");
    let mut member = Client::connect(&app, &token(&state, member_id)).await;
    let mut outsider = Client::connect(&app, &token(&state, outsider_id)).await;
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    for (client, target, nonce, code) in
        [(&mut outsider, &private, "access-denied", "access_denied")]
    {
        client
            .emit(
                "message",
                json!({"channelId":target,"clientMessageId":nonce,"text":"denied"}),
            )
            .await;
        let error = client.event("message-error").await;
        assert_eq!(error["channelId"], target.as_str());
        assert_eq!(error["clientMessageId"], nonce);
        assert_eq!(error["outcome"], "rejected");
        assert_eq!(error["code"], code);
        client.assert_no_delivery().await;
    }
    for request in [
        json!({"clientMessageId":"invalid","text":"missing channel"}),
        json!({"channelId":channel,"clientMessageId":"invalid","text":10}),
        json!({"channelId":channel,"clientMessageId":"invalid","text":"   "}),
    ] {
        member.emit("message", request.clone()).await;
        let error = member.event("message-error").await;
        assert_eq!(error["clientMessageId"], "invalid");
        assert_eq!(error["channelId"], request["channelId"]);
        assert_eq!(error["outcome"], "rejected");
        assert_eq!(error["code"], "invalid_request");
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        watermark
    );
    // Exercise the real command-to-projection contract, not a manually
    // injected read model that could hide an unwired moderation handler.
    state
        .wdb
        .mute_user(&channel, member_id, member_id, i64::MAX)
        .await
        .unwrap();
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    assert!(state.wdb.is_user_muted(&channel, member_id).await.unwrap());
    member
        .emit(
            "message",
            json!({"channelId":channel,"clientMessageId":"muted","text":"denied"}),
        )
        .await;
    let error = member.event("message-error").await;
    assert_eq!(error["clientMessageId"], "muted");
    assert_eq!(error["channelId"], channel);
    assert_eq!(error["code"], "muted");
    assert_eq!(error["outcome"], "rejected");
    member.assert_no_delivery().await;
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        watermark
    );
    assert!(state
        .wdb
        .list_messages_typed(&channel, 100)
        .await
        .unwrap()
        .is_empty());
    assert!(state
        .session_messages
        .read()
        .await
        .values()
        .all(Vec::is_empty));
}

/// The room closes for somebody while their message waits for its turn. The refusal names the
/// message, or their app would go on waiting for an answer.
#[tokio::test]
async fn a_message_that_loses_its_room_while_it_waits_is_refused_by_name() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, writer_id, room) = seed(&state).await;
    let mut writer = Client::connect(&router(&state), &token(&state, writer_id)).await;
    let turn = wabi_server::channel_access::message_turn(&state, &room).await;
    writer.emit("message", json!({"channelId": room, "clientMessageId": "waits", "text": "hello"})).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    state.get_blacklist().await.unwrap().restrict_channel(&room, writer_id as i64, "test", None).await.unwrap();
    drop(turn);
    let refusal = writer.event("message-error").await;
    assert_eq!(
        [&refusal["channelId"], &refusal["clientMessageId"], &refusal["code"], &refusal["outcome"]],
        [room.as_str(), "waits", "access_denied", "rejected"]
    );
    writer.assert_no_delivery().await;
    assert!(state.wdb.list_messages_typed(&room, 10).await.unwrap().is_empty());
}

/// "Not found" tells an app that a message is gone, and it lets go of what somebody wanted to
/// change. A lookup that failed must not say that.
#[tokio::test]
async fn a_lookup_that_fails_does_not_say_that_the_message_is_gone() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (writer_id, _, room) = seed(&state).await;
    let mut writer = Client::connect(&router(&state), &token(&state, writer_id)).await;
    writer.emit("message", json!({"channelId": room, "clientMessageId": "c1", "text": "hello"})).await;
    let id = writer.event("message-accepted").await["messageId"].as_str().unwrap().to_string();
    // The same id in a second room, as old data may have it: nobody can say which of them is meant. The server
    // writes no such thing any more, so the row goes past the commands.
    let other = state.wdb.create_channel("Other", ChannelKind::Text, writer_id, false).await.unwrap();
    let mut twin = MessagesProjection::get_message(&state.wdb.engine().projection_state(), &room, &id).unwrap().unwrap();
    twin.channel_id = other.clone();
    twin.encrypted_body_ref = "its twin".into();
    state.wdb.engine().change_tables(move |tables| messages::insert_twin_for_tests(tables, twin)).await.unwrap();
    assert!(state.wdb.get_message_typed(&id).await.is_err());

    for (message, code, error) in [
        ("nowhere", json!(null), "Message not found in channel"),
        (id.as_str(), json!("authorization_unavailable"), "The message could not be looked up. Nothing was changed."),
    ] {
        for (event, refused, more) in [
            ("delete-message", "delete-error", json!({})),
            ("edit-message", "edit-error", json!({"newText": "other words"})),
            ("toggle-pin-message", "pin-error", json!({})),
            ("add-emoji-reaction", "reaction-error", json!({"emojiId": "1F44D"})),
            ("remove-emoji-reaction", "reaction-error", json!({"emojiId": "1F44D"})),
        ] {
            let mut request = more;
            request["channelId"] = json!(room);
            request["messageId"] = json!(message);
            writer.emit(event, request).await;
            let answer = writer.event(refused).await;
            assert_eq!((&answer["messageId"], &answer["code"], &answer["error"]), (&json!(message), &code, &json!(error)), "{event}");
        }
    }
    for (place, text) in [(&room, "hello"), (&other, "its twin")] {
        let there = state.wdb.list_messages_typed(place, 10).await.unwrap();
        assert_eq!(there.iter().map(|message| message.content.as_str()).collect::<Vec<_>>(), [text]);
    }
}

/// Somebody writes before the app is here (frontend/src/lib/firstRoom): over plain requests, and the app goes on with it
/// over its live connection when the page closes in the middle. So the list of messages says what `init` says.
#[tokio::test]
async fn a_message_sent_over_http_is_the_same_one_when_the_app_sends_it_again() {
    async fn ask(app: &Router, token: &str, method: Method, path: &str, body: Value) -> Value {
        let request = Request::builder().method(method).uri(path).header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
        let answer = app.clone().oneshot(request).await.unwrap();
        assert_eq!(answer.status(), StatusCode::OK, "{path}");
        serde_json::from_slice(&axum::body::to_bytes(answer.into_body(), 1 << 20).await.unwrap()).unwrap()
    }
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender, _, channel) = seed(&state).await;
    let (app, token) = (router(&state), token(&state, sender));
    let list = format!("/messages/{channel}");
    let said = ask(&app, &token, Method::GET, &list, Value::Null).await["knows_repeats"].clone();
    assert!(said.as_str().is_some_and(|run| !run.is_empty()), "{said}");

    let name = "optimistic:1-2-3-4";
    let message = json!({"channel_id": channel, "content": "hello", "client_message_id": name});
    let first = ask(&app, &token, Method::POST, "/messages", message.clone()).await;
    assert_eq!(ask(&app, &token, Method::POST, "/messages", message).await["id"], first["id"]);
    let mut client = Client::connect(&app, &token).await;
    assert_eq!(client.knows_repeats, said);
    client.join_channel(&channel).await;
    client.emit("message", json!({"channelId": channel, "text": "hello", "type": "text", "clientMessageId": name})).await;
    assert_eq!(client.event("message-accepted").await["messageId"], first["id"]);
    assert_eq!(ask(&app, &token, Method::GET, &list, Value::Null).await["messages"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn http_send_refuses_a_channel_muted_member_without_writing() {
    async fn post(app: &Router, token: &str, channel: &str, content: &str) -> StatusCode {
        app.clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/messages")
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({"channel_id":channel,"content":content}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap()
            .status()
    }
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, channel) = seed(&state).await;
    let app = router(&state);
    state
        .wdb
        .mute_user(&channel, sender_id, recipient_id, i64::MAX)
        .await
        .unwrap();
    assert!(state.wdb.is_user_muted(&channel, recipient_id).await.unwrap());
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    assert_eq!(
        post(&app, &token(&state, recipient_id), &channel, "still talking").await,
        StatusCode::FORBIDDEN,
        "a channel mute must hold over HTTP as it does over Socket.IO"
    );
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        watermark
    );
    assert!(state
        .wdb
        .list_messages_typed(&channel, 100)
        .await
        .unwrap()
        .is_empty());

    // The live-session buffer is refused too, without a durable write.
    state.wdb.set_keep_time(&channel, "live", &[], 1).await.unwrap();
    assert_eq!(
        post(&app, &token(&state, recipient_id), &channel, "live leak").await,
        StatusCode::FORBIDDEN
    );
    assert!(!state.session_messages.read().await.contains_key(&channel));

    // An unmuted member of the same channel still posts, live and durable.
    assert_eq!(
        post(&app, &token(&state, sender_id), &channel, "live control").await,
        StatusCode::OK
    );
    assert_eq!(
        state.session_messages.read().await[&channel][0]["text"],
        "live control"
    );
    state.wdb.set_keep_time(&channel, "24h", &[], 1).await.unwrap();
    assert_eq!(
        post(&app, &token(&state, sender_id), &channel, "durable control").await,
        StatusCode::OK
    );
    let messages = state.wdb.list_messages_typed(&channel, 100).await.unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].content, "durable control");
    assert_eq!(messages[0].author_user_id, sender_id);
}

#[tokio::test]
async fn edit_holds_to_the_send_paths_mute_and_safety_rules() {
    let dir = tempfile::tempdir().unwrap();
    let rule = |id: &str, pattern: &str, action: &str| {
        json!({"id":id,"enabled":true,"name":id,"pattern":pattern,"match":"contains",
               "caseSensitive":false,"action":action,"timeoutMinutes":null,"reason":null})
    };
    std::fs::write(
        dir.path().join("server_center.json"),
        serde_json::to_vec(&json!({"safety": {"enabled": true, "defaultFlagChannelId": null, "rules": [
            rule("blocked", "forbiddenword", "delete"),
            rule("flagged", "flagword", "flag"),
            rule("timed", "timeoutword", "timeout"),
        ]}}))
        .unwrap(),
    )
    .unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, channel) = seed(&state).await;
    let app = router(&state);
    let mut sender = Client::connect(&app, &token(&state, sender_id)).await;
    let mut recipient = Client::connect(&app, &token(&state, recipient_id)).await;
    sender.join_channel(&channel).await;
    recipient.join_channel(&channel).await;
    sender
        .emit("message", json!({"channelId":channel,"clientMessageId":"s","text":"hello"}))
        .await;
    let sent = sender.event("message-accepted").await["messageId"].as_str().unwrap().to_string();
    recipient
        .emit("message", json!({"channelId":channel,"clientMessageId":"r","text":"mine"}))
        .await;
    let muted_message = recipient.event("message-accepted").await["messageId"]
        .as_str()
        .unwrap()
        .to_string();
    let content = |id: String| {
        let state = state.clone();
        async move { state.wdb.get_message_typed(&id).await.unwrap().unwrap().content }
    };

    // A Delete rule refuses the edit as it refuses the send.
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    sender
        .emit("edit-message", json!({"channelId":channel,"messageId":sent,"newText":"a forbiddenword"}))
        .await;
    let (outcome, error) = sender.event_one_of(&["edit-error", "message-edited"]).await;
    assert_eq!((outcome.as_str(), &error["code"]), ("edit-error", &json!("safety_rule")), "{error}");
    assert_eq!(content(sent.clone()).await, "hello");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), watermark);

    // A Flag rule lets the edit through and records the case.
    sender
        .emit("edit-message", json!({"channelId":channel,"messageId":sent,"newText":"a flagword"}))
        .await;
    sender.event("message-edited").await;
    recipient.event("message-edited").await;
    assert_eq!(content(sent.clone()).await, "a flagword");
    let center: Value = serde_json::from_slice(
        &std::fs::read(dir.path().join("server_center.json")).unwrap(),
    )
    .unwrap();
    assert!(
        center["reports"]
            .as_array()
            .unwrap()
            .iter()
            .any(|report| report["messageId"] == sent.as_str() && report["source"] == "safety_flag"),
        "{center}"
    );

    // A Timeout rule refuses the edit and times the editor out.
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    sender
        .emit("edit-message", json!({"channelId":channel,"messageId":sent,"newText":"timeoutword"}))
        .await;
    let (outcome, error) = sender.event_one_of(&["edit-error", "message-edited"]).await;
    assert_eq!((outcome.as_str(), &error["code"]), ("edit-error", &json!("safety_timeout")), "{error}");
    assert_eq!(content(sent.clone()).await, "a flagword");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), watermark);
    let blacklist = state.get_blacklist().await.unwrap();
    assert!(blacklist
        .is_channel_timed_out(&channel, sender_id as i64)
        .await
        .is_some());

    // A muted member cannot edit an earlier message either.
    state
        .wdb
        .mute_user(&channel, sender_id, recipient_id, i64::MAX)
        .await
        .unwrap();
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    recipient
        .emit("edit-message", json!({"channelId":channel,"messageId":muted_message,"newText":"still talking"}))
        .await;
    let (outcome, error) = recipient.event_one_of(&["edit-error", "message-edited"]).await;
    assert_eq!((outcome.as_str(), &error["code"]), ("edit-error", &json!("muted")), "{error}");
    assert_eq!(error["messageId"], muted_message.as_str());
    assert_eq!(content(muted_message.clone()).await, "mine");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), watermark);
}

#[tokio::test]
async fn an_admin_edit_of_another_members_message_meets_the_safety_rules() {
    let dir = tempfile::tempdir().unwrap();
    let rule = |id: &str, pattern: &str, action: &str| {
        json!({"id":id,"enabled":true,"name":id,"pattern":pattern,"match":"contains",
               "caseSensitive":false,"action":action,"timeoutMinutes":null,"reason":null})
    };
    std::fs::write(
        dir.path().join("server_center.json"),
        serde_json::to_vec(&json!({"safety": {"enabled": true, "defaultFlagChannelId": null, "rules": [
            rule("blocked", "forbiddenword", "delete"),
            rule("timed", "timeoutword", "timeout"),
        ]}}))
        .unwrap(),
    )
    .unwrap();
    let state = server(dir.path()).await;
    let (author_id, admin_id, channel) = seed(&state).await;
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"workspaceId": "default-workspace", "userId": admin_id, "role": "Admin"}),
        )
        .await
        .unwrap();
    assert!(state.is_admin(admin_id as i64).await && !state.is_owner(admin_id as i64).await);
    let app = router(&state);
    let mut author = Client::connect(&app, &token(&state, author_id)).await;
    let mut admin = Client::connect(&app, &token(&state, admin_id)).await;
    author.join_channel(&channel).await;
    admin.join_channel(&channel).await;
    author
        .emit("message", json!({"channelId":channel,"clientMessageId":"a","text":"hello"}))
        .await;
    let sent = author.event("message-accepted").await["messageId"].as_str().unwrap().to_string();
    let content = |id: String| {
        let state = state.clone();
        async move { state.wdb.get_message_typed(&id).await.unwrap().unwrap().content }
    };

    // Staff cannot write rule-blocked text into another member's message.
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();
    admin
        .emit("edit-message", json!({"channelId":channel,"messageId":sent,"newText":"a forbiddenword"}))
        .await;
    let (outcome, error) = admin.event_one_of(&["edit-error", "message-edited"]).await;
    assert_eq!((outcome.as_str(), &error["code"]), ("edit-error", &json!("safety_rule")), "{error}");
    assert_eq!(content(sent.clone()).await, "hello");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), watermark);

    // The owner chose the full rule: only then does a rule time an admin out.
    std::fs::write(dir.path().join("admin_policies.json"), json!({"safety_rules_for_admins": {"mode": "full"}}).to_string()).unwrap();
    admin.emit("message", json!({"channelId":channel,"clientMessageId":"own","text":"my own"})).await;
    let own = admin.event("message-accepted").await["messageId"].as_str().unwrap().to_string();
    // A Timeout falls on the editing admin, never on the message's author.
    admin
        .emit("edit-message", json!({"channelId":channel,"messageId":sent,"newText":"timeoutword"}))
        .await;
    let (outcome, error) = admin.event_one_of(&["edit-error", "message-edited"]).await;
    assert_eq!((outcome.as_str(), &error["code"]), ("edit-error", &json!("safety_timeout")), "{error}");
    assert_eq!(content(sent.clone()).await, "hello");
    let blacklist = state.get_blacklist().await.unwrap();
    assert!(blacklist.is_channel_timed_out(&channel, admin_id as i64).await.is_some());
    assert!(blacklist.is_channel_timed_out(&channel, author_id as i64).await.is_none());

    // A pin is stored, so the timeout stops it too, on their own message as well.
    admin.emit("toggle-pin-message", json!({"channelId":channel,"messageId":own})).await;
    let (outcome, error) = admin.event_one_of(&["pin-error", "message-pinned"]).await;
    assert_eq!((outcome.as_str(), &error["code"]), ("pin-error", &json!("timed_out")), "{error}");
    assert!(!state.wdb.get_message_typed(&own).await.unwrap().unwrap().extras.is_pinned);
}

#[tokio::test]
async fn legacy_persistence_retry_reports_unsupported_without_acknowledging_or_mutating() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, channel) = seed(&state).await;
    let app = router(&state);
    let mut client = Client::connect(&app, &token(&state, member)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    client
        .emit(
            "retry-message",
            json!({"channelId":channel,"messageId":"unknown-original"}),
        )
        .await;
    assert_eq!(
        client.event("retry-message-error").await,
        json!({
            "channelId":channel,"messageId":"unknown-original","code":"unsupported",
            "error":"Persistence retry is unavailable. Check history before sending again."
        })
    );
    client.assert_no_delivery().await;
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        before
    );
    assert!(state
        .session_messages
        .read()
        .await
        .values()
        .all(Vec::is_empty));
}

#[tokio::test]
async fn direct_message_reaches_unopened_recipient_and_history_uses_latest_durable_row() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let sender_id = state
        .wdb
        .create_user("sender", None, "registered-test-hash")
        .await
        .unwrap();
    let recipient_id = state
        .wdb
        .create_user("recipient", None, "registered-test-hash")
        .await
        .unwrap();
    let app = router(&state);
    let mut sender = Client::connect(&app, &token(&state, sender_id)).await;
    let mut recipient = Client::connect(&app, &token(&state, recipient_id)).await;
    sender
        .emit(
            "create-dm",
            json!({"targetUserId": format!("user-{recipient_id}")}),
        )
        .await;
    let created = sender.event("dm-created").await;
    let channel = created["channelId"].as_str().unwrap().to_string();
    assert_eq!(
        recipient.event("dm-channel-added").await["channelId"],
        channel
    );
    assert_eq!(
        state
            .wdb
            .list_channel_members(&channel)
            .await
            .unwrap()
            .len(),
        2
    );

    // Reopening is a success, and sending does not depend on a join-channel
    // round trip on either the desktop or the recipient's phone.
    sender
        .emit(
            "create-dm",
            json!({"targetUserId": format!("user-{recipient_id}")}),
        )
        .await;
    assert_eq!(sender.event("dm-created").await["channelId"], channel);
    // New DMs start encryption-pending. This delivery fixture explicitly
    // selects server-readable messages through the real member API.
    sender.emit("message", json!({"channelId":channel,"clientMessageId":"pending-denial","text":"not yet allowed"})).await;
    let (event, denial) = sender
        .event_one_of(&["message-error", "message-accepted"])
        .await;
    assert_eq!(event, "message-error");
    assert_eq!(denial["code"], "e2ee_required");
    assert!(state
        .wdb
        .list_messages_typed(&channel, 10)
        .await
        .unwrap()
        .is_empty());
    for user in [sender_id, recipient_id] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/e2ee/channels/{channel}/allow-server-readable"))
                    .header("authorization", format!("Bearer {}", token(&state, user)))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let choice: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(choice["serverReadableSelected"], true);
    }
    sender.emit("message", json!({"channelId":channel,"clientMessageId":"dm-first","text":"hello from first device"})).await;
    assert_eq!(
        sender.event("message-accepted").await["clientMessageId"],
        "dm-first"
    );
    assert_eq!(
        recipient.event("message").await["message"]["text"],
        "hello from first device"
    );
    assert_eq!(
        state
            .wdb
            .list_messages_typed(&channel, 10)
            .await
            .unwrap()
            .len(),
        1
    );

    // A second writer can add a durable row while the first is still cached
    // in session memory. limit:1 must return the actual durable tail.
    state
        .wdb
        .send_message(&channel, recipient_id, "newest durable DM", false, &[])
        .await
        .unwrap();
    sender
        .emit(
            "load-history",
            json!({"channelId":channel,"limit":1,"requestId":"dm-preview"}),
        )
        .await;
    let history = sender.event("history-loaded").await;
    assert_eq!(history["requestId"], "dm-preview");
    assert_eq!(history["messages"].as_array().unwrap().len(), 1);
    assert_eq!(history["messages"][0]["text"], "newest durable DM");
    sender.emit("join-channel", json!(channel)).await;
    let joined = sender.event("channel-messages").await;
    assert_eq!(
        joined["messages"].as_array().unwrap().last().unwrap()["text"],
        "newest durable DM"
    );
}

async fn drain_events(client: &mut Client) {
    client.emit("get-role-definitions", json!(null)).await;
    client.event("role-definitions-updated").await;
}

#[tokio::test]
async fn a_channel_banned_dm_participant_receives_no_new_dm_messages() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let sender_id = state
        .wdb
        .create_user("sender", None, "registered-test-hash")
        .await
        .unwrap();
    let banned_id = state
        .wdb
        .create_user("banned", None, "registered-test-hash")
        .await
        .unwrap();
    let app = router(&state);
    let mut sender = Client::connect(&app, &token(&state, sender_id)).await;
    let mut banned = Client::connect(&app, &token(&state, banned_id)).await;
    sender
        .emit("create-dm", json!({"targetUserId": format!("user-{banned_id}")}))
        .await;
    let channel = sender.event("dm-created").await["channelId"]
        .as_str()
        .unwrap()
        .to_string();
    for user in [sender_id, banned_id] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/e2ee/channels/{channel}/allow-server-readable"))
                    .header("authorization", format!("Bearer {}", token(&state, user)))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
    // Before the ban the participant receives the DM on its account room.
    sender.emit("message", json!({"channelId":channel,"clientMessageId":"before-ban","text":"before the ban"})).await;
    assert_eq!(sender.event("message-accepted").await["clientMessageId"], "before-ban");
    assert_eq!(banned.event("message").await["message"]["text"], "before the ban");

    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&channel, banned_id as i64, "safety ban", None)
        .await
        .unwrap();
    wabi_server::socketio::evict_channel_user(
        &state.socket_io().unwrap(),
        &state,
        &channel,
        banned_id as i64,
    )
    .await;
    drain_events(&mut sender).await;
    sender.events.clear();
    drain_events(&mut banned).await;
    banned.events.clear();

    sender.emit("message", json!({"channelId":channel,"clientMessageId":"after-ban","text":"private reply"})).await;
    assert_eq!(sender.event("message-accepted").await["clientMessageId"], "after-ban");
    // The unbanned participant still receives its own DM exactly once.
    assert_eq!(sender.event("message").await["message"]["text"], "private reply");
    drain_events(&mut sender).await;
    assert!(
        !sender.events.iter().any(|event| event[0] == "message"),
        "{:?}",
        sender.events
    );
    banned.assert_no_delivery().await;

    // A reconnected socket rejoins its account room and still receives nothing.
    let mut reconnected = Client::connect(&app, &token(&state, banned_id)).await;
    reconnected.events.clear();
    sender.emit("message", json!({"channelId":channel,"clientMessageId":"after-reconnect","text":"second reply"})).await;
    assert_eq!(sender.event("message-accepted").await["clientMessageId"], "after-reconnect");
    assert_eq!(sender.event("message").await["message"]["text"], "second reply");
    reconnected.assert_no_delivery().await;
}

#[tokio::test]
async fn a_channel_banned_group_member_is_not_rung_for_a_group_call() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let caller_id = state
        .wdb
        .create_user("caller", None, "registered-test-hash")
        .await
        .unwrap();
    let peer_id = state
        .wdb
        .create_user("peer", None, "registered-test-hash")
        .await
        .unwrap();
    let banned_id = state
        .wdb
        .create_user("banned", None, "registered-test-hash")
        .await
        .unwrap();
    let group = state
        .wdb
        .create_channel("Group", ChannelKind::GroupDm, caller_id, false)
        .await
        .unwrap();
    for user in [caller_id, peer_id, banned_id] {
        state
            .wdb
            .add_channel_member(&group, user, MemberRole::Member)
            .await
            .unwrap();
    }
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&group, banned_id as i64, "safety ban", None)
        .await
        .unwrap();
    let app = router(&state);
    let mut caller = Client::connect(&app, &token(&state, caller_id)).await;
    let mut peer = Client::connect(&app, &token(&state, peer_id)).await;
    let mut banned = Client::connect(&app, &token(&state, banned_id)).await;
    banned.events.clear();

    caller
        .emit("call-initiate", json!({"channelId":group,"requestId":"start"}))
        .await;
    assert_eq!(caller.event("group-call-started").await["requestId"], "start");
    let ring = peer.event("call-incoming").await;
    assert_eq!(ring["channelId"], group);
    assert_eq!(ring["userId"], format!("user-{caller_id}"));
    drain_events(&mut peer).await;
    assert!(
        !peer.events.iter().any(|event| event[0] == "call-incoming"),
        "{:?}",
        peer.events
    );
    drain_events(&mut banned).await;
    assert!(
        !banned.events.iter().any(|event| event[0] == "call-incoming"),
        "{:?}",
        banned.events
    );
}

#[tokio::test]
async fn a_member_channel_banned_during_a_group_call_is_removed_from_it() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let mut ids = Vec::new();
    for name in ["alpha", "bravo", "charlie", "delta"] {
        ids.push(
            state
                .wdb
                .create_user(name, None, "registered-test-hash")
                .await
                .unwrap(),
        );
    }
    let (a, b, c, d) = (ids[0], ids[1], ids[2], ids[3]);
    let group = state
        .wdb
        .create_channel("Group", ChannelKind::GroupDm, a, false)
        .await
        .unwrap();
    for user in [a, b, c, d] {
        state
            .wdb
            .add_channel_member(&group, user, MemberRole::Member)
            .await
            .unwrap();
    }
    let app = router(&state);
    let mut ca = Client::connect(&app, &token(&state, a)).await;
    let mut cb = Client::connect(&app, &token(&state, b)).await;
    let mut cc = Client::connect(&app, &token(&state, c)).await;
    let mut cd = Client::connect(&app, &token(&state, d)).await;

    ca.emit("call-initiate", json!({"channelId":group,"requestId":"start"}))
        .await;
    assert_eq!(ca.event("group-call-started").await["requestId"], "start");
    cb.event("call-incoming").await;
    cc.event("call-incoming").await;
    cb.emit("call-answer", json!({"channelId":group})).await;
    cb.event("group-call-admitted").await;
    cc.emit("call-answer", json!({"channelId":group})).await;
    cc.event("group-call-admitted").await;
    for client in [&mut ca, &mut cb, &mut cc, &mut cd] {
        drain_events(client).await;
        client.events.clear();
    }

    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&group, c as i64, "safety ban", None)
        .await
        .unwrap();
    let io = state.socket_io().unwrap();
    wabi_server::socketio::evict_channel_user(&io, &state, &group, c as i64).await;

    // The remaining participants are told the banned account left the call.
    for client in [&mut ca, &mut cb] {
        let left = client.event("group-call-participant-left").await;
        assert_eq!(left["channelId"], group);
        assert_eq!(left["stableUserId"], format!("user-{c}"));
    }

    // A later joiner is announced to the remaining participants only.
    cc.events.clear();
    cd.emit("call-answer", json!({"channelId":group})).await;
    cd.event("group-call-admitted").await;
    let joined = ca.event("group-call-participant-joined").await;
    assert_eq!(joined["stableUserId"], format!("user-{d}"));
    assert_eq!(
        cb.event("group-call-participant-joined").await["stableUserId"],
        format!("user-{d}")
    );
    drain_events(&mut cc).await;
    assert!(
        !cc.events
            .iter()
            .any(|event| event[0] == "group-call-participant-joined"),
        "a channel-banned account must not be told who joins the call: {:?}",
        cc.events
    );
}

/// Register one device for `user`.
async fn register_push_device(state: &wabi_server::state::AppState, user: u64) {
    state
        .push_store
        .upsert(
            wabi_server::push_store::PushSubscriptionRecord {
                user_id: user as i64,
                device_id: format!("device-{user}"),
                endpoint: format!("https://push.invalid/{user}"),
                p256dh: "fixture".into(),
                auth: "fixture".into(),
                platform: "web".into(),
                user_agent: None,
                updated_at_ms: 1,
                session_jti: "fixture".into(),
                session_iat: 1,
            },
            4,
        )
        .await
        .unwrap();
}

/// Register one device for `user` and switch message push on for `channel`.
async fn wants_channel_push(state: &wabi_server::state::AppState, user: u64, channel: &str) {
    register_push_device(state, user).await;
    state
        .push_store
        .set_push_channels(user as i64, [channel.to_string()].into())
        .await
        .unwrap();
}

/// The access check runs per account, so it must run only for accounts a
/// message can wake: in a large channel every send paid for all members.
#[tokio::test]
async fn channel_message_push_considers_only_members_who_switched_it_on() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let mut users = Vec::new();
    for name in ["sender", "wants", "no_choice", "no_device", "other_channel", "outsider"] {
        users.push(
            state
                .wdb
                .create_user(name, None, "registered-test-hash")
                .await
                .unwrap(),
        );
    }
    let [sender, wants, no_choice, no_device, other_channel, outsider] = users[..] else {
        unreachable!()
    };
    let group = state
        .wdb
        .create_channel("Group", ChannelKind::GroupDm, sender, false)
        .await
        .unwrap();
    for user in [sender, wants, no_choice, no_device, other_channel] {
        state
            .wdb
            .add_channel_member(&group, user, MemberRole::Member)
            .await
            .unwrap();
    }
    wants_channel_push(&state, sender, &group).await;
    wants_channel_push(&state, wants, &group).await;
    // Switched on, but not a member: the stored switch alone entitles nobody.
    wants_channel_push(&state, outsider, &group).await;
    register_push_device(&state, no_choice).await;
    state
        .push_store
        .set_push_channels(no_device as i64, [group.clone()].into())
        .await
        .unwrap();
    wants_channel_push(&state, other_channel, "another-channel").await;

    let woken = wabi_server::socketio::push_recipients(&state, &group, sender as i64).await;
    assert_eq!(woken, vec![wants as i64]);
}

/// A real message reaches the push dispatcher for a member who asked for it,
/// and never for one the channel's role gate or a channel ban shuts out, nor
/// for an admin who can open the channel but never joined it.
#[tokio::test]
async fn a_sent_message_wakes_only_opted_in_members_who_can_open_the_channel() {
    use wabi_server::api::push::{woken_recently, PushKind};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let mut users = Vec::new();
    for name in ["owner", "moderator", "plain", "banned", "admin_outside"] {
        users.push(
            state
                .wdb
                .create_user(name, None, "registered-test-hash")
                .await
                .unwrap(),
        );
    }
    let [owner, moderator, plain, banned, admin_outside] = users[..] else {
        unreachable!()
    };
    *state.owner_user_id.write().await = Some(owner as i64);
    for (user, role) in [
        (moderator, "Moderator"),
        (banned, "Moderator"),
        (admin_outside, "Admin"),
    ] {
        state
            .wdb
            .ingest_event(
                "rbac",
                "assign_role",
                &json!({"userId": user, "workspaceId": "default-workspace", "role": role, "assignedBy": owner}),
            )
            .await
            .unwrap();
    }
    assert!(state.is_admin(admin_outside as i64).await);
    let room = state
        .wdb
        .create_channel("Push gate room", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for user in [owner, moderator, plain, banned] {
        state
            .wdb
            .add_channel_member(&room, user, MemberRole::Member)
            .await
            .unwrap();
    }
    for user in [owner, moderator, plain, banned, admin_outside] {
        wants_channel_push(&state, user, &room).await;
    }
    let recipients = |sender: u64| wabi_server::socketio::push_recipients(&state, &room, sender as i64);
    // Control: before the gate and the ban, every opted-in member is chosen.
    let mut open = recipients(owner).await;
    open.sort_unstable();
    assert_eq!(open, vec![moderator as i64, plain as i64, banned as i64]);

    let app = router(&state);
    let gate = Request::put(format!("/server-center/channel-gates/{room}"))
        .header("authorization", format!("Bearer {}", token(&state, owner)))
        .header("content-type", "application/json")
        .body(Body::from(json!({"minRole": "moderator"}).to_string()))
        .unwrap();
    assert_eq!(app.clone().oneshot(gate).await.unwrap().status(), StatusCode::OK);
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&room, banned as i64, "safety ban", None)
        .await
        .unwrap();
    assert_eq!(recipients(owner).await, vec![moderator as i64]);

    let mut client = Client::connect(&app, &token(&state, owner)).await;
    client
        .emit(
            "message",
            json!({"channelId": room, "text": "wake up", "clientMessageId": "push-gate-1"}),
        )
        .await;
    client.event("message-accepted").await;
    let woken = |user: u64| woken_recently(user as i64, PushKind::ChannelMessage, &room);
    for _ in 0..100 {
        if woken(moderator) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(woken(moderator), "the message never reached the push dispatcher");
    for user in [owner, plain, banned, admin_outside] {
        assert!(!woken(user), "account {user} was woken");
    }
    // Within the minimum gap nobody is chosen again, so a burst of messages
    // does not repeat the access checks.
    assert!(recipients(owner).await.is_empty());
}

#[tokio::test]
async fn a_channel_banned_group_member_gets_no_channel_message_push() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let sender_id = state
        .wdb
        .create_user("sender", None, "registered-test-hash")
        .await
        .unwrap();
    let peer_id = state
        .wdb
        .create_user("peer", None, "registered-test-hash")
        .await
        .unwrap();
    let banned_id = state
        .wdb
        .create_user("banned", None, "registered-test-hash")
        .await
        .unwrap();
    let group = state
        .wdb
        .create_channel("Group", ChannelKind::GroupDm, sender_id, false)
        .await
        .unwrap();
    for user in [sender_id, peer_id, banned_id] {
        state
            .wdb
            .add_channel_member(&group, user, MemberRole::Member)
            .await
            .unwrap();
    }

    for user in [sender_id, peer_id, banned_id] {
        wants_channel_push(&state, user, &group).await;
    }

    let before = wabi_server::socketio::push_recipients(&state, &group, sender_id as i64).await;
    assert!(before.contains(&(banned_id as i64)), "{before:?}");
    assert!(before.contains(&(peer_id as i64)), "{before:?}");
    assert!(!before.contains(&(sender_id as i64)), "{before:?}");

    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&group, banned_id as i64, "safety ban", None)
        .await
        .unwrap();

    // The banned member keeps its row but is no longer woken by new messages.
    assert!(state
        .wdb
        .list_channel_members(&group)
        .await
        .unwrap()
        .iter()
        .any(|member| member.user_id == banned_id));
    let after = wabi_server::socketio::push_recipients(&state, &group, sender_id as i64).await;
    assert_eq!(after, vec![peer_id as i64]);
}

#[tokio::test]
async fn direct_message_history_pages_past_one_hundred_and_survives_reconnect() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let sender_id = state
        .wdb
        .create_user("page_sender", None, "registered-test-hash")
        .await
        .unwrap();
    let recipient_id = state
        .wdb
        .create_user("page_recipient", None, "registered-test-hash")
        .await
        .unwrap();
    let app = router(&state);
    let credential = token(&state, sender_id);
    let mut sender = Client::connect(&app, &credential).await;
    sender
        .emit(
            "create-dm",
            json!({"targetUserId": format!("user-{recipient_id}")}),
        )
        .await;
    let channel = sender.event("dm-created").await["channelId"]
        .as_str()
        .unwrap()
        .to_string();
    let mut ids = Vec::new();
    for index in 0..125 {
        ids.push(
            state
                .wdb
                .send_message(&channel, sender_id, &format!("page-{index}"), false, &[])
                .await
                .unwrap(),
        );
    }

    sender
        .emit(
            "load-history",
            json!({"channelId":channel,"limit":100,"requestId":"latest"}),
        )
        .await;
    let latest = sender.event("history-loaded").await;
    let latest_ids: Vec<_> = latest["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(latest["requestId"], "latest");
    assert_eq!(latest_ids.len(), 100);
    assert_eq!(latest["hasMore"], true);
    assert_eq!(latest_ids, ids[25..].to_vec());

    // A fresh phone/desktop connection can resume from a message ID without
    // relying on the original socket's in-memory message cache.
    let mut reconnected = Client::connect(&app, &credential).await;
    reconnected.emit("join-channel", json!(channel)).await;
    let snapshot = reconnected.event("channel-messages").await;
    assert_eq!(snapshot["messages"].as_array().unwrap().len(), 50);
    reconnected
        .emit(
            "load-history",
            json!({
                "channelId":channel,"beforeMessageId":latest_ids[0],"limit":30,"requestId":"older"
            }),
        )
        .await;
    let older = reconnected.event("history-loaded").await;
    let older_ids: Vec<_> = older["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(older["requestId"], "older");
    assert_eq!(older_ids, ids[..25].to_vec());
    assert_eq!(older["hasMore"], false);

    reconnected
        .emit(
            "load-history",
            json!({
                "channelId":channel,"afterMessageId":ids[10],"limit":30,"requestId":"newer"
            }),
        )
        .await;
    let newer = reconnected.event("history-loaded").await;
    let newer_ids: Vec<_> = newer["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(newer_ids, ids[11..41].to_vec());
    assert_eq!(newer["hasMore"], true);
    reconnected
        .emit(
            "load-history",
            json!({
                "channelId":channel,"afterMessageId":ids[124],"limit":30,"requestId":"end"
            }),
        )
        .await;
    let end = reconnected.event("history-loaded").await;
    assert_eq!(end["messages"], json!([]));
    assert_eq!(end["hasMore"], false);

    reconnected.emit("load-history", json!({
        "channelId":channel,"beforeMessageId":"missing-row","limit":30,"requestId":"bad-cursor"
    })).await;
    assert_eq!(
        reconnected.event("history-error").await["requestId"],
        "bad-cursor"
    );
}

#[tokio::test]
async fn group_message_history_pages_past_one_hundred_and_survives_reconnect() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state
        .wdb
        .create_user("group_owner", None, "registered-test-hash")
        .await
        .unwrap();
    let member = state
        .wdb
        .create_user("group_member", None, "registered-test-hash")
        .await
        .unwrap();
    let group = "group-history-pages";
    state
        .wdb
        .create_group(group, "History room", owner, &[owner, member])
        .await
        .unwrap();
    let app = router(&state);
    let credential = token(&state, member);
    let mut client = Client::connect(&app, &credential).await;
    let mut ids = Vec::new();
    for index in 0..125 {
        ids.push(
            state
                .wdb
                .send_message(group, owner, &format!("group-page-{index}"), false, &[])
                .await
                .unwrap(),
        );
    }

    client
        .emit(
            "load-history",
            json!({"channelId":group,"limit":100,"requestId":"latest"}),
        )
        .await;
    let latest = client.event("history-loaded").await;
    let latest_ids: Vec<_> = latest["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(latest["requestId"], "latest");
    assert_eq!(latest_ids, ids[25..].to_vec());
    assert_eq!(latest["hasMore"], true);

    let mut reconnected = Client::connect(&app, &credential).await;
    reconnected.emit("join-channel", json!(group)).await;
    let snapshot = reconnected.event("channel-messages").await;
    assert_eq!(snapshot["messages"].as_array().unwrap().len(), 50);
    reconnected
        .emit(
            "load-history",
            json!({
                "channelId":group,"beforeMessageId":latest_ids[0],"limit":30,"requestId":"older"
            }),
        )
        .await;
    let older = reconnected.event("history-loaded").await;
    let older_ids: Vec<_> = older["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(older_ids, ids[..25].to_vec());
    assert_eq!(older["hasMore"], false);

    reconnected
        .emit(
            "load-history",
            json!({
                "channelId":group,"afterMessageId":ids[100],"limit":30,"requestId":"newer"
            }),
        )
        .await;
    let newer = reconnected.event("history-loaded").await;
    let newer_ids: Vec<_> = newer["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(newer_ids, ids[101..].to_vec());
    assert_eq!(newer["hasMore"], false);

    reconnected.emit("load-history", json!({
        "channelId":group,"beforeMessageId":"missing-row","limit":30,"requestId":"bad-cursor"
    })).await;
    assert_eq!(
        reconnected.event("history-error").await["requestId"],
        "bad-cursor"
    );
}

#[tokio::test]
async fn friend_requests_reach_both_signed_in_sockets_and_remain_visible_to_each_account() {
    async fn friend_api(
        app: &Router,
        method: Method,
        path: &str,
        token: &str,
        body: Value,
    ) -> Value {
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
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let alice = state
        .wdb
        .create_user("friend_alice", None, "registered-test-hash")
        .await
        .unwrap();
    let bob = state
        .wdb
        .create_user("friend_bob", None, "registered-test-hash")
        .await
        .unwrap();
    // A startup reader must not cause the one-time HTTP broadcast handle to
    // be silently discarded. This used to happen with sio.try_write().
    let state_for_reader = state.clone();
    let (reader_ready, reader_started) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        let _guard = state_for_reader.sio.try_read().unwrap();
        reader_ready.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(500));
    });
    reader_started.recv().unwrap();
    let layer = wabi_server::socketio::create_socket_layer(state.clone());
    reader.join().unwrap();
    assert!(
        state.socket_io().is_some(),
        "HTTP handlers need the live Socket.IO handle"
    );
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(layer);
    let alice_token = token(&state, alice);
    let bob_token = token(&state, bob);
    let mut alice_socket = Client::connect(&app, &alice_token).await;
    let mut bob_socket = Client::connect(&app, &bob_token).await;

    friend_api(
        &app,
        Method::POST,
        "/friends/requests",
        &alice_token,
        json!({"user_id": bob}),
    )
    .await;
    assert_eq!(alice_socket.event("friends-updated").await["userId"], alice);
    assert_eq!(bob_socket.event("friends-updated").await["userId"], bob);
    let alice_list = friend_api(&app, Method::GET, "/friends", &alice_token, json!(null)).await;
    let bob_list = friend_api(&app, Method::GET, "/friends", &bob_token, json!(null)).await;
    assert_eq!(alice_list["outgoing"][0]["user_id"], bob);
    assert_eq!(bob_list["incoming"][0]["user_id"], alice);

    let request_id = bob_list["incoming"][0]["id"].as_str().unwrap();
    friend_api(
        &app,
        Method::POST,
        &format!("/friends/requests/{request_id}/accept"),
        &bob_token,
        json!(null),
    )
    .await;
    assert_eq!(alice_socket.event("friends-updated").await["userId"], alice);
    assert_eq!(bob_socket.event("friends-updated").await["userId"], bob);
    let alice_list = friend_api(&app, Method::GET, "/friends", &alice_token, json!(null)).await;
    let bob_list = friend_api(&app, Method::GET, "/friends", &bob_token, json!(null)).await;
    assert_eq!(alice_list["friends"][0]["user_id"], bob);
    assert_eq!(bob_list["friends"][0]["user_id"], alice);
}

#[tokio::test]
async fn a_channel_muted_member_cannot_create_threads_or_react() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, channel) = seed(&state).await;
    let app = router(&state);
    let mut sender = Client::connect(&app, &token(&state, sender_id)).await;
    let mut recipient = Client::connect(&app, &token(&state, recipient_id)).await;
    sender.join_channel(&channel).await;
    recipient.join_channel(&channel).await;
    sender
        .emit("message", json!({"channelId":channel,"clientMessageId":"s","text":"hello"}))
        .await;
    let message = sender.event("message-accepted").await["messageId"].as_str().unwrap().to_string();
    recipient.event("message").await;
    state
        .wdb
        .mute_user(&channel, sender_id, recipient_id, i64::MAX)
        .await
        .unwrap();
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();

    recipient
        .emit("create-thread", json!({"parentChannelId":channel,"name":"still talking"}))
        .await;
    let (outcome, error) = recipient.event_one_of(&["create-thread-error", "thread-created"]).await;
    assert_eq!(outcome, "create-thread-error", "{error}");
    assert!(error["error"].as_str().unwrap().contains("muted"), "{error}");

    recipient
        .emit("add-emoji-reaction", json!({"channelId":channel,"messageId":message,"emojiId":"1F44D"}))
        .await;
    let (outcome, error) = recipient.event_one_of(&["reaction-error", "emoji-reaction-added"]).await;
    assert_eq!(outcome, "reaction-error", "{error}");
    assert_eq!(error["code"], "muted", "{error}");
    assert_eq!(error["messageId"], message.as_str());

    // Nothing was written and nothing reached the room.
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), watermark);
    assert!(state.wdb.list_forum_threads(&channel).await.unwrap().is_empty());
    sender.emit("get-role-definitions", json!(null)).await;
    sender.event("role-definitions-updated").await;
    assert!(
        !sender.events.iter().any(|event| matches!(
            event[0].as_str(),
            Some("thread-created" | "emoji-reaction-added")
        )),
        "{:?}",
        sender.events
    );

    // The unmuted member of the same channel still creates threads and reacts.
    sender
        .emit("create-thread", json!({"parentChannelId":channel,"name":"allowed"}))
        .await;
    let (outcome, created) = sender.event_one_of(&["create-thread-error", "thread-created"]).await;
    assert_eq!(outcome, "thread-created", "{created}");
    sender
        .emit("add-emoji-reaction", json!({"channelId":channel,"messageId":message,"emojiId":"1F44D"}))
        .await;
    let (outcome, added) = sender.event_one_of(&["reaction-error", "emoji-reaction-added"]).await;
    assert_eq!(outcome, "emoji-reaction-added", "{added}");
    assert_eq!(added["userId"], sender_id);
    assert_eq!(state.wdb.list_forum_threads(&channel).await.unwrap().len(), 1);
}

#[tokio::test]
async fn a_channel_muted_member_cannot_post_forum_threads_over_rest() {
    async fn call(app: &Router, method: Method, token: &str, uri: String, body: Value) -> (StatusCode, Value) {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, channel) = seed(&state).await;
    let app = router(&state);
    let muted = token(&state, recipient_id);
    let unmuted = token(&state, sender_id);

    // Before the mute the member starts a thread of their own.
    let (status, own) = call(&app, Method::POST, &muted, format!("/forum/{channel}/threads"), json!({"body":"before"})).await;
    assert_eq!(status, StatusCode::OK, "{own}");
    let own_thread = own["post_id"].as_str().unwrap().to_string();

    state
        .wdb
        .mute_user(&channel, sender_id, recipient_id, i64::MAX)
        .await
        .unwrap();
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();

    let (status, error) = call(&app, Method::POST, &muted, format!("/forum/{channel}/threads"), json!({"body":"x"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{error}");
    assert!(error.to_string().contains("muted"), "{error}");
    let (status, error) = call(
        &app,
        Method::POST,
        &muted,
        format!("/forum/{channel}/threads/{own_thread}/posts"),
        json!({"body":"reply"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{error}");
    let (status, error) = call(
        &app,
        Method::PUT,
        &muted,
        format!("/forum/{channel}/threads/{own_thread}/posts/{own_thread}"),
        json!({"body":"edited while muted"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{error}");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), watermark);
    let threads = state.wdb.list_forum_threads(&channel).await.unwrap();
    assert_eq!(threads.len(), 1);
    assert_eq!(threads[0].body, "before");

    // An unmuted member's identical requests still succeed.
    let (status, created) = call(&app, Method::POST, &unmuted, format!("/forum/{channel}/threads"), json!({"body":"x"})).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let (status, reply) = call(
        &app,
        Method::POST,
        &unmuted,
        format!("/forum/{channel}/threads/{own_thread}/posts"),
        json!({"body":"reply"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{reply}");
}

/// A restart empties the in-memory copy of a room. What people see must come
/// back from storage alone: files, GIF, reply, pin and edited mark.
#[tokio::test]
async fn a_room_loaded_from_storage_shows_what_was_sent() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, _, channel) = seed(&state).await;
    state.claim_ownership(owner as i64, "sender").await.unwrap();
    let app = router(&state);
    let mut client = Client::connect(&app, &token(&state, owner)).await;
    client.join_channel(&channel).await;
    let mut ids = Vec::new();
    for (nonce, message) in [
        ("several", json!({"type": "file", "text": "two files", "files": [
            {"fileUrl": "/uploads/a.png", "fileName": "a.png", "fileSize": 3},
            {"fileUrl": "/uploads/b.txt", "fileName": "b.txt", "fileSize": 4},
        ]})),
        ("one", json!({"type": "file", "text": "Shared: a.png", "fileUrl": "/uploads/a.png", "fileName": "a.png", "fileSize": 3})),
        ("gif", json!({"type": "gif", "text": "", "gifUrl": "https://media.example.com/a.gif"})),
        ("reply", json!({"type": "text", "text": "nice", "replyTo": "msg_parent"})),
    ] {
        let mut command = message;
        command["channelId"] = json!(channel);
        command["clientMessageId"] = json!(nonce);
        client.emit("message", command).await;
        ids.push(client.event("message-accepted").await["messageId"].as_str().unwrap().to_string());
    }
    client.emit("message", json!({"channelId": channel, "clientMessageId": "broken", "type": "file", "text": "lost?", "files": [{"fileName": "a.png"}]})).await;
    assert_eq!(client.event("message-error").await["outcome"], "rejected", "a file that cannot be stored is not dropped in silence");
    client.emit("toggle-pin-message", json!({"channelId": channel, "messageId": ids[0]})).await;
    assert_eq!(client.event("message-pinned").await["isPinned"], true);
    // An edit after the pin keeps the pin and the files.
    client.emit("edit-message", json!({"channelId": channel, "messageId": ids[0], "newText": "two good files"})).await;
    client.event("message-edited").await;

    state.session_messages.write().await.clear();
    client.emit("load-history", json!({"channelId": channel, "limit": 50, "requestId": "stored"})).await;
    let history = client.event("history-loaded").await["messages"].clone();
    client.emit("join-channel", json!(channel)).await;
    let joined = client.event("channel-messages").await["messages"].clone();
    for messages in [&history, &joined] {
        let messages = messages.as_array().unwrap();
        assert_eq!(messages.iter().map(|m| m["id"].as_str().unwrap()).collect::<Vec<_>>(), ids);
        assert_eq!(messages[0]["type"], "file");
        assert_eq!(messages[0]["files"].as_array().unwrap().len(), 2);
        assert_eq!(messages[0]["files"][1]["fileUrl"], "/uploads/b.txt");
        assert_eq!(messages[0]["text"], "two good files");
        assert_eq!(messages[0]["isPinned"], true);
        assert_eq!(messages[0]["isEdited"], true);
        assert_eq!((&messages[1]["type"], &messages[1]["fileUrl"]), (&json!("file"), &json!("/uploads/a.png")));
        assert_eq!(messages[1]["isEdited"], false, "nothing but an edit reads as one");
        assert_eq!((&messages[2]["type"], &messages[2]["gifUrl"]), (&json!("gif"), &json!("https://media.example.com/a.gif")));
        assert_eq!(messages[3]["replyTo"], "msg_parent");
    }

    // A message only storage remembers can be unpinned; a deleted one can be
    // neither pinned nor edited back into view.
    client.emit("toggle-pin-message", json!({"channelId": channel, "messageId": ids[0]})).await;
    assert_eq!(client.event("message-pinned").await["isPinned"], false);
    state.wdb.delete_message(&ids[0], owner).await.unwrap();
    assert_eq!(state.wdb.toggle_message_pin(&ids[0], owner).await.unwrap(), None);
    assert!(state.wdb.edit_message(&ids[0], owner, "back again").await.is_err());
    assert!(state.wdb.list_messages_typed(&channel, 50).await.unwrap().iter().all(|m| m.message_id != ids[0]));
}

/// A new room reaches people who are already signed in, as a bare signal: its
/// name is read from the channel list, where the access rules apply.
#[tokio::test]
async fn a_new_channel_is_announced_to_signed_in_people_without_its_name() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    state.claim_ownership(owner as i64, "sender").await.unwrap();
    let app = router(&state);
    let mut client = Client::connect(&app, &token(&state, member)).await;
    let mut request = Request::post("/channels")
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {}", token(&state, owner)))
        .body(Body::from(json!({"name": "garden plans", "channel_type": "text"}).to_string()))
        .unwrap();
    request.extensions_mut().insert(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 42000))));
    assert_eq!(app.clone().oneshot(request).await.unwrap().status(), StatusCode::OK);
    let created = client.event("channel-created").await;
    assert_eq!(created.as_object().unwrap().keys().collect::<Vec<_>>(), ["channelId"], "{created}");
    assert_eq!(state.wdb.get_channel(created["channelId"].as_str().unwrap()).await.unwrap().unwrap().name, "garden plans");
}

fn guest_token(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("Guest_{uid}"),
            is_guest: true,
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

/// Owner's answer, Guests question 3, held by the server and not by a hidden
/// button: a guest rings no person and starts no group call. Joining a group
/// call that is already running is allowed, and rings nobody either.
#[tokio::test]
async fn a_guest_rings_nobody_but_may_join_a_running_group_call() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("admin_policies.json"),
        r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#,
    )
    .unwrap();
    let state = server(dir.path()).await;
    let (caller_id, idle_id, _) = seed(&state).await;
    let guest_id = state.wdb.create_user("Guest_caller", None, "").await.unwrap();
    let group = state.wdb.create_channel("Trip", ChannelKind::GroupDm, caller_id, false).await.unwrap();
    for user in [caller_id, idle_id, guest_id] {
        state.wdb.add_channel_member(&group, user, MemberRole::Member).await.unwrap();
    }
    let app = router(&state);
    let mut caller = Client::connect(&app, &token(&state, caller_id)).await;
    let mut idle = Client::connect(&app, &token(&state, idle_id)).await;
    let mut guest = Client::connect(&app, &guest_token(&state, guest_id)).await;

    guest.emit("call-initiate", json!({"targetUserId": format!("user-{idle_id}"), "requestId": "person"})).await;
    let refused = guest.event("call-error").await;
    assert_eq!((&refused["code"], &refused["requestId"]), (&json!("guest_cannot_call"), &json!("person")));
    guest.emit("call-initiate", json!({"channelId": group, "requestId": "group"})).await;
    assert_eq!(guest.event("call-error").await["code"], "guest_cannot_call");
    drain_events(&mut idle).await;
    assert!(!idle.events.iter().any(|event| event[0] == "call-incoming"), "{:?}", idle.events);

    // A member's call is unchanged, and the guest may come in.
    caller.emit("call-initiate", json!({"channelId": group, "requestId": "start"})).await;
    assert_eq!(caller.event("group-call-started").await["requestId"], "start");
    assert_eq!(idle.event("call-incoming").await["userId"], format!("user-{caller_id}"));
    guest.emit("call-initiate", json!({"channelId": group, "requestId": "join"})).await;
    assert_eq!(guest.event("group-call-started").await["established"], true);
    drain_events(&mut idle).await;
    assert!(!idle.events.iter().any(|event| event[0] == "call-incoming"), "{:?}", idle.events);
}

/// A room that is switched on wakes its members for forum threads, forum
/// answers and posts by a bot too, never the author and never a member who
/// left the room switched off.
#[tokio::test]
async fn forum_posts_and_bot_messages_wake_members_who_switched_the_room_on() {
    use wabi_server::api::push::{woken_recently, PushKind};
    async fn send(app: &Router, credential: &str, path: &str, body: Value) -> Value {
        let request = Request::post(path)
            .header("authorization", credential)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
        assert_eq!(status, StatusCode::OK, "{path}: {}", String::from_utf8_lossy(&bytes));
        serde_json::from_slice(&bytes).unwrap()
    }
    async fn wait_until_woken(user: u64, channel: &str, what: &str) {
        for _ in 0..100 {
            if woken_recently(user as i64, PushKind::ChannelMessage, channel) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("{what} never reached the push dispatcher");
    }

    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let mut users = Vec::new();
    for name in ["author", "wants", "switched_off", "answers_bot"] {
        users.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
    }
    let [author, wants, switched_off, bot] = users[..] else { unreachable!() };
    *state.owner_user_id.write().await = Some(author as i64);
    let mut rooms = Vec::new();
    for (name, kind) in [("threads", ChannelKind::Forum), ("answers", ChannelKind::Forum), ("chat", ChannelKind::Text)] {
        let room = state.wdb.create_channel(name, kind, author, false).await.unwrap();
        for user in [author, wants, switched_off, bot] {
            state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
        }
        rooms.push(room);
    }
    let [threads, answers, chat] = &rooms[..] else { unreachable!() };
    let app = router(&state);
    let person = format!("Bearer {}", token(&state, author));

    // Written before anybody switched "answers" on, so only the answer below can wake.
    let started = send(&app, &person, &format!("/forum/{answers}/threads"), json!({"title": "Hello", "body": "first"})).await;
    let thread = started["postId"].as_str().or(started["post_id"].as_str()).expect("thread id").to_string();
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    for user in [author, wants] {
        register_push_device(&state, user).await;
        state.push_store.set_push_channels(user as i64, rooms.iter().cloned().collect()).await.unwrap();
    }
    register_push_device(&state, switched_off).await;

    send(&app, &person, &format!("/forum/{threads}/threads"), json!({"title": "New", "body": "text"})).await;
    wait_until_woken(wants, threads, "a new thread").await;
    send(&app, &person, &format!("/forum/{answers}/threads/{thread}/posts"), json!({"body": "answer"})).await;
    wait_until_woken(wants, answers, "an answer in a thread").await;

    let (key, _) = state.bot_registry.create(bot).await.unwrap();
    state.bot_policy.set_unprompted(bot, chat, true).await.unwrap();
    send(&app, &format!("Bot {key}"), "/bot/send-message", json!({"channel_id": chat, "content": "answer by a bot"})).await;
    wait_until_woken(wants, chat, "a message by a bot").await;

    for room in [threads, answers] {
        assert!(!woken_recently(author as i64, PushKind::ChannelMessage, room), "the author was woken");
    }
    for room in &rooms {
        assert!(!woken_recently(switched_off as i64, PushKind::ChannelMessage, room), "a room that is off woke somebody");
    }
}

/// The answer to a message got lost, so the app sends it once more.
#[tokio::test]
async fn a_message_sent_again_is_there_once_whichever_way_it_comes_and_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, recipient_id, room) = seed(&state).await;
    let mut webhook = WebhookProbe::start().await;
    state.wdb.upsert_webhook(&room, "delivery fixture", &webhook.url).await.unwrap();
    let app = router(&state);
    let bearer = token(&state, sender_id);
    let message = |id: &str, text: &str| json!({"channelId": room, "clientMessageId": id, "text": text});
    async fn post(app: &Router, bearer: &str, room: &str, id: Option<&str>, text: &str) -> Value {
        let mut body = json!({"channel_id": room, "content": text});
        if let Some(id) = id { body["client_message_id"] = json!(id); }
        let answer = app.clone().oneshot(Request::builder().method(Method::POST).uri("/messages")
            .header("content-type", "application/json").header("authorization", format!("Bearer {bearer}"))
            .body(Body::from(body.to_string())).unwrap()).await.unwrap();
        assert_eq!(answer.status(), StatusCode::OK);
        serde_json::from_slice(&to_bytes(answer.into_body(), 1024 * 1024).await.unwrap()).unwrap()
    }
    let texts = |state: Arc<AppState>, room: String| async move {
        state.wdb.list_messages_typed(&room, 100).await.unwrap().into_iter().filter(|m| !m.is_deleted).map(|m| m.content).collect::<Vec<_>>()
    };

    let mut sender = Client::connect(&app, &bearer).await;
    let mut recipient = Client::connect(&app, &token(&state, recipient_id)).await;
    recipient.join_channel(&room).await;
    sender.emit("message", message("c1", "hello")).await;
    let first = sender.event("message-accepted").await;
    assert_eq!(recipient.event("message").await["message"]["id"], first["messageId"]);
    assert_eq!(webhook.next().await["message_id"], first["messageId"]);

    // Again over the live connection, and over the other way in: the same receipt, and nobody else hears of it.
    sender.emit("message", message("c1", "hello")).await;
    assert_eq!(sender.event("message-accepted").await, first);
    let over_http = post(&app, &bearer, &room, Some("c1"), "hello").await;
    assert_eq!((&over_http["id"], &over_http["created_at"]), (&first["messageId"], &first["timestamp"]));
    sender.assert_no_delivery().await;
    recipient.assert_no_delivery().await;
    assert!(tokio::time::timeout(Duration::from_millis(200), webhook.received.recv()).await.is_err());

    // Two at the same moment, over both ways in: neither is stored yet when the second is looked at.
    let held = state.retention_policy_lock.write().await;
    let http = tokio::spawn({
        let (app, bearer, room) = (app.clone(), bearer.clone(), room.clone());
        async move { post(&app, &bearer, &room, Some("c2"), "both").await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    sender.emit("message", message("c2", "both")).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(held);
    let (http, one) = (http.await.unwrap(), sender.event("message-accepted").await);
    assert_eq!((&one["messageId"], &one["timestamp"]), (&http["id"], &http["created_at"]));

    // The same words under another name, without a name, and other words under the same name are new messages.
    sender.emit("message", message("c3", "hello")).await;
    assert_ne!(sender.event("message-accepted").await["messageId"], first["messageId"]);
    post(&app, &bearer, &room, None, "nameless").await;
    post(&app, &bearer, &room, None, "nameless").await;
    post(&app, &bearer, &room, Some("c1"), "other words").await;
    // And somebody else's message is never taken for this one.
    recipient.emit("message", message("c1", "hello")).await;
    assert_ne!(recipient.event("message-accepted").await["messageId"], first["messageId"]);
    let all = ["hello", "both", "hello", "nameless", "nameless", "other words", "hello"];
    assert_eq!(texts(state.clone(), room.clone()).await, all);

    // Deleted meanwhile: it stays away, and its writer's app takes it off the screen.
    state.wdb.delete_message(first["messageId"].as_str().unwrap(), sender_id).await.unwrap();
    sender.emit("message", message("c1", "hello")).await;
    assert_eq!(sender.event("message-accepted").await, first);
    assert_eq!(sender.event("message-deleted").await["messageId"], first["messageId"]);
    assert_eq!(texts(state.clone(), room.clone()).await, all[1..]);

    // A timeout since then doesn't turn "it is there" into "not sent".
    let blacklist = state.get_blacklist().await.unwrap();
    blacklist.restrict_channel_by_rule(&room, sender_id as i64, "test", None).await.unwrap();
    sender.emit("message", message("c2", "both")).await;
    assert_eq!(sender.event_one_of(&["message-accepted", "message-error"]).await, ("message-accepted".into(), one.clone()));
    sender.emit("message", message("c4", "new")).await;
    assert_eq!(sender.event_one_of(&["message-accepted", "message-error"]).await.0, "message-error");

    // What is on the disk now, as after the power went.
    let copy = tempfile::tempdir().unwrap();
    assert!(std::process::Command::new("cp").arg("-r").arg(format!("{}/.", dir.path().display())).arg(copy.path()).status().unwrap().success());
    let after = server(copy.path()).await;
    let mut again = Client::connect(&router(&after), &token(&after, sender_id)).await;
    again.emit("message", message("c2", "both")).await;
    assert_eq!(again.event("message-accepted").await, one);
    assert_eq!(texts(after.clone(), room.clone()).await, all[1..]);
}

#[tokio::test]
async fn a_message_sent_again_is_there_once_in_a_room_that_keeps_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, _, room) = seed(&state).await;
    state.wdb.set_keep_time(&room, "live", &[], sender_id).await.unwrap();
    let app = router(&state);
    let mut sender = Client::connect(&app, &token(&state, sender_id)).await;
    sender.join_channel(&room).await;
    // Deleted meanwhile, it stays away here too, although nothing of it is stored.
    let gone = json!({"channelId": room, "clientMessageId": "c0", "text": "never mind"});
    sender.emit("message", gone.clone()).await;
    let deleted = sender.event("message-accepted").await;
    sender.emit("delete-message", json!({"channelId": room, "messageId": deleted["messageId"]})).await;
    // Whoever deletes hears it twice: as the answer, and with everybody in the room.
    for _ in 0..2 { assert_eq!(sender.event("message-deleted").await["messageId"], deleted["messageId"]); }
    sender.emit("message", gone).await;
    assert_eq!(sender.event("message-accepted").await, deleted);
    assert_eq!(sender.event("message-deleted").await["messageId"], deleted["messageId"]);
    assert!(state.session_messages.read().await[&room].is_empty());

    let message = json!({"channelId": room, "clientMessageId": "c1", "text": "only now"});
    sender.emit("message", message.clone()).await;
    let first = sender.event("message-accepted").await;
    assert!(first["messageId"].as_str().unwrap().starts_with("live_"));
    sender.emit("message", message.clone()).await;
    assert_eq!(sender.event("message-accepted").await, first);
    assert_eq!(state.session_messages.read().await[&room].len(), 1);
    // It only made room for a newer one. Its writer must not be told that it was deleted.
    state.live_channel_cap.write().await.insert(room.clone(), 1);
    for (id, text) in [("c2", "newer"), ("c1", "only now"), ("c3", "newest")] {
        sender.emit("message", json!({"channelId": room, "clientMessageId": id, "text": text})).await;
        let (event, answer) = sender.event_one_of(&["message-accepted", "message-deleted"]).await;
        assert_eq!((event.as_str(), &answer["clientMessageId"]), ("message-accepted", &json!(id)));
        if id == "c1" { assert_eq!(answer, first); }
    }
    // The room keeps its messages from now on. This one is still the same.
    state.wdb.set_keep_time(&room, "forever", &[], sender_id).await.unwrap();
    sender.emit("message", message).await;
    assert_eq!(sender.event("message-accepted").await, first);
    assert!(state.wdb.list_messages_typed(&room, 100).await.unwrap().is_empty());
}

/// Files often go out without a word, so the words alone don't say which message it is.
#[tokio::test]
async fn two_files_under_one_name_are_two_messages_and_a_file_sent_again_is_one() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, _, room) = seed(&state).await;
    let mut sender = Client::connect(&router(&state), &token(&state, sender_id)).await;
    let file = |url: &str| json!({"channelId": room, "clientMessageId": "c1", "type": "file", "fileUrl": url, "fileName": "a.png", "fileSize": 3});
    let mut ids = vec![];
    // The last one is the first again, with another signature.
    let signed = |sign: &str| format!("/uploads/a.png?lk=1&le=1&lu=2&lsi=x&li=3&ls={}", sign.repeat(32));
    for url in [signed("0c"), "/uploads/b.png".into(), signed("0d")] {
        sender.emit("message", file(&url)).await;
        ids.push(sender.event("message-accepted").await["messageId"].clone());
    }
    assert_ne!(ids[0], ids[1]);
    assert_eq!(ids[0], ids[2]);
    assert_eq!(state.wdb.list_messages_typed(&room, 100).await.unwrap().len(), 2);
}
