//! Real Socket.IO polling through the production router, with durable WabiDB.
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
    /// Answers what the server asks an answer to, as a page does.
    answers: bool,
}

/// How long [`SocketClient::event`] waits for one named event, across every
/// poll it makes. A GET poll is a long poll: the server holds it until it has
/// a packet, so it lasts as long as the handler that sends the event. Under
/// disk load a durable commit took up to 0.73 s here, and breakout creation
/// makes about fourteen in a row before it answers, so its answer took up to
/// 2.65 s and once more than the 3 s a single request may take. The deadline
/// covers the whole wait, so an event that never comes still fails, here,
/// well inside one 25 s ping interval.
const EVENT_DEADLINE: Duration = Duration::from_secs(10);

impl SocketClient {
    async fn transport(app: &Router, method: Method, path: &str, body: String) -> String {
        tokio::time::timeout(
            Duration::from_secs(3),
            Self::exchange(app, method, path, body),
        )
        .await
        .expect("socket transport timed out")
    }

    /// One request with no time limit of its own; callers bound it.
    async fn exchange(app: &Router, method: Method, path: &str, body: String) -> String {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("content-type", "text/plain;charset=UTF-8")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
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
        Self::namespace_as(app, json!({"token": token})).await
    }

    async fn namespace_as(app: &Router, auth: Value) -> (Self, String) {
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
            answers: false,
        };
        Self::transport(
            app,
            Method::POST,
            &client.path(),
            format!("40{auth}"),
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
        Self::connect_as(app, json!({"token": token})).await
    }

    async fn connect_as(app: &Router, auth: Value) -> Self {
        let (mut client, result) = Self::namespace_as(app, auth).await;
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

    /// Emit and wait for the server's answer to it.
    async fn asked(&mut self, name: &str, payload: Value) -> Value {
        Self::transport(&self.app, Method::POST, &self.path(), format!("427{}", json!([name, payload]))).await;
        self.event("answer 7").await
    }

    async fn event(&mut self, name: &str) -> Value {
        self.event_within(name, EVENT_DEADLINE).await
    }

    /// Wait for `name`, polling as often as needed (at most 20 polls), and
    /// fail if it has not come within `deadline` in total.
    async fn event_within(&mut self, name: &str, deadline: Duration) -> Value {
        self.poll_until(20, deadline, &format!("no {name} event"), |events| {
            let index = events.iter().position(|event| event[0] == name)?;
            Some(events.remove(index)[1].clone())
        })
        .await
    }

    /// The one way this target waits on long polls: checks `found` against
    /// the events received so far, then makes another GET long poll (at most
    /// `polls` of them), answering pings, until `found` returns a value. The
    /// GET has no per-request limit (a handler behind a gate may hold it past
    /// 3 s); `deadline` bounds the whole wait instead. Panics with `missing`
    /// when the polls run out, and with `missing` and the deadline when the
    /// time does.
    async fn poll_until<T>(
        &mut self,
        polls: usize,
        deadline: Duration,
        missing: &str,
        mut found: impl FnMut(&mut Vec<Value>) -> Option<T>,
    ) -> T {
        let wait = async {
            for _ in 0..polls {
                if let Some(value) = found(&mut self.events) {
                    return value;
                }
                let result =
                    Self::exchange(&self.app, Method::GET, &self.path(), String::new()).await;
                for packet in result.split('\u{1e}') {
                    if let Some(event) = packet.strip_prefix("42") {
                        let (asked, event) = event.split_at(event.find('[').unwrap());
                        self.events.push(serde_json::from_str(event).unwrap());
                        if self.answers && !asked.is_empty() {
                            Self::transport(&self.app, Method::POST, &self.path(), format!("43{asked}[true]")).await;
                        }
                    } else if let Some(answer) = packet.strip_prefix("437") {
                        let answer: Value = serde_json::from_str(answer).unwrap();
                        self.events.push(json!(["answer 7", answer[0]]));
                    } else if packet == "2" {
                        Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await;
                    }
                }
            }
            panic!("{missing}");
        };
        tokio::time::timeout(deadline, wait)
            .await
            .unwrap_or_else(|_| panic!("{missing} within {deadline:?}"))
    }

    async fn barrier(&mut self) {
        self.emit("get-role-definitions", json!(null)).await;
        self.event("role-definitions-updated").await;
    }
}

/// Poll bodies captured after the connect POST (and the other orders). The
/// engine's first heartbeat ping races the namespace answer, so the helper
/// must find `40…`/`44…` among the packets rather than read the body whole.
const CAPTURED_CONNECT_POLLS: [(&str, Option<&str>, usize); 7] = [
    ("2", None, 1),
    ("2\u{1e}40{\"sid\":\"Hk2necSSZ2y14WMe\"}", Some("40{\"sid\":\"Hk2necSSZ2y14WMe\"}"), 1),
    ("40{\"sid\":\"MwHwHJK2fRLb2C0K\"}\u{1e}2", Some("40{\"sid\":\"MwHwHJK2fRLb2C0K\"}"), 1),
    ("40{\"sid\":\"nTCfpnGtuV7R0FFK\"}", Some("40{\"sid\":\"nTCfpnGtuV7R0FFK\"}"), 0),
    ("2\u{1e}44{\"message\":\"auth-failed: missing token\"}", Some("44{\"message\":\"auth-failed: missing token\"}"), 1),
    ("44{\"message\":\"auth-failed: missing token\"}\u{1e}2", Some("44{\"message\":\"auth-failed: missing token\"}"), 1),
    (
        "2\u{1e}42[\"emojis-list\",[]]\u{1e}40{\"sid\":\"elvMSjfzV1yeh3A9\"}\u{1e}42[\"user-joined\",{\"id\":1}]",
        Some("40{\"sid\":\"elvMSjfzV1yeh3A9\"}"),
        1,
    ),
];

#[test]
fn connect_poll_is_read_packet_by_packet_in_any_order() {
    for (batch, answer, pings) in CAPTURED_CONNECT_POLLS {
        let mut events = vec![];
        let read = socket_connect::read_connect_batch(batch, &mut events);
        assert_eq!(read.answer.as_deref(), answer, "{batch:?}");
        assert_eq!(read.pings, pings, "{batch:?}");
        let expected_events = batch.split('\u{1e}').filter(|p| p.starts_with("42")).count();
        assert_eq!(events.len(), expected_events, "events lost from {batch:?}");
    }
    let mut events = vec![];
    let read = socket_connect::read_connect_batch(CAPTURED_CONNECT_POLLS[6].0, &mut events);
    assert_eq!(events, vec![json!(["emojis-list", []]), json!(["user-joined", {"id": 1}])]);
    assert_eq!(
        socket_connect::accepted_socket_id(&read.answer.unwrap()).as_deref(),
        Some("elvMSjfzV1yeh3A9")
    );
    assert_eq!(socket_connect::accepted_socket_id("44{\"message\":\"x\"}"), None);
    // A packet that is neither a ping, an event nor the answer is a server fault.
    // An empty body and the Engine.IO close packet `1` are faults too.
    for bad in ["41", "40{\"sid\":\"a\"}\u{1e}44{\"message\":\"x\"}", "6", "1", ""] {
        assert!(
            std::panic::catch_unwind(|| socket_connect::read_connect_batch(bad, &mut vec![])).is_err(),
            "{bad:?} was accepted"
        );
    }
    // An accepted answer whose payload is not JSON is a fault, not a refusal.
    assert!(
        std::panic::catch_unwind(|| socket_connect::accepted_socket_id("40{bad")).is_err(),
        "a malformed 40 answer was accepted"
    );
}

/// A handler that answers slowly (here: held behind the membership gate, as
/// breakout creation's serial durable commits held it under disk load) is
/// still waited for: one long poll may take longer than a single request's
/// limit, as long as the event arrives within the event deadline.
#[tokio::test]
async fn an_event_that_arrives_after_a_slow_handler_is_still_received() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let parent = unique_relay_channel(&state, "slow breakout parent", owner).await;
    state.wdb.add_channel_member(&parent, owner, MemberRole::Member).await.unwrap();
    let app = app(&state);
    let mut client = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;

    let held = state.membership_gate.clone().write_owned().await;
    let stall = Duration::from_secs(4);
    let release = tokio::spawn(async move {
        tokio::time::sleep(stall).await;
        drop(held);
    });
    let started = std::time::Instant::now();
    client
        .emit("create-breakout-rooms", json!({"parentChannelId": parent, "roomCount": 2}))
        .await;
    let rooms = client.event("breakout-rooms-created").await;
    assert!(started.elapsed() >= stall, "the handler was not held: {:?}", started.elapsed());
    assert_eq!(rooms["parentChannelId"], parent);
    release.await.unwrap();
}

/// The hand-written outcome waits (`reorder_outcome`,
/// `own_parent_change_accepted`) poll under the same event deadline: a
/// reorder answer held behind the membership gate for longer than one
/// request's limit is still received.
#[tokio::test]
async fn a_reorder_answer_after_a_slow_handler_is_still_received() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let app = app(&state);
    let mut client = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let stall = Duration::from_secs(4);
    for wait in ["reorder_outcome", "own_parent_change_accepted"] {
        let held = state.membership_gate.clone().write_owned().await;
        let release = tokio::spawn(async move {
            tokio::time::sleep(stall).await;
            drop(held);
        });
        let started = std::time::Instant::now();
        client
            .emit(
                "reorder-channels",
                json!({"channels": [{"id": "no-such-channel", "position": 0, "parentId": null}]}),
            )
            .await;
        match wait {
            "reorder_outcome" => {
                reorder_outcome(&mut client).await;
            }
            _ => {
                own_parent_change_accepted(&mut client, "no-such-channel").await;
            }
        }
        assert!(started.elapsed() >= stall, "{wait}: the handler was not held");
        release.await.unwrap();
    }
}

/// The longer wait does not hide a missing event: a long poll for an event the
/// server never sends fails at the deadline, before any heartbeat (25 s).
#[tokio::test]
async fn an_event_that_never_comes_fails_at_the_deadline() {
    assert!(EVENT_DEADLINE < Duration::from_secs(25));
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let app = app(&state);
    let mut client = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    client.barrier().await;
    let started = std::time::Instant::now();
    let deadline = Duration::from_millis(500);
    let waited = tokio::spawn(async move { client.event_within("never-sent", deadline).await }).await;
    let panic = waited.expect_err("an event the server never sent was received").into_panic();
    let message = panic
        .downcast_ref::<String>()
        .cloned()
        .unwrap_or_else(|| panic.downcast_ref::<&str>().unwrap().to_string());
    assert_eq!(message, "no never-sent event within 500ms");
    assert!(started.elapsed() >= deadline);
    assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
}

/// The wait for the namespace answer is bounded by time as a whole, not only
/// per request and by poll count: a connect that stalls must fail at the
/// deadline, well inside one ping interval (25 s).
#[tokio::test]
async fn a_stalled_connect_answer_fails_at_the_deadline() {
    assert!(socket_connect::CONNECT_ANSWER_DEADLINE < Duration::from_secs(25));
    assert_eq!(socket_connect::within_connect_deadline(async { 7 }).await, 7);
    let started = std::time::Instant::now();
    let stalled = tokio::spawn(socket_connect::within_connect_deadline(
        std::future::pending::<()>(),
    ))
    .await
    .expect_err("a connect answer that never came was accepted");
    assert!(stalled.is_panic());
    let message = stalled.into_panic();
    let message = message
        .downcast_ref::<String>()
        .expect("panic message");
    assert!(message.contains("connect answer took longer than"), "{message}");
    assert!(started.elapsed() < socket_connect::CONNECT_ANSWER_DEADLINE * 2);
}

#[tokio::test]
async fn namespace_admission_rejects_anonymous_scoped_revoked_and_inactive_credentials_but_allows_signed_guests(
) {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let app = app(&state);
    let io = state.socket_io().unwrap();
    let revoked = claims(owner, false);
    state
        .revoke_token_with_exp(revoked.jti.clone(), revoked.exp)
        .await
        .unwrap();
    let mut refresh = claims(owner, false);
    refresh.token_type = "refresh".into();
    let mut stepup = claims(owner, false);
    stepup.stepup = true;
    let mut expired = claims(owner, false);
    expired.exp = chrono::Utc::now().timestamp() - 3600;
    // Profile patches deliberately cannot change account activation. Build
    // an inactive fixture through the existing encoded registration event.
    let engine = state.wdb.engine();
    let mut inactive_record = wabidb::projections::users::decode_record(
        &engine
            .projection_state()
            .get("users", &member.to_be_bytes())
            .unwrap(),
    )
    .unwrap();
    inactive_record.user_id = 0; // Assigned from the registration commit sequence.
    inactive_record.username = "inactive-member".into();
    inactive_record.is_active = false;
    let inactive = engine
        .run_command(wabidb::sequencer::types::CommandCommit {
            caller_user_id: 0,
            caller_device_id: "fixture".into(),
            command_name: "inactive_account_fixture".into(),
            idempotency_key: None,
            room_owner_precondition: None,
            essential: true,
            response_tx: tokio::sync::oneshot::channel().0,
            events: vec![wabidb::sequencer::types::EventToWrite {
                stream_id: "users".into(),
                event_type: "user_registered".into(),
                stream_kind: 6,
                record_kind: wabidb::format::record::RecordKind::Event,
                plaintext: wabidb::projections::users::encode_record(&inactive_record),
            }],
        })
        .await
        .unwrap()
        .commit_seq;
    assert!(
        !state
            .wdb
            .get_user(inactive)
            .await
            .unwrap()
            .unwrap()
            .is_active
    );
    for token in [
        "".into(),
        "invalid".into(),
        jwt(&state, &refresh),
        jwt(&state, &stepup),
        jwt(&state, &revoked),
        jwt(&state, &expired),
        jwt(&state, &claims(inactive, false)),
        jwt(&state, &claims(999_999, false)),
    ] {
        let (_, result) = SocketClient::namespace(&app, &token).await;
        assert!(
            result.starts_with("44"),
            "denied credential joined namespace: {result}"
        );
        assert!(
            io.sockets().is_empty(),
            "rejected connections must not receive namespace fanout"
        );
    }
    state
        .get_blacklist()
        .await
        .unwrap()
        .add_user(member as i64, "contract ban", None)
        .await
        .unwrap();
    let (_, result) = SocketClient::namespace(&app, &jwt(&state, &claims(member, false))).await;
    assert!(result.starts_with("44"));
    assert!(io.sockets().is_empty());
    let mut signed_guest = SocketClient::connect(&app, &jwt(&state, &claims(guest, true))).await;
    signed_guest
        .emit("set-presence", json!({"presence": "away"}))
        .await;
    assert_eq!(
        signed_guest.event("presence-changed").await["dbUserId"],
        guest
    );
    assert_eq!(io.sockets().len(), 1);
}

#[tokio::test]
async fn cached_event_identities_cannot_mutate_after_current_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let mut observer = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut healthy = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    for name in ["permitted", "keep"] {
        state
            .wdb
            .upsert_emote(name, "/uploads/canary", name, "", "custom", "emoji", owner)
            .await
            .unwrap();
    }
    healthy
        .emit("delete-emoji", json!({"name": "permitted"}))
        .await;
    healthy.event("delete-emoji-success").await;
    assert!(!state
        .wdb
        .get_emotes()
        .await
        .unwrap()
        .iter()
        .any(|emote| emote.name == "permitted"));
    healthy
        .emit(
            "update-profile",
            json!({"requestId": "valid-profile", "bio": "keep profile"}),
        )
        .await;
    healthy.event("profile-updated").await;
    healthy
        .emit("set-presence", json!({"presence": "away"}))
        .await;
    assert_eq!(healthy.event("presence-changed").await["status"], "away");
    healthy
        .emit("toggle-reception", json!({"enabled": false}))
        .await;
    assert_eq!(
        healthy.event("toggle-reception-success").await["enabled"],
        false
    );

    let attempts = [
        ("delete-emoji", json!({"name": "keep"})),
        (
            "update-profile",
            json!({"requestId": "revoked-profile", "bio": "forged profile"}),
        ),
        ("set-presence", json!({"presence": "busy"})),
        ("toggle-reception", json!({"enabled": true})),
    ];
    let mut clients = Vec::new();
    for _ in &attempts {
        let credential = claims(owner, false);
        let client = SocketClient::connect(&app, &jwt(&state, &credential)).await;
        clients.push((client, credential));
    }
    observer.barrier().await;
    observer.events.clear();
    let before_seq = state.wdb.engine().projection_state().applied_commit_seq();
    // Publish only the auth view here to exercise each per-event guard itself,
    // independently of the separately tested proactive revocation disconnect.
    for (_, credential) in &clients {
        state
            .revocations
            .write()
            .await
            .jtis
            .insert(credential.jti.clone(), credential.exp as u64);
    }
    for ((mut client, _), (event, payload)) in clients.into_iter().zip(attempts) {
        client.emit(event, payload).await;
        client.event("auth-revoked").await;
    }
    observer.barrier().await;
    assert!(!observer
        .events
        .iter()
        .any(|event| event[0] == "toggle-reception-success"
            || event[0] == "user-updated"
            || (event[0] == "presence-changed" && event[1]["status"] == "busy")));
    assert!(state
        .wdb
        .get_emotes()
        .await
        .unwrap()
        .iter()
        .any(|emote| emote.name == "keep"));
    assert_eq!(
        state
            .wdb
            .get_user(owner)
            .await
            .unwrap()
            .unwrap()
            .bio
            .as_deref(),
        Some("keep profile")
    );
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        before_seq
    );
}

#[tokio::test]
async fn durable_revocation_evicts_idle_receivers_before_return_and_preserves_other_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, guest) = accounts(&state).await;
    let app = app(&state);
    let io = state.socket_io().unwrap();
    let denied = claims(member, false);
    let retained = claims(member, false);
    let guest_claims = claims(guest, true);
    let mut victim = SocketClient::connect(&app, &jwt(&state, &denied)).await;
    let mut sibling = SocketClient::connect(&app, &jwt(&state, &retained)).await;
    let mut guest_socket = SocketClient::connect(&app, &jwt(&state, &guest_claims)).await;
    io.to(format!("user-{member}"))
        .emit("private-canary", &json!({"content": "before denial"}))
        .await
        .unwrap();
    victim.event("private-canary").await;
    sibling.event("private-canary").await;
    state
        .revoke_token_with_exp(denied.jti.clone(), denied.exp)
        .await
        .unwrap();
    assert!(!io
        .sockets()
        .iter()
        .any(|socket| socket.id.to_string() == victim.socket_id));
    victim.event("auth-revoked").await;
    io.to(format!("user-{member}"))
        .emit("private-canary", &json!({"content": "after denial"}))
        .await
        .unwrap();
    assert_eq!(
        sibling.event("private-canary").await["content"],
        "after denial"
    );
    state
        .revoke_user_other_sessions(member as i64, &retained.jti)
        .await
        .unwrap();
    assert!(io
        .sockets()
        .iter()
        .any(|socket| socket.id.to_string() == sibling.socket_id));
    state.revoke_all_tokens().await.unwrap();
    sibling.event("auth-revoked").await;
    guest_socket.event("auth-revoked").await;
    assert!(io.sockets().is_empty());
}

#[tokio::test]
async fn breakout_controls_require_moderation_and_preserve_self_move_and_parent_access() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let parent = state
        .wdb
        .create_channel("parent", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&parent, member, MemberRole::Member)
        .await
        .unwrap();
    let app = app(&state);
    let mut normal = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut moderator = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let before = state.wdb.list_channels(None).await.unwrap().len();
    normal
        .emit(
            "create-breakout-rooms",
            json!({"parentChannelId": parent, "roomCount": 2}),
        )
        .await;
    normal.event("breakout-rooms-error").await;
    assert_eq!(state.wdb.list_channels(None).await.unwrap().len(), before);
    moderator
        .emit(
            "create-breakout-rooms",
            json!({"parentChannelId": parent, "roomCount": 2}),
        )
        .await;
    let rooms = moderator.event("breakout-rooms-created").await;
    let destination = rooms["rooms"][0]["id"].as_str().unwrap();
    assert_eq!(
        state
            .wdb
            .get_channel(destination)
            .await
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some(parent.as_str())
    );
    normal
        .emit("voice-channel-join", json!({"channelId": parent}))
        .await;
    assert_eq!(
        normal.event("voice-channel-admitted").await["channelId"],
        parent
    );
    normal.emit("move-user-to-breakout", json!({"parentChannelId": parent, "targetUserId": format!("user-{owner}"), "toChannelId": destination})).await;
    normal.event("breakout-rooms-error").await;
    normal.emit("move-user-to-breakout", json!({"parentChannelId": parent, "targetUserId": format!("user-{member}"), "toChannelId": destination})).await;
    normal.event("breakout-user-moved").await;
    normal
        .emit("close-breakout-rooms", json!({"parentChannelId": parent}))
        .await;
    normal.event("breakout-rooms-error").await;
    assert!(state.wdb.get_channel(destination).await.unwrap().is_some());
    moderator
        .emit("close-breakout-rooms", json!({"parentChannelId": parent}))
        .await;
    moderator.event("breakout-rooms-closed").await;
    assert!(state.wdb.get_channel(destination).await.unwrap().is_none());
}

#[tokio::test]
async fn breakout_children_inherit_persisted_parent_role_gate_before_admission() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let parent = state
        .wdb
        .create_channel("staff parent", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&parent, member, MemberRole::Member)
        .await
        .unwrap();
    let app = app(&state);
    let owner_token = jwt(&state, &claims(owner, false));
    let response = app
        .clone()
        .oneshot(
            Request::put(format!("/server-center/channel-gates/{parent}"))
                .header("authorization", format!("Bearer {owner_token}"))
                .header("content-type", "application/json")
                .body(Body::from(json!({"minRole": "admin"}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut moderator = SocketClient::connect(&app, &owner_token).await;
    let mut normal = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    moderator
        .emit(
            "create-breakout-rooms",
            json!({"parentChannelId": parent, "roomCount": 1}),
        )
        .await;
    let rooms = moderator.event("breakout-rooms-created").await;
    let child = rooms["rooms"][0]["id"].as_str().unwrap();
    assert_eq!(
        wabi_server::api::server_center::channel_min_role(&state, child)
            .await
            .as_deref(),
        Some("admin")
    );
    assert!(state
        .wdb
        .list_channel_members(child)
        .await
        .unwrap()
        .iter()
        .any(|membership| membership.user_id == member));
    normal
        .emit("voice-channel-join", json!({"channelId": child}))
        .await;
    normal.event("voice-channel-error").await;
    moderator
        .emit("voice-channel-join", json!({"channelId": child}))
        .await;
    assert_eq!(
        moderator.event("voice-channel-admitted").await["channelId"],
        child
    );
}

#[tokio::test]
async fn existing_breakout_applies_later_parent_gate_changes_and_fails_closed_on_missing_parent() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let parent = state
        .wdb
        .create_channel("open parent", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&parent, member, MemberRole::Member)
        .await
        .unwrap();
    let app = app(&state);
    let owner_token = jwt(&state, &claims(owner, false));
    let mut moderator = SocketClient::connect(&app, &owner_token).await;
    let mut normal = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    moderator
        .emit(
            "create-breakout-rooms",
            json!({"parentChannelId": parent, "roomCount": 1}),
        )
        .await;
    let rooms = moderator.event("breakout-rooms-created").await;
    let child = rooms["rooms"][0]["id"].as_str().unwrap();
    normal
        .emit("voice-channel-join", json!({"channelId": child}))
        .await;
    assert_eq!(
        normal.event("voice-channel-admitted").await["channelId"],
        child
    );
    normal
        .emit(
            "join-wabidb-call",
            json!({"sessionId": format!("channel:{child}"), "channelId": child}),
        )
        .await;
    normal.event("wabidb-call-joined").await;
    let io = state.socket_io().unwrap();
    let receiver = io
        .sockets()
        .into_iter()
        .find(|socket| socket.id.to_string() == normal.socket_id)
        .unwrap();
    let media_room = format!("wabidb-call-channel:{child}");
    assert!(receiver
        .rooms()
        .iter()
        .any(|room| room.as_ref() == media_room));
    let response = app
        .clone()
        .oneshot(
            Request::put(format!("/server-center/channel-gates/{parent}"))
                .header("authorization", format!("Bearer {owner_token}"))
                .header("content-type", "application/json")
                .body(Body::from(json!({"minRole": "admin"}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        !receiver
            .rooms()
            .iter()
            .any(|room| room.as_ref() == media_room),
        "idle child receiver must leave media before parent policy update returns"
    );
    normal
        .emit("voice-channel-join", json!({"channelId": child}))
        .await;
    normal.event("voice-channel-error").await;
    state.wdb.delete_channel(&parent, owner).await.unwrap();
    assert!(
        wabi_server::channel_access::require_access(&state, owner as i64, child)
            .await
            .is_err()
    );
}

/// Returns the name of the first reorder outcome (`channels-reordered` or
/// `reorder-channels-error`) delivered to `client`.
async fn reorder_outcome(client: &mut SocketClient) -> String {
    client
        .poll_until(20, EVENT_DEADLINE, "no reorder outcome", |events| {
            let index = events.iter().position(|event| {
                event[0] == "channels-reordered" || event[0] == "reorder-channels-error"
            })?;
            Some(events.remove(index)[0].as_str().unwrap().to_string())
        })
        .await
}

/// Waits for the `channels-reordered` whose first entry is `id` with `parent`,
/// skipping broadcast copies of earlier batches.
async fn reordered(client: &mut SocketClient, id: &str, parent: Value) {
    loop {
        let event = client.event("channels-reordered").await;
        if event["channels"][0]["id"] == id && event["channels"][0]["parentId"] == parent {
            return;
        }
    }
}

#[tokio::test]
async fn moderator_reorder_cannot_change_voice_parent_links_but_still_organizes_categories() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let moderator_id = state
        .wdb
        .create_user("moderator", None, "registered-test-hash")
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId": moderator_id, "workspaceId": "default-workspace",
                "role": "Moderator", "assignedBy": owner}),
        )
        .await
        .unwrap();
    assert!(!state.is_admin(moderator_id as i64).await);
    let parent = state
        .wdb
        .create_channel("parent", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    let loose = state
        .wdb
        .create_channel("loose voice", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    let folder = state
        .wdb
        .create_channel("folder", ChannelKind::Category, owner, false)
        .await
        .unwrap();
    let other_folder = state
        .wdb
        .create_channel("other folder", ChannelKind::Category, owner, false)
        .await
        .unwrap();
    let text = state
        .wdb
        .create_channel("text", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    state
        .wdb
        .update_channel(&text, &json!({"parent_id": folder}), owner)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&parent, member, MemberRole::Member)
        .await
        .unwrap();
    let app = app(&state);
    let owner_token = jwt(&state, &claims(owner, false));
    let mut admin = SocketClient::connect(&app, &owner_token).await;
    admin
        .emit(
            "create-breakout-rooms",
            json!({"parentChannelId": parent, "roomCount": 1}),
        )
        .await;
    let rooms = admin.event("breakout-rooms-created").await;
    let child = rooms["rooms"][0]["id"].as_str().unwrap().to_string();
    state
        .wdb
        .add_channel_member(&child, member, MemberRole::Member)
        .await
        .unwrap();
    let response = app
        .clone()
        .oneshot(
            Request::put(format!("/server-center/channel-gates/{parent}"))
                .header("authorization", format!("Bearer {owner_token}"))
                .header("content-type", "application/json")
                .body(Body::from(json!({"minRole": "admin"}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        wabi_server::channel_access::require_access(&state, member as i64, &child)
            .await
            .is_err()
    );
    let parent_of = |id: String| {
        let state = state.clone();
        async move { state.wdb.get_channel(&id).await.unwrap().unwrap().parent_id }
    };

    let mut moderator =
        SocketClient::connect(&app, &jwt(&state, &claims(moderator_id, false))).await;
    // Detaching a breakout (explicit null and a missing parentId) is refused.
    for entry in [
        json!({"id": child, "position": 0, "parentId": null}),
        json!({"id": child, "position": 0}),
    ] {
        moderator
            .emit(
                "reorder-channels",
                json!({"channels": [{"id": text, "position": 5, "parentId": folder}, entry]}),
            )
            .await;
        assert_eq!(reorder_outcome(&mut moderator).await, "reorder-channels-error");
    }
    // Attaching a voice channel under a voice parent is refused.
    moderator
        .emit(
            "reorder-channels",
            json!({"channels": [{"id": loose, "position": 0, "parentId": parent}]}),
        )
        .await;
    assert_eq!(reorder_outcome(&mut moderator).await, "reorder-channels-error");
    moderator.barrier().await;
    assert!(moderator
        .events
        .iter()
        .all(|event| event[0] != "channels-reordered"));
    assert_eq!(parent_of(child.clone()).await.as_deref(), Some(parent.as_str()));
    assert_eq!(parent_of(loose.clone()).await, None);
    assert_ne!(
        state.wdb.get_channel(&text).await.unwrap().unwrap().position,
        5,
        "a refused batch must write nothing"
    );
    assert!(
        wabi_server::channel_access::require_access(&state, member as i64, &child)
            .await
            .is_err()
    );

    // A room inside one they may not open is not shown to them, so it is not theirs to move.
    moderator
        .emit("reorder-channels", json!({"channels": [{"id": child, "position": 3, "parentId": parent}]}))
        .await;
    assert_eq!(reorder_outcome(&mut moderator).await, "reorder-channels-error");
    let response = app
        .clone()
        .oneshot(
            Request::put(format!("/server-center/channel-gates/{parent}"))
                .header("authorization", format!("Bearer {owner_token}"))
                .header("content-type", "application/json")
                .body(Body::from(json!({"minRole": null}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    state.wdb.add_channel_member(&parent, moderator_id, MemberRole::Member).await.unwrap();

    // Reordering that echoes the current parents, and moving ordinary channels
    // between categories, still works for moderators.
    moderator
        .emit(
            "reorder-channels",
            json!({"channels": [
                {"id": child, "position": 3, "parentId": parent},
                {"id": text, "position": 2, "parentId": folder},
            ]}),
        )
        .await;
    reordered(&mut moderator, &child, json!(parent)).await;
    assert_eq!(state.wdb.get_channel(&text).await.unwrap().unwrap().position, 2);
    assert_eq!(parent_of(child.clone()).await.as_deref(), Some(parent.as_str()));
    moderator
        .emit(
            "reorder-channels",
            json!({"channels": [
                {"id": text, "position": 0, "parentId": other_folder},
                {"id": loose, "position": 1, "parentId": folder},
            ]}),
        )
        .await;
    reordered(&mut moderator, &text, json!(other_folder)).await;
    assert_eq!(parent_of(text.clone()).await.as_deref(), Some(other_folder.as_str()));
    assert_eq!(parent_of(loose.clone()).await.as_deref(), Some(folder.as_str()));

    // An administrator may still change a voice link.
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [{"id": child, "position": 0, "parentId": null}]}),
        )
        .await;
    reordered(&mut admin, &child, Value::Null).await;
    assert_eq!(parent_of(child.clone()).await, None);
}

/// Only the owner and allowed admins mark rooms. A moderator, who may move
/// text rooms, must not open one to AI accounts by moving it out of a human
/// voice room.
#[tokio::test]
async fn moving_a_room_out_of_a_human_voice_room_keeps_it_a_human_space() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let moderator = state.wdb.create_user("moderator", None, "registered-test-hash").await.unwrap();
    let role = json!({"userId": moderator, "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": owner});
    state.wdb.ingest_event("rbac", "assign_role", &role).await.unwrap();
    let mut rooms = Vec::new();
    for (name, kind) in [("voice", ChannelKind::Voice), ("notes", ChannelKind::Text), ("topics", ChannelKind::Text)] {
        rooms.push(state.wdb.create_channel(name, kind, owner, false).await.unwrap());
    }
    let [voice, notes, topics] = &rooms[..] else { unreachable!() };
    for room in [notes, topics] {
        state.wdb.update_channel(room, &json!({"parent_id": voice}), owner).await.unwrap();
    }
    let app = app(&state);
    let marked = app.clone().oneshot(
        Request::put(format!("/server-center/ai-spaces/{voice}"))
            .header("authorization", format!("Bearer {}", jwt(&state, &claims(owner, false))))
            .header("content-type", "application/json")
            .body(Body::from(json!({"mode": "human"}).to_string())).unwrap(),
    ).await.unwrap();
    assert_eq!(marked.status(), StatusCode::OK);
    let closed = |id: String| {
        let state = state.clone();
        async move {
            let channel = state.wdb.get_channel(&id).await.unwrap().unwrap();
            assert_eq!(channel.parent_id, None, "the room was moved");
            wabi_server::ai_spaces::is_human_space(&state, &channel).await
        }
    };

    let mut client = SocketClient::connect(&app, &jwt(&state, &claims(moderator, false))).await;
    client.emit("reorder-channels", json!({"channels": [{"id": notes, "position": 0, "parentId": null}]})).await;
    reordered(&mut client, notes, Value::Null).await;
    assert!(closed(notes.clone()).await);

    // The room settings path keeps it too.
    let mut admin = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    admin.emit("update-channel-settings", json!({"channelId": topics, "settings": {"parentId": null}})).await;
    admin.event("channel-settings-updated").await;
    assert!(closed(topics.clone()).await);
    // Someone who may mark can move a room in. People with it open are told.
    let guest_room = state.wdb.create_channel("lounge", ChannelKind::Text, owner, false).await.unwrap();
    admin.emit("reorder-channels", json!({"channels": [{"id": guest_room, "position": 0, "parentId": voice}]})).await;
    loop {
        let told = client.event("ai-space-updated").await;
        if told["channelId"] == json!(guest_room) { assert_eq!(told["effective"], "human"); break; }
    }

    // The three ways a review got a room open: in and out in one batch, a
    // parent that does not exist, and closing one without being allowed to.
    let extra = state.wdb.create_channel("extra", ChannelKind::Text, owner, false).await.unwrap();
    let inner = state.wdb.create_channel("inner", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.update_channel(&inner, &json!({"parent_id": voice}), owner).await.unwrap();
    for refused in [
        json!([{"id": inner, "position": 1, "parentId": null}, {"id": inner, "position": 1, "parentId": voice}]),
        json!([{"id": extra, "position": 1, "parentId": voice}]),
    ] {
        client.emit("reorder-channels", json!({"channels": refused})).await;
        let error = client.event("reorder-channels-error").await;
        assert!(error["error"].is_string(), "{error}");
    }
    admin.emit("update-channel-settings", json!({"channelId": inner, "settings": {"parentId": "ch_missing"}})).await;
    admin.event("channel-settings-error").await;
    assert_eq!(state.wdb.get_channel(&inner).await.unwrap().unwrap().parent_id.as_deref(), Some(voice.as_str()));
    assert_eq!(state.wdb.get_channel(&extra).await.unwrap().unwrap().parent_id, None);
    let last = wabi_server::ai_spaces::load(dir.path().to_str().unwrap()).unwrap().changes.clone();
    assert_eq!(last.iter().map(|change| change.actor).collect::<Vec<_>>(), [owner as i64, moderator as i64, owner as i64]);

    // A room whose parent is gone (older data) does not stop the owner from
    // ordering the rooms, nor can another room be put where it is.
    let orphan = state.wdb.create_channel("orphan", ChannelKind::Voice, owner, false).await.unwrap();
    state.wdb.update_channel(&orphan, &json!({"parent_id": "ch_missing"}), owner).await.unwrap();
    admin.emit("reorder-channels", json!({"channels": [{"id": extra, "position": 1, "parentId": "ch_missing"}]})).await;
    admin.event("reorder-channels-error").await;
    admin.emit("reorder-channels", json!({"channels": [
        {"id": extra, "position": 7, "parentId": null}, {"id": orphan, "position": 8, "parentId": "ch_missing"},
    ]})).await;
    reordered(&mut admin, &extra, Value::Null).await;
    assert_eq!(state.wdb.get_channel(&orphan).await.unwrap().unwrap().position, 8);
}

#[tokio::test]
async fn voice_parent_policy_rejects_cycles_and_preserves_category_organization() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let first = state
        .wdb
        .create_channel("first", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    let second = state
        .wdb
        .create_channel("second", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    let category = state
        .wdb
        .create_channel("folder", ChannelKind::Category, owner, false)
        .await
        .unwrap();
    for id in [&first, &second] {
        state
            .wdb
            .add_channel_member(id, member, MemberRole::Member)
            .await
            .unwrap();
    }
    state
        .wdb
        .update_channel(&first, &json!({"parent_id": category}), owner)
        .await
        .unwrap();
    assert!(
        wabi_server::channel_access::require_access(&state, member as i64, &first)
            .await
            .is_ok()
    );
    state
        .wdb
        .update_channel(&first, &json!({"parent_id": second}), owner)
        .await
        .unwrap();
    state
        .wdb
        .update_channel(&second, &json!({"parent_id": first}), owner)
        .await
        .unwrap();
    assert!(
        wabi_server::channel_access::require_access(&state, member as i64, &first)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn channel_parent_cycles_are_refused_before_any_write() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let first = state
        .wdb
        .create_channel("first", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    let second = state
        .wdb
        .create_channel("second", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    let x = state
        .wdb
        .create_channel("x", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    let folder = state
        .wdb
        .create_channel("folder", ChannelKind::Category, owner, false)
        .await
        .unwrap();
    let parent_of = |id: String| {
        let state = state.clone();
        async move { state.wdb.get_channel(&id).await.unwrap().unwrap().parent_id }
    };
    let app = app(&state);
    let mut admin = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;

    // Two rooms placed under each other in one batch.
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [
                {"id": first, "position": 0, "parentId": second},
                {"id": second, "position": 1, "parentId": first},
            ]}),
        )
        .await;
    assert_eq!(reorder_outcome(&mut admin).await, "reorder-channels-error");
    // A channel placed inside itself.
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [{"id": x, "position": 7, "parentId": x}]}),
        )
        .await;
    assert_eq!(reorder_outcome(&mut admin).await, "reorder-channels-error");
    admin.barrier().await;
    assert!(
        admin.events.iter().all(|event| event[0] != "channels-reordered"),
        "a refused batch must not be broadcast"
    );
    assert_eq!(parent_of(first.clone()).await, None);
    assert_eq!(parent_of(second.clone()).await, None);
    assert_eq!(parent_of(x.clone()).await, None);
    assert_ne!(
        state.wdb.get_channel(&x).await.unwrap().unwrap().position,
        7,
        "a refused batch must write nothing"
    );

    // One link is allowed; the reverse link through stored state is a loop.
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [{"id": first, "position": 0, "parentId": second}]}),
        )
        .await;
    reordered(&mut admin, &first, json!(second)).await;
    assert_eq!(parent_of(first.clone()).await.as_deref(), Some(second.as_str()));
    // Drop the broadcast copy of the accepted batch.
    admin.barrier().await;
    admin.events.retain(|event| event[0] != "channels-reordered");
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [{"id": second, "position": 1, "parentId": first}]}),
        )
        .await;
    assert_eq!(reorder_outcome(&mut admin).await, "reorder-channels-error");
    assert_eq!(parent_of(second.clone()).await, None);
    admin.barrier().await;
    assert!(admin.events.iter().all(|event| event[0] != "channels-reordered"));

    // The settings path refuses the same loop before writing anything.
    admin
        .emit(
            "update-channel-settings",
            json!({"channelId": second, "settings": {"parentId": first, "name": "renamed"}}),
        )
        .await;
    let refused = admin.event("channel-settings-error").await;
    assert_eq!(refused["channelId"], json!(second));
    admin.barrier().await;
    assert!(admin
        .events
        .iter()
        .all(|event| event[0] != "channel-settings-updated" && event[0] != "channel-updated"));
    let stored = state.wdb.get_channel(&second).await.unwrap().unwrap();
    assert_eq!(stored.parent_id, None);
    assert_eq!(stored.name, "second");
    assert!(state
        .wdb
        .list_channels(None)
        .await
        .unwrap()
        .iter()
        .all(|c| c.parent_id.as_deref() != Some(c.channel_id.as_str())));

    // Moving an ordinary channel into a category and clearing a parent still work.
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [{"id": x, "position": 0, "parentId": folder}]}),
        )
        .await;
    reordered(&mut admin, &x, json!(folder)).await;
    assert_eq!(parent_of(x.clone()).await.as_deref(), Some(folder.as_str()));
    admin
        .emit(
            "update-channel-settings",
            json!({"channelId": first, "settings": {"parentId": null}}),
        )
        .await;
    admin.event("channel-settings-updated").await;
    assert_eq!(parent_of(first.clone()).await, None);
}

#[tokio::test]
async fn a_stored_parent_loop_does_not_block_unrelated_reorders() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let a = state
        .wdb
        .create_channel("a", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    let b = state
        .wdb
        .create_channel("b", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    let c = state
        .wdb
        .create_channel("c", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    // Seed the loop the old code could store, bypassing the handler.
    state.wdb.update_channel(&a, &json!({"parent_id": b}), owner).await.unwrap();
    state.wdb.update_channel(&b, &json!({"parent_id": a}), owner).await.unwrap();
    let app = app(&state);
    let mut admin = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;

    // The sidebar echoes the stored parents of the root rows it only reorders.
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [
                {"id": c, "position": 2, "parentId": null},
                {"id": a, "position": 0, "parentId": b},
                {"id": b, "position": 1, "parentId": a},
            ]}),
        )
        .await;
    reordered(&mut admin, &c, json!(null)).await;
    assert_eq!(state.wdb.get_channel(&c).await.unwrap().unwrap().position, 2);

    // A new link that closes a loop is still refused, even beside echoed rows.
    admin.barrier().await;
    admin.events.retain(|event| event[0] != "channels-reordered");
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [
                {"id": c, "position": 5, "parentId": c},
                {"id": a, "position": 0, "parentId": b},
            ]}),
        )
        .await;
    assert_eq!(reorder_outcome(&mut admin).await, "reorder-channels-error");
    let stored = state.wdb.get_channel(&c).await.unwrap().unwrap();
    assert_eq!(stored.parent_id, None);
    assert_eq!(stored.position, 2);
}

/// Whether the parent change of `id` that `client` sent was accepted: waits
/// for its own answer, skipping broadcast copies of other clients' batches.
async fn own_parent_change_accepted(client: &mut SocketClient, id: &str) -> bool {
    let missing = format!("no answer to the parent change of {id}");
    client
        .poll_until(40, EVENT_DEADLINE, &missing, |events| {
            let (index, accepted) =
                events.iter().enumerate().find_map(|(index, event)| {
                    let outcome = match event[0].as_str() {
                        Some("reorder-channels-error" | "channel-settings-error") => Some(false),
                        Some("channels-reordered") if event[1]["channels"][0]["id"] == id => {
                            Some(true)
                        }
                        Some("channel-settings-updated") if event[1]["channelId"] == id => {
                            Some(true)
                        }
                        _ => None,
                    };
                    outcome.map(|accepted| (index, accepted))
                })?;
            events.remove(index);
            Some(accepted)
        })
        .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_opposing_parent_changes_cannot_store_a_parent_loop() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let app = app(&state);
    let token = jwt(&state, &claims(owner, false));
    let mut one = SocketClient::connect(&app, &token).await;
    let mut two = SocketClient::connect(&app, &token).await;
    for round in 0..20 {
        let a = state
            .wdb
            .create_channel(&format!("a{round}"), ChannelKind::Text, owner, false)
            .await
            .unwrap();
        let b = state
            .wdb
            .create_channel(&format!("b{round}"), ChannelKind::Text, owner, false)
            .await
            .unwrap();
        // Odd rounds race a settings change against a reorder.
        let second = if round % 2 == 0 {
            ("reorder-channels", json!({"channels": [{"id": b, "position": 0, "parentId": a}]}))
        } else {
            ("update-channel-settings", json!({"channelId": b, "settings": {"parentId": a}}))
        };
        tokio::join!(
            one.emit(
                "reorder-channels",
                json!({"channels": [{"id": a, "position": 0, "parentId": b}]}),
            ),
            two.emit(second.0, second.1.clone()),
        );
        let accepted = [
            own_parent_change_accepted(&mut one, &a).await,
            own_parent_change_accepted(&mut two, &b).await,
        ];
        let pa = state.wdb.get_channel(&a).await.unwrap().unwrap().parent_id;
        let pb = state.wdb.get_channel(&b).await.unwrap().unwrap().parent_id;
        assert!(
            !(pa.as_deref() == Some(b.as_str()) && pb.as_deref() == Some(a.as_str())),
            "round {round} stored the loop {a} -> {b} -> {a} ({}, accepted {accepted:?})",
            second.0
        );
        // The second change sees the first and is refused.
        assert_eq!(
            accepted.iter().filter(|accepted| **accepted).count(),
            1,
            "round {round} ({}): {accepted:?}",
            second.0
        );
        one.barrier().await;
        two.barrier().await;
        one.events.clear();
        two.events.clear();
    }
}

/// Owner's answer 25: with nothing saved only accepted friends may send a
/// person direct file offers.
async fn accepted_friends(state: &AppState, one: u64, other: u64) {
    use wabidb::projections::friends::{FriendRelationship, FriendState};
    let row = FriendRelationship::new(one, other, one, FriendState::Friends, chrono::Utc::now().timestamp_micros());
    state.wdb.save_friend_relationship(one, &row).await.unwrap();
}

#[tokio::test]
async fn transfer_signaling_cannot_address_channel_rooms_and_attests_the_sender() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let room = state
        .wdb
        .create_channel("shared", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&room, member, MemberRole::Member)
        .await
        .unwrap();
    accepted_friends(&state, member, owner).await;
    let app = app(&state);
    let sender = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut receiver = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    receiver.emit("join-channel", json!(room)).await;
    receiver.event("channel-messages").await;
    receiver.barrier().await;
    receiver.events.clear();
    for (event, payload) in [
        (
            "p2p-offer",
            json!({"transferId": "forged", "targetId": room, "offer": {"type": "offer"}}),
        ),
        (
            "p2p-answer",
            json!({"transferId": "forged", "targetId": room, "answer": {"type": "answer"}}),
        ),
        (
            "p2p-ice-candidate",
            json!({"transferId": "forged", "targetId": room, "candidate": {}}),
        ),
    ] {
        sender.emit(event, payload).await;
    }
    // Same account-targeted transport is the delivery barrier and positive control.
    sender.emit("p2p-offer", json!({"transferId": "valid", "targetId": format!("user-{owner}"), "senderId": "forged-owner", "offer": {"type": "offer"}})).await;
    let received = receiver.event("p2p-offer").await;
    assert_eq!(received["transferId"], "valid");
    assert_eq!(received["senderId"], format!("user-{member}"));
    receiver.barrier().await;
    assert!(!receiver
        .events
        .iter()
        .any(|event| event[1]["transferId"] == "forged"));
}

/// Every regular file under `root` whose bytes contain `needle`.
fn files_containing(root: &Path, needle: &[u8]) -> Vec<std::path::PathBuf> {
    let mut found = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                pending.push(path);
            } else if kind.is_file() {
                if let Ok(bytes) = std::fs::read(&path) {
                    if bytes.windows(needle.len()).any(|window| window == needle) {
                        found.push(path);
                    }
                }
            }
        }
    }
    found
}

/// Every committed event in the WabiDB log, decoded through the engine's own
/// key registry: `(stream id, event type, payload)`. Segments hold only
/// AES-GCM ciphertext, so a byte scan of them cannot see what an event says;
/// this reads what the server actually stored. A record that does not
/// decrypt fails the test rather than being skipped.
async fn decoded_events(state: &AppState) -> Vec<(String, String, Vec<u8>)> {
    use wabidb::{
        crypto::aes_gcm_record::decrypt_record, sequencer::types::ReplayEnvelope,
        stream_log::segment_reader::SegmentReader,
    };
    let engine = state.wdb.engine();
    let streams = engine.data_dir().join("streams");
    let mut decoded = Vec::new();
    let mut segments = 0;
    for kind in std::fs::read_dir(&streams).unwrap().flatten() {
        let Ok(stream_dirs) = std::fs::read_dir(kind.path()) else { continue };
        for stream_dir in stream_dirs.flatten() {
            let dir_name = stream_dir.file_name().to_string_lossy().into_owned();
            let candidates = wabidb::sequencer::stream_id_candidates(&dir_name);
            let Ok(files) = std::fs::read_dir(stream_dir.path().join("events")) else { continue };
            for file in files.flatten() {
                let path = file.path();
                if path.extension() != Some(std::ffi::OsStr::new("wseg")) {
                    continue;
                }
                segments += 1;
                let records = SegmentReader::open(&path)
                    .await
                    .unwrap()
                    .read_records()
                    .await
                    .unwrap();
                for record in records {
                    let stream = candidates
                        .iter()
                        .find(|id| {
                            wabidb::stream_identity::stream_id_hash(id)
                                == record.header.stream_id_hash
                        })
                        .unwrap_or_else(|| panic!("no stream id for a record in {path:?}"));
                    let key = engine
                        .key_registry()
                        .lock()
                        .await
                        .get_active_key(stream, record.header.commit_seq)
                        .unwrap()
                        .key_material;
                    let plaintext = decrypt_record(
                        &key,
                        record.header.commit_seq,
                        &record.header.encode(),
                        &record.payload,
                    )
                    .unwrap_or_else(|error| panic!("record in {path:?} did not decode: {error}"));
                    let envelope: ReplayEnvelope = serde_json::from_slice(&plaintext).unwrap();
                    decoded.push((envelope.stream_id, envelope.event_type, envelope.payload));
                }
            }
        }
    }
    assert!(segments > 0, "no event segments found under {streams:?}");
    decoded
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|window| window == needle)
}

/// A direct person-to-person transfer (question 27): the offer, answer and
/// connection candidates pass through the server only to the recipient's
/// account room. Staff cannot join another account's room and receive none of
/// the signaling. The server stores neither the file name nor the transfer
/// id: no decoded WabiDB event (the encrypted event log, read through the
/// engine's keys) holds them, and no file under the data or uploads tree
/// holds them in plain bytes (the SQLite read model, uploads and any other
/// plaintext file). A control message shows the decoded check sees what a
/// byte scan of the encrypted segments cannot. This covers stored data only,
/// not log output: tests install no file logger, so what a trace-level log
/// would hold is not checked here.
#[tokio::test]
async fn direct_transfer_offers_reach_only_the_recipient_not_staff() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (sender_id, owner, _) = accounts(&state).await;
    let recipient_id = state
        .wdb
        .create_user("recipient", None, "registered-test-hash")
        .await
        .unwrap();
    let admin = staff_account(&state, "admin", "Admin", owner).await;
    assert!(state.is_admin(admin as i64).await && !state.is_owner(admin as i64).await);
    assert!(state.is_owner(owner as i64).await);
    accepted_friends(&state, sender_id, recipient_id).await;
    let app = app(&state);

    let mut sender = SocketClient::connect(&app, &jwt(&state, &claims(sender_id, false))).await;
    let mut recipient =
        SocketClient::connect(&app, &jwt(&state, &claims(recipient_id, false))).await;
    let mut owner_socket = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut admin_socket = SocketClient::connect(&app, &jwt(&state, &claims(admin, false))).await;
    let recipient_room = format!("user-{recipient_id}");

    // Staff cannot subscribe to another account's personal room.
    for staff in [&mut owner_socket, &mut admin_socket] {
        staff.emit("join-channel", json!(recipient_room)).await;
        let denied = staff.event("join-error").await;
        assert_eq!(denied["channelId"], recipient_room);
        staff.barrier().await;
    }

    for (event, payload) in [
        (
            "p2p-offer",
            json!({"transferId": "t-27", "targetId": recipient_room, "offer": {"type": "offer", "sdp": "v=0"},
                   "fileName": "secret-plans.pdf", "fileSize": 1234}),
        ),
        (
            "p2p-answer",
            json!({"transferId": "t-27", "targetId": recipient_room, "answer": {"type": "answer"}}),
        ),
        (
            "p2p-ice-candidate",
            json!({"transferId": "t-27", "targetId": recipient_room, "candidate": {"candidate": "c"}}),
        ),
    ] {
        sender.emit(event, payload).await;
    }
    let offer = recipient.event("p2p-offer").await;
    assert_eq!(offer["transferId"], "t-27");
    assert_eq!(offer["fileName"], "secret-plans.pdf");
    assert_eq!(offer["fileSize"], 1234);
    assert_eq!(offer["senderId"], format!("user-{sender_id}"));
    assert_eq!(recipient.event("p2p-answer").await["transferId"], "t-27");
    assert_eq!(recipient.event("p2p-ice-candidate").await["transferId"], "t-27");

    for staff in [&mut owner_socket, &mut admin_socket] {
        staff.barrier().await;
        staff.barrier().await;
        let leaked: Vec<&Value> = staff
            .events
            .iter()
            .filter(|event| event[0].as_str().is_some_and(|name| name.starts_with("p2p-")))
            .collect();
        assert!(leaked.is_empty(), "transfer signaling reached staff: {leaked:?}");
    }

    // Control: an ordinary message the server does store. The decoded
    // check finds its text; a byte scan of the encrypted segments does not.
    let marker = "control-marker-q27-stored-message";
    let room = state
        .wdb
        .create_channel("transfer control", ChannelKind::Text, sender_id, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&room, sender_id, MemberRole::Member)
        .await
        .unwrap();
    sender
        .emit(
            "message",
            json!({"channelId": room, "text": marker, "clientMessageId": "q27-control"}),
        )
        .await;
    sender.event("message-accepted").await;
    assert!(
        decoded_events(&state)
            .await
            .iter()
            .any(|(_, _, payload)| contains(payload, marker.as_bytes())),
        "the decoded-event check cannot see a stored message"
    );
    let segments_dir = state.wdb.engine().data_dir().join("streams");
    assert!(
        files_containing(&segments_dir, marker.as_bytes()).is_empty(),
        "segments hold plain bytes; the byte scan alone would cover them"
    );

    // The encrypted event log, decoded.
    for (stream, event_type, payload) in decoded_events(&state).await {
        for needle in [&b"secret-plans.pdf"[..], &b"t-27"[..]] {
            assert!(
                !contains(event_type.as_bytes(), needle) && !contains(&payload, needle),
                "transfer stored as WabiDB event {event_type} on {stream}"
            );
        }
    }
    // Plaintext stores: the read model, uploads and every other plain file.
    let uploads = Path::new(&state.config.uploads_dir).to_path_buf();
    for root in [dir.path().to_path_buf(), uploads] {
        for needle in [&b"secret-plans.pdf"[..], &b"t-27"[..]] {
            let stored = files_containing(&root, needle);
            assert!(stored.is_empty(), "transfer stored on the server: {stored:?}");
        }
    }
}

#[tokio::test]
async fn account_ban_callback_uses_writer_admission_without_deadlock_and_rejects_stale_actor() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let owner_credential = claims(owner, false);
    let mut owner_socket = SocketClient::connect(&app, &jwt(&state, &owner_credential)).await;
    let member_credential = claims(member, false);
    let mut member_socket = SocketClient::connect(&app, &jwt(&state, &member_credential)).await;
    owner_socket.emit("admin-ban-user", json!({
        "requestId":"current-writer-ban", "targetUserId":member, "reason":"writer proof canary"
    })).await;
    let result = owner_socket.event("admin-ban-success").await;
    assert_eq!(result["targetUserId"], member);
    assert!(state.get_blacklist().await.unwrap().is_user_banned(member as i64).await.is_some());
    assert!(state.is_token_revoked(&member_credential.jti, member as i64, member_credential.iat).await);
    member_socket.event("auth-revoked").await;
    assert!(!state.socket_io().unwrap().sockets().iter().any(|socket|
        socket.id.to_string() == member_socket.socket_id));

    let canary = state.wdb.create_user("stale-ban-canary", None, "registered-hash").await.unwrap();
    let stale_credential = claims(owner, false);
    let mut stale_socket = SocketClient::connect(&app, &jwt(&state, &stale_credential)).await;
    // The request is received on a cached authenticated transport but waits
    // for membership admission. Publish its denial while that wait is held;
    // skip proactive eviction here so the callback's writer check is exercised.
    let membership = state.membership_gate.write().await;
    stale_socket.emit("admin-ban-user", json!({
        "requestId":"stale-writer-ban", "targetUserId":canary, "reason":"must not publish"
    })).await;
    state.revocations.write().await.jtis.insert(stale_credential.jti, stale_credential.exp as u64);
    let sequence = state.wdb.engine().projection_state().applied_commit_seq();
    drop(membership);
    stale_socket.event("auth-revoked").await;
    assert!(state.get_blacklist().await.unwrap().is_user_banned(canary as i64).await.is_none());
    assert!(!state.revocations.read().await.user_iat_revoked.contains_key(&(canary as i64)));
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), sequence);

    // A separate current owner credential still completes the same operation.
    owner_socket.emit("admin-ban-user", json!({
        "requestId":"fresh-writer-ban", "targetUserId":canary
    })).await;
    assert_eq!(owner_socket.event("admin-ban-success").await["targetUserId"], canary);
    assert!(state.get_blacklist().await.unwrap().is_user_banned(canary as i64).await.is_some());
}

#[tokio::test]
async fn corrupt_voice_restrictions_refuse_admission_and_fanout_then_durable_policy_recovers() {
    use wabidb::projections::voice_restrictions::{encode_key, DEAFENS, MUTES};
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let channel = state.wdb.create_channel("restricted voice", ChannelKind::Voice, owner, false)
        .await.unwrap();
    state.wdb.add_channel_member(&channel, member, MemberRole::Member).await.unwrap();
    let app = app(&state);
    let mut sender = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut observer = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    sender.barrier().await;
    observer.barrier().await;
    sender.events.clear();
    observer.events.clear();
    for index in [MUTES, DEAFENS] {
        state.wdb.engine().projection_state().insert(index, encode_key(&channel, member),
            b"CORRUPT-VOICE-RESTRICTION-FIXTURE".to_vec(),
            state.wdb.engine().projection_state().applied_commit_seq());
        let request_id = format!("corrupt-{index}");
        sender.emit("voice-channel-join", json!({"channelId": channel, "requestId": request_id})).await;
        let error = sender.event("voice-channel-error").await;
        assert_eq!(error["channelId"], channel);
        assert_eq!(error["requestId"], request_id);
        assert_eq!(error["error"], "Channel moderation state unavailable");
        sender.emit("join-wabidb-call", json!({"channelId": channel,
            "sessionId": format!("channel:{channel}"), "requestId":"denied-media-consent"})).await;
        sender.event("wabidb-call-denied").await;
        sender.barrier().await;
        observer.barrier().await;
        assert!(!sender.events.iter().any(|event| event[0] == "voice-channel-admitted"));
        assert!(!observer.events.iter().any(|event| event[0] == "voice-channel-joined"));
        state.wdb.engine().projection_state().remove(index, &encode_key(&channel, member));
    }
    state.wdb.mute_user(&channel, owner, member, i64::MAX).await.unwrap();
    sender.emit("voice-channel-join", json!({"channelId": channel})).await;
    let admission = sender.event("voice-channel-admitted").await;
    assert_eq!(admission["serverMuted"], true);
    let snapshot = sender.event("voice-channel-state").await;
    let participant = snapshot["members"].as_array().unwrap().iter()
        .find(|participant| participant["userId"] == format!("user-{member}")).unwrap();
    assert_eq!(participant["isMuted"], true);
    observer.emit("voice-channel-join", json!({"channelId":channel})).await;
    observer.event("voice-channel-admitted").await;
    for client in [&mut sender, &mut observer] {
        client.emit("join-wabidb-call", json!({"channelId":channel,
            "sessionId":format!("channel:{channel}"),"requestId":"muted-receive-consent"})).await;
        client.event("wabidb-call-joined").await;
    }
    sender.emit("wabidb-media", json!({"sessionId":format!("channel:{channel}"),
        "kind":"audio","payload":"DURABLE-MUTE-MUST-NOT-PUBLISH","seq":0})).await;
    sender.barrier().await;
    observer.barrier().await;
    assert!(!observer.events.iter().any(|event| event[0] == "wabidb-media"
        && event[1]["payload"] == "DURABLE-MUTE-MUST-NOT-PUBLISH"));
    state.wdb.unmute_user(&channel, owner, member).await.unwrap();
    state.wdb.deafen_user(&channel, owner, member).await.unwrap();
    sender.emit("voice-channel-join", json!({"channelId": channel})).await;
    assert_eq!(sender.event("voice-channel-admitted").await["channelId"], channel);
    let snapshot = sender.event("voice-channel-state").await;
    let participant = snapshot["members"].as_array().unwrap().iter()
        .find(|participant| participant["userId"] == format!("user-{member}")).unwrap();
    assert_eq!(participant["isDeafened"], true);
    assert_eq!(participant["isMuted"], false);
}

#[tokio::test]
async fn livekit_voice_moderation_queues_current_grants_and_denies_non_admins_and_corrupt_policy() {
    use wabi_server::nodes::{JoinNodeRequest, NodeCapability, NodeReachability};
    use wabidb::projections::voice_restrictions::{decode_mute, encode_key, MUTES};

    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let channel = state
        .wdb
        .create_channel("active LiveKit voice", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&channel, member, MemberRole::Member)
        .await
        .unwrap();
    let app = app(&state);
    let pairing = state
        .node_registry
        .create_pairing_token(
            "moderation fixture".into(),
            vec![NodeCapability::MediaRelay],
            Duration::from_secs(60),
        )
        .await
        .unwrap();
    let node = state
        .node_registry
        .join_with_token(JoinNodeRequest {
            token: pairing.token,
            display_name: "moderation fixture".into(),
            public_key: "fixture-key".into(),
            reachability: NodeReachability::OutboundOnly,
            endpoint: Some("https://media.example".into()),
        })
        .await
        .unwrap();
    let advertisement = Request::builder()
        .method("POST")
        .uri(format!("/nodes/{}/media-advertisement", node.node.node_id))
        .header("x-wabi-node-secret", &node.node_secret)
        .header("content-type", "application/json")
        .body(Body::from(
            json!({"provider":"livekit", "sfuEndpoint":"wss://media.example",
                "acceptingNewRooms":true})
            .to_string(),
        ))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(advertisement).await.unwrap().status(),
        StatusCode::OK
    );
    let room = state
        .media_registry
        .create_room(channel.clone(), 10)
        .await
        .unwrap();
    state
        .media_registry
        .assign_room(
            &room.room_id,
            &node.node.node_id,
            Some("wss://media.example".into()),
        )
        .await
        .unwrap();
    state
        .media_registry
        .mark_active(
            &room.room_id,
            &node.node.node_id,
            "wss://media.example".into(),
        )
        .await
        .unwrap();
    let mut caller = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut admin = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    caller
        .emit("voice-channel-join", json!({"channelId":channel}))
        .await;
    assert_eq!(
        caller.event("voice-channel-admitted").await["channelId"],
        channel
    );
    let participants = caller.event("voice-channel-state").await;
    let participant = participants["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|participant| participant["userId"] == format!("user-{member}"))
        .unwrap();
    assert_eq!(participant["isMuted"], false);
    assert_eq!(participant["isDeafened"], false);

    for (command, error) in [
        ("voice-mute", "voice-mute-error"),
        ("voice-unmute", "voice-unmute-error"),
        ("voice-deafen", "voice-deafen-error"),
        ("voice-undeafen", "voice-undeafen-error"),
    ] {
        let before = serde_json::to_value(state.job_queue.list_jobs(None).await).unwrap();
        let seq = state.wdb.engine().projection_state().applied_commit_seq();
        caller
            .emit(command, json!({"channelId":channel,"targetUserId":member}))
            .await;
        assert!(caller.event(error).await["error"]
            .as_str()
            .unwrap()
            .contains("Only admins"));
        assert_eq!(
            serde_json::to_value(state.job_queue.list_jobs(None).await).unwrap(),
            before
        );
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            seq
        );
        assert!(!state.wdb.is_user_muted(&channel, member).await.unwrap());
        assert!(!state.wdb.is_user_deafened(&channel, member).await.unwrap());
    }

    // Invalid IDs must be rejected before strict durable moderation records
    // are constructed; zero/negative targets must not poison later commands.
    for target in [0_i64, -1] {
        for (command, error) in [
            ("voice-mute", "voice-mute-error"),
            ("voice-unmute", "voice-unmute-error"),
            ("voice-deafen", "voice-deafen-error"),
            ("voice-undeafen", "voice-undeafen-error"),
        ] {
            let before = serde_json::to_value(state.job_queue.list_jobs(None).await).unwrap();
            let seq = state.wdb.engine().projection_state().applied_commit_seq();
            admin
                .emit(command, json!({"channelId":channel,"targetUserId":target}))
                .await;
            assert_eq!(admin.event(error).await["error"], "Invalid targetUserId");
            assert_eq!(
                serde_json::to_value(state.job_queue.list_jobs(None).await).unwrap(),
                before
            );
            assert_eq!(
                state.wdb.engine().projection_state().applied_commit_seq(),
                seq
            );
        }
    }
    admin.barrier().await;
    assert!(!admin.events.iter().any(|event| matches!(
        event[0].as_str(),
        Some(
            "voice-user-muted"
                | "voice-user-unmuted"
                | "voice-user-deafened"
                | "voice-user-undeafened"
        )
    )));

    // Every healthy owner callback still works after the rejected targets.
    for (command, event, muted, deafened) in [
        ("voice-unmute", "voice-user-unmuted", false, false),
        ("voice-mute", "voice-user-muted", true, false),
        ("voice-unmute", "voice-user-unmuted", false, false),
        ("voice-deafen", "voice-user-deafened", false, true),
        ("voice-undeafen", "voice-user-undeafened", false, false),
    ] {
        let before = state.job_queue.list_jobs(None).await;
        admin
            .emit(command, json!({"channelId":channel,"targetUserId":member}))
            .await;
        let success = admin.event(event).await;
        assert_eq!(success["channelId"], channel);
        assert_eq!(success["dbUserId"], member);
        assert_eq!(
            state.wdb.is_user_muted(&channel, member).await.unwrap(),
            muted
        );
        assert_eq!(
            state.wdb.is_user_deafened(&channel, member).await.unwrap(),
            deafened
        );
        let job = new_livekit_permission_job(&state, &before).await;
        assert_eq!(job.payload["assignedNodeId"], node.node.node_id);
        assert_eq!(job.payload["roomId"], room.room_id);
        assert_eq!(job.payload["externalRoomName"], room.external_room_name);
        assert_eq!(job.payload["tenantNamespace"], room.tenant_namespace);
        assert_eq!(job.payload["channelId"], channel);
        assert_eq!(job.payload["identity"], format!("user:{member}"));
        assert_eq!(job.payload["grants"]["canPublish"], !muted);
        assert_eq!(job.payload["grants"]["canSubscribe"], !deafened);
        assert_eq!(job.payload["grants"]["canPublishData"], true);
        assert_eq!(
            job.payload["grants"]["canPublishSources"],
            if muted {
                json!([])
            } else {
                json!(["microphone", "camera", "screen_share", "screen_share_audio"])
            }
        );
    }

    // Establish a currently transmitting participant again, then corrupt an
    // actual durable mute row while that old permissive session remains open.
    caller
        .emit("voice-channel-join", json!({"channelId":channel}))
        .await;
    caller.event("voice-channel-admitted").await;
    state
        .wdb
        .mute_user(&channel, owner, member, i64::MAX)
        .await
        .unwrap();
    let projection = state.wdb.engine().projection_state();
    let key = encode_key(&channel, member);
    let row = decode_mute(&projection.get(MUTES, &key).expect("durable mute row")).unwrap();
    assert_eq!(row.user_id, member);
    assert_eq!(row.channel_id, channel);
    projection.insert(
        MUTES,
        key,
        b"CORRUPT-MUTE-FIXTURE".to_vec(),
        projection.applied_commit_seq(),
    );
    assert!(state.wdb.is_user_muted(&channel, member).await.is_err());
    let before = state.job_queue.list_jobs(None).await;
    admin
        .emit(
            "voice-deafen",
            json!({"channelId":channel,"targetUserId":member}),
        )
        .await;
    let failure = admin.event("voice-deafen-error").await;
    assert!(!failure["error"].as_str().unwrap().is_empty());
    let job = new_livekit_permission_job(&state, &before).await;
    assert_eq!(job.payload["roomId"], room.room_id);
    assert_eq!(job.payload["assignedNodeId"], node.node.node_id);
    assert_eq!(job.payload["identity"], format!("user:{member}"));
    assert_eq!(
        job.payload["grants"],
        json!({
            "canPublish":false, "canSubscribe":false, "canPublishData":false,
            "canPublishSources":[],
        })
    );
    admin.barrier().await;
    assert!(!admin
        .events
        .iter()
        .any(|event| event[0] == "voice-user-deafened"));
}

async fn new_livekit_permission_job(
    state: &AppState,
    before: &[wabi_server::jobs::Job],
) -> wabi_server::jobs::Job {
    let jobs = state.job_queue.list_jobs(None).await;
    let mut new: Vec<_> = jobs
        .into_iter()
        .filter(|job| !before.iter().any(|old| old.job_id == job.job_id))
        .collect();
    assert_eq!(
        new.len(),
        2,
        "moderation queues the admitted device plus legacy account identity"
    );
    for job in &new {
        assert_eq!(job.kind, wabi_server::jobs::JobKind::MediaRelay);
        assert_eq!(job.payload["operation"], "update_participant_permissions");
    }
    let account = new
        .iter()
        .position(|job| {
            !job.payload["identity"]
                .as_str()
                .unwrap()
                .contains(":device:")
        })
        .unwrap();
    let legacy = new.remove(account);
    assert_eq!(new[0].payload["grants"], legacy.payload["grants"]);
    legacy
}

#[tokio::test(flavor = "current_thread")]
async fn persisted_channel_ban_denies_queued_ordinary_joins_and_idle_message_receivers() {
    use wabi_server::channel_access::publication_gate;
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let retained = state
        .wdb
        .create_user("retained chat member", None, "registered-test-hash")
        .await
        .unwrap();
    let channel = state
        .wdb
        .create_channel("queued chat join", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for uid in [owner, member, retained] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let app = app(&state);
    let io = state.socket_io().unwrap();
    let mut sender = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut allowed = SocketClient::connect(&app, &jwt(&state, &claims(retained, false))).await;
    let mut removed = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    for client in [&mut sender, &mut allowed, &mut removed] {
        client.emit("join-channel", json!(channel)).await;
        assert_eq!(client.event("channel-messages").await["channelId"], channel);
    }
    sender
        .emit(
            "message",
            json!({"channelId":channel,"text":"before channel ban",
        "clientMessageId":"before-channel-ban"}),
        )
        .await;
    sender.event("message-accepted").await;
    assert_eq!(
        allowed.event("message").await["message"]["text"],
        "before channel ban"
    );
    assert_eq!(
        removed.event("message").await["message"]["text"],
        "before channel ban"
    );
    removed.barrier().await;
    removed.events.clear();
    let mut waiting = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;

    let gate = publication_gate(&state, &channel).lock().await;
    removed.emit("join-channel", json!(channel)).await;
    waiting.emit("join-channel", json!(channel)).await;
    removed.barrier().await;
    waiting.barrier().await;
    for client in [&removed, &waiting] {
        assert!(
            !client
                .events
                .iter()
                .any(|event| event[0] == "channel-messages"),
            "ordinary join/history escaped the held publication gate"
        );
    }
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&channel, member as i64, "queued ordinary join ban", None)
        .await
        .unwrap();
    let mut eviction = Box::pin(wabi_server::socketio::evict_channel_user(
        &io,
        &state,
        &channel,
        member as i64,
    ));
    assert!(
        futures::poll!(eviction.as_mut()).is_pending(),
        "ban eviction bypassed the channel publication gate"
    );
    drop(gate);
    tokio::time::timeout(Duration::from_secs(3), eviction)
        .await
        .unwrap();
    for client in [&mut removed, &mut waiting] {
        let denied = client.event("join-error").await;
        assert_eq!(denied["channelId"], channel);
        assert_eq!(denied["error"], "access denied");
    }
    sender
        .emit(
            "message",
            json!({"channelId":channel,"text":"after completed channel ban",
        "clientMessageId":"after-channel-ban"}),
        )
        .await;
    let accepted = sender.event("message-accepted").await;
    let delivered = allowed.event("message").await;
    assert_eq!(delivered["channelId"], channel);
    assert_eq!(delivered["message"]["text"], "after completed channel ban");
    assert_eq!(delivered["message"]["id"], accepted["messageId"]);
    assert!(state
        .wdb
        .list_messages_typed(&channel, 100)
        .await
        .unwrap()
        .iter()
        .any(|message| message.content == "after completed channel ban"));
    for client in [&mut removed, &mut waiting] {
        client.barrier().await;
        assert!(
            !client.events.iter().any(|event| {
                matches!(
                    event[0].as_str(),
                    Some("channel-messages" | "live-buffer-snapshot" | "message")
                ) && event[1]["channelId"] == channel
            }),
            "denied idle client received history/live content: {:?}",
            client.events
        );
    }
    // A permitted rejoin still returns the real current history.
    allowed.emit("join-channel", json!(channel)).await;
    let history = allowed.event("channel-messages").await;
    assert!(history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["text"] == "after completed channel ban"));
}

async fn unique_relay_channel(state: &Arc<AppState>, name: &str, owner: u64) -> String {
    // Media replay is process-wide, so independent server fixtures must not
    // reuse the ordinary sequence-derived channel ID for their sessions.
    let channel_id = format!("voice-fixture-{}", uuid::Uuid::new_v4());
    let mut channel = wabidb::domain::Channel::new(&channel_id, name, owner);
    channel.channel_kind = ChannelKind::Voice;
    let engine = state.wdb.engine();
    engine.get_or_create_stream_key(&channel_id).await.unwrap();
    engine
        .run_command(wabidb::sequencer::types::CommandCommit {
            caller_user_id: owner,
            caller_device_id: "fixture".into(),
            command_name: "unique_relay_channel_fixture".into(),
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
    assert_eq!(persisted.channel_kind, ChannelKind::Voice);
    channel_id
}

#[tokio::test(flavor = "current_thread")]
async fn persisted_channel_ban_denies_queued_relay_joins_header_replay_and_idle_media_receivers() {
    use wabi_server::channel_access::publication_gate;
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let retained = state
        .wdb
        .create_user("retained voice member", None, "registered-test-hash")
        .await
        .unwrap();
    let channel = unique_relay_channel(&state, "queued relay join", owner).await;
    for uid in [owner, member, retained] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let session = format!("channel:{channel}");
    let app = app(&state);
    let io = state.socket_io().unwrap();
    let mut sender = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut allowed = SocketClient::connect(&app, &jwt(&state, &claims(retained, false))).await;
    let mut removed = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut waiting = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    // Every device has real per-device voice consent, so a denial cannot be
    // mistaken for a missing-roster fixture. The new device has not joined relay.
    for client in [&mut sender, &mut allowed, &mut removed, &mut waiting] {
        client
            .emit("voice-channel-join", json!({"channelId":channel}))
            .await;
        assert_eq!(
            client.event("voice-channel-admitted").await["channelId"],
            channel
        );
    }
    for client in [&mut sender, &mut allowed, &mut removed] {
        client
            .emit(
                "join-wabidb-call",
                json!({"channelId":channel,"sessionId":session,
            "requestId":"healthy-relay"}),
            )
            .await;
        assert_eq!(
            client.event("wabidb-call-joined").await["requestId"],
            "healthy-relay"
        );
    }
    sender
        .emit(
            "wabidb-media",
            json!({"sessionId":session,"kind":"audio","seq":0,
        "data":"before-ban-header"}),
        )
        .await;
    assert_eq!(
        allowed.event("wabidb-media").await["data"],
        "before-ban-header"
    );
    assert_eq!(
        removed.event("wabidb-media").await["data"],
        "before-ban-header"
    );
    removed.barrier().await;
    waiting.barrier().await;
    removed.events.clear();
    waiting.events.clear();

    let gate = publication_gate(&state, &channel).lock().await;
    for client in [&mut removed, &mut waiting] {
        client
            .emit(
                "join-wabidb-call",
                json!({"channelId":channel,"sessionId":session,
            "requestId":"queued-relay"}),
            )
            .await;
        client.barrier().await;
        assert!(
            !client.events.iter().any(|event| matches!(
                event[0].as_str(),
                Some("wabidb-call-joined" | "wabidb-media")
            )),
            "relay join/header replay escaped the held publication gate"
        );
    }
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&channel, member as i64, "queued relay join ban", None)
        .await
        .unwrap();
    let mut eviction = Box::pin(wabi_server::socketio::evict_channel_user(
        &io,
        &state,
        &channel,
        member as i64,
    ));
    assert!(futures::poll!(eviction.as_mut()).is_pending());
    drop(gate);
    tokio::time::timeout(Duration::from_secs(3), eviction)
        .await
        .unwrap();
    for client in [&mut removed, &mut waiting] {
        let denied = client.event("wabidb-call-denied").await;
        assert_eq!(denied["sessionId"], session);
        assert_eq!(denied["requestId"], "queued-relay");
        assert_eq!(denied["reason"], "call channel access denied");
    }
    sender
        .emit(
            "wabidb-media",
            json!({"sessionId":session,"kind":"audio","seq":1,
        "data":"after-completed-ban-media"}),
        )
        .await;
    let delivered = allowed.event("wabidb-media").await;
    assert_eq!(delivered["data"], "after-completed-ban-media");
    assert_eq!(delivered["userId"], owner.to_string());
    assert_eq!(delivered["senderSocket"], sender.socket_id);
    for client in [&mut removed, &mut waiting] {
        client.barrier().await;
        assert!(
            !client.events.iter().any(|event| matches!(
                event[0].as_str(),
                Some("wabidb-call-joined" | "wabidb-media")
            )),
            "denied idle client received relay admission/header/live frames: {:?}",
            client.events
        );
    }
    allowed
        .emit(
            "join-wabidb-call",
            json!({"channelId":channel,"sessionId":session,
        "requestId":"healthy-replay"}),
        )
        .await;
    assert_eq!(
        allowed.event("wabidb-call-joined").await["requestId"],
        "healthy-replay"
    );
    assert!(
        allowed
            .events
            .iter()
            .any(|event| event[0] == "wabidb-media"
                && event[1]["data"] == "after-completed-ban-media"),
        "healthy admitted device lost the cached header replay"
    );
}

#[tokio::test]
async fn live_relay_enforces_durable_mute_deafen_and_corrupt_policy_then_recovers() {
    use wabidb::projections::voice_restrictions::{
        decode_deafen, decode_mute, encode_key, DEAFENS, MUTES,
    };

    async fn publish(sender: &SocketClient, session: &str, seq: u64, data: &str) {
        sender
            .emit(
                "wabidb-media",
                json!({"sessionId":session,"kind":"audio","seq":seq,"data":data}),
            )
            .await;
    }
    async fn received(receiver: &mut SocketClient, data: &str) {
        assert_eq!(receiver.event("wabidb-media").await["data"], data);
    }
    async fn not_received(receiver: &mut SocketClient, data: &str) {
        receiver.barrier().await;
        assert!(
            !receiver
                .events
                .iter()
                .any(|event| event[0] == "wabidb-media" && event[1]["data"] == data),
            "current durable restriction leaked {data}: {:?}",
            receiver.events
        );
    }
    async fn join_relay(client: &mut SocketClient, channel: &str, session: &str, request: &str) {
        client
            .emit(
                "join-wabidb-call",
                json!({"channelId":channel,"sessionId":session,"requestId":request}),
            )
            .await;
        assert_eq!(
            client.event("wabidb-call-joined").await["requestId"],
            request
        );
    }

    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let (publisher, owner, _) = accounts(&state).await;
    let target = state
        .wdb
        .create_user("moderated receiver", None, "registered-test-hash")
        .await
        .unwrap();
    let channel = unique_relay_channel(&state, "durable relay policy", owner).await;
    for uid in [owner, publisher, target] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let session = format!("channel:{channel}");
    let app = app(&state);
    let mut sender = SocketClient::connect(&app, &jwt(&state, &claims(publisher, false))).await;
    let mut healthy = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut restricted = SocketClient::connect(&app, &jwt(&state, &claims(target, false))).await;
    for client in [&mut sender, &mut healthy, &mut restricted] {
        client
            .emit("voice-channel-join", json!({"channelId":channel}))
            .await;
        client.event("voice-channel-admitted").await;
        join_relay(client, &channel, &session, "healthy-policy-relay").await;
    }
    publish(&sender, &session, 0, "healthy-header").await;
    received(&mut healthy, "healthy-header").await;
    received(&mut restricted, "healthy-header").await;
    assert!(
        wabi_server::socketio::wabidb_header_cache_snapshot(&session)
            .iter()
            .any(|frame| frame["data"] == "healthy-header")
    );

    // Change real durable policy without updating the permissive cached voice
    // roster. An existing relay sender must recheck it on every actual frame.
    state
        .wdb
        .mute_user(&channel, owner, publisher, i64::MAX)
        .await
        .unwrap();
    assert!(state.wdb.is_user_muted(&channel, publisher).await.unwrap());
    publish(&sender, &session, 1, "muted-publisher-drop").await;
    // Neither the screen nor its sound (owner's answer 20).
    let screen = |seq: u64, data: &str| json!({"sessionId":session,"kind":"video","source":"screen","seq":seq,"data":data});
    sender.emit("wabidb-media", screen(0, "muted-screen-drop")).await;
    sender.barrier().await;
    not_received(&mut healthy, "muted-screen-drop").await;
    not_received(&mut healthy, "muted-publisher-drop").await;
    not_received(&mut restricted, "muted-publisher-drop").await;
    assert!(
        !wabi_server::socketio::wabidb_header_cache_snapshot(&session)
            .iter()
            .any(|frame| frame["data"] == "muted-publisher-drop")
    );
    state
        .wdb
        .unmute_user(&channel, owner, publisher)
        .await
        .unwrap();
    publish(&sender, &session, 1, "unmuted-publisher-recovers").await;
    received(&mut healthy, "unmuted-publisher-recovers").await;
    received(&mut restricted, "unmuted-publisher-recovers").await;
    sender.emit("wabidb-media", screen(0, "unmuted-screen")).await;
    received(&mut healthy, "unmuted-screen").await;
    received(&mut restricted, "unmuted-screen").await;

    state
        .wdb
        .deafen_user(&channel, owner, target)
        .await
        .unwrap();
    assert!(state.wdb.is_user_deafened(&channel, target).await.unwrap());
    publish(&sender, &session, 2, "deafened-receiver-drop").await;
    received(&mut healthy, "deafened-receiver-drop").await;
    not_received(&mut restricted, "deafened-receiver-drop").await;
    let mut late = SocketClient::connect(&app, &jwt(&state, &claims(target, false))).await;
    late.emit("voice-channel-join", json!({"channelId":channel}))
        .await;
    late.event("voice-channel-admitted").await;
    late.emit(
        "join-wabidb-call",
        json!({"channelId":channel,"sessionId":session,
        "requestId":"deafened-late-join"}),
    )
    .await;
    assert_eq!(
        late.event("wabidb-call-denied").await["requestId"],
        "deafened-late-join"
    );
    late.barrier().await;
    assert!(!late.events.iter().any(|event| matches!(
        event[0].as_str(),
        Some("wabidb-call-joined" | "wabidb-media")
    )));
    state
        .wdb
        .undeafen_user(&channel, owner, target)
        .await
        .unwrap();
    join_relay(&mut restricted, &channel, &session, "undeafened-rejoin").await;
    restricted.events.retain(|event| event[0] != "wabidb-media");
    publish(&sender, &session, 3, "undeafened-receiver-recovers").await;
    received(&mut healthy, "undeafened-receiver-recovers").await;
    received(&mut restricted, "undeafened-receiver-recovers").await;

    // Corrupt only the exact projection row written by a real mute command.
    state
        .wdb
        .mute_user(&channel, owner, publisher, i64::MAX)
        .await
        .unwrap();
    let projection = state.wdb.engine().projection_state();
    let key = encode_key(&channel, publisher);
    let row = decode_mute(&projection.get(MUTES, &key).unwrap()).unwrap();
    assert_eq!(row.channel_id, channel);
    assert_eq!(row.user_id, publisher);
    projection.insert(
        MUTES,
        key,
        b"CORRUPT-RELAY-MUTE".to_vec(),
        projection.applied_commit_seq(),
    );
    assert!(state.wdb.is_user_muted(&channel, publisher).await.is_err());
    publish(&sender, &session, 0, "corrupt-muted-publisher-drop").await;
    sender.barrier().await;
    not_received(&mut healthy, "corrupt-muted-publisher-drop").await;
    not_received(&mut restricted, "corrupt-muted-publisher-drop").await;
    assert!(
        !wabi_server::socketio::wabidb_header_cache_snapshot(&session)
            .iter()
            .any(|frame| frame["data"] == "corrupt-muted-publisher-drop")
    );
    state
        .wdb
        .unmute_user(&channel, owner, publisher)
        .await
        .unwrap();
    assert!(!state.wdb.is_user_muted(&channel, publisher).await.unwrap());
    publish(&sender, &session, 0, "durable-mute-repair-recovers").await;
    received(&mut healthy, "durable-mute-repair-recovers").await;
    received(&mut restricted, "durable-mute-repair-recovers").await;

    state
        .wdb
        .deafen_user(&channel, owner, target)
        .await
        .unwrap();
    let key = encode_key(&channel, target);
    let row = decode_deafen(&projection.get(DEAFENS, &key).unwrap()).unwrap();
    assert_eq!(row.channel_id, channel);
    assert_eq!(row.user_id, target);
    projection.insert(
        DEAFENS,
        key,
        b"CORRUPT-RELAY-DEAFEN".to_vec(),
        projection.applied_commit_seq(),
    );
    assert!(state.wdb.is_user_deafened(&channel, target).await.is_err());
    publish(&sender, &session, 1, "corrupt-deafened-receiver-drop").await;
    received(&mut healthy, "corrupt-deafened-receiver-drop").await;
    not_received(&mut restricted, "corrupt-deafened-receiver-drop").await;
    late.emit(
        "join-wabidb-call",
        json!({"channelId":channel,"sessionId":session,
        "requestId":"corrupt-deafened-late-join"}),
    )
    .await;
    assert_eq!(
        late.event("wabidb-call-denied").await["requestId"],
        "corrupt-deafened-late-join"
    );
    not_received(&mut late, "corrupt-deafened-receiver-drop").await;
    state
        .wdb
        .undeafen_user(&channel, owner, target)
        .await
        .unwrap();
    assert!(!state.wdb.is_user_deafened(&channel, target).await.unwrap());
    join_relay(
        &mut restricted,
        &channel,
        &session,
        "repaired-deafen-rejoin",
    )
    .await;
    restricted.events.retain(|event| event[0] != "wabidb-media");
    publish(&sender, &session, 4, "durable-deafen-repair-recovers").await;
    received(&mut healthy, "durable-deafen-repair-recovers").await;
    received(&mut restricted, "durable-deafen-repair-recovers").await;
}

// Each fixture owns a real Authority, namespace/socket layer, advertised helper
// and active room. Deliberately repeated sequence IDs exercise ownership rather
// than relying on random room names to hide a shared registry.
async fn isolated_livekit_room(state: &Arc<AppState>, app: &Router, channel: &str) {
    use wabi_server::nodes::{JoinNodeRequest, NodeCapability, NodeReachability};
    let pairing = state
        .node_registry
        .create_pairing_token(
            "moderation fixture".into(),
            vec![NodeCapability::MediaRelay],
            Duration::from_secs(60),
        )
        .await
        .unwrap();
    let node = state
        .node_registry
        .join_with_token(JoinNodeRequest {
            token: pairing.token,
            display_name: "moderation fixture".into(),
            public_key: "fixture-key".into(),
            reachability: NodeReachability::OutboundOnly,
            endpoint: Some("https://media.example".into()),
        })
        .await
        .unwrap();
    let advertisement = Request::builder()
        .method("POST")
        .uri(format!("/nodes/{}/media-advertisement", node.node.node_id))
        .header("x-wabi-node-secret", &node.node_secret)
        .header("content-type", "application/json")
        .body(Body::from(
            json!({"provider":"livekit", "sfuEndpoint":"wss://media.example",
                "acceptingNewRooms":true})
            .to_string(),
        ))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(advertisement).await.unwrap().status(),
        StatusCode::OK
    );
    let room = state
        .media_registry
        .create_room(channel.to_string(), 10)
        .await
        .unwrap();
    state
        .media_registry
        .assign_room(
            &room.room_id,
            &node.node.node_id,
            Some("wss://media.example".into()),
        )
        .await
        .unwrap();
    state
        .media_registry
        .mark_active(
            &room.room_id,
            &node.node.node_id,
            "wss://media.example".into(),
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn voice_capacity_devices_and_permission_jobs_are_authority_scoped() {
    use wabi_server::api::media_permissions::refresh_participant_permissions;
    let first_dir = tempfile::tempdir().unwrap();
    let second_dir = tempfile::tempdir().unwrap();
    let first_state = server(first_dir.path()).await;
    let second_state = server(second_dir.path()).await;
    let (first_member, first_owner, _) = accounts(&first_state).await;
    let (second_member, second_owner, _) = accounts(&second_state).await;
    assert_eq!(first_member, second_member);
    assert_eq!(first_owner, second_owner);
    let first_channel = first_state.wdb.create_channel("scoped voice", ChannelKind::Voice, first_owner, false).await.unwrap();
    let second_channel = second_state.wdb.create_channel("scoped voice", ChannelKind::Voice, second_owner, false).await.unwrap();
    assert_eq!(first_channel, second_channel);
    for (state, member, channel) in [(&first_state, first_member, &first_channel), (&second_state, second_member, &second_channel)] {
        state.wdb.add_channel_member(channel, member, MemberRole::Member).await.unwrap();
    }
    let first_app = app(&first_state);
    let second_app = app(&second_state);
    isolated_livekit_room(&first_state, &first_app, &first_channel).await;
    isolated_livekit_room(&second_state, &second_app, &second_channel).await;
    let mut first = SocketClient::connect(&first_app, &jwt(&first_state, &claims(first_member, false))).await;
    let mut second = SocketClient::connect(&second_app, &jwt(&second_state, &claims(second_member, false))).await;
    let mut first_admin = SocketClient::connect(&first_app, &jwt(&first_state, &claims(first_owner, false))).await;
    let mut second_admin = SocketClient::connect(&second_app, &jwt(&second_state, &claims(second_owner, false))).await;
    for (state, app, owner, channel) in [(&first_state, &first_app, first_owner, &first_channel), (&second_state, &second_app, second_owner, &second_channel)] {
        let response = app.clone().oneshot(Request::put(format!("/voice-policy/{channel}"))
            .header("authorization", format!("Bearer {}", jwt(state, &claims(owner, false))))
            .header("content-type", "application/json")
            .body(Body::from(json!({"userLimit":1}).to_string())).unwrap()).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
    for (device, channel) in [(&mut first, &first_channel), (&mut second, &second_channel)] {
        device.emit("voice-channel-join", json!({"channelId":channel})).await;
        assert_eq!(device.event("voice-channel-admitted").await["channelId"], *channel);
        let roster = device.event("voice-channel-state").await;
        assert_eq!(roster["members"].as_array().unwrap().len(), 1);
        assert_eq!(roster["members"][0]["socketId"], device.socket_id);
    }
    for (admin, channel) in [(&mut first_admin, &first_channel), (&mut second_admin, &second_channel)] {
        admin.emit("voice-channel-join", json!({"channelId":channel})).await;
        assert_eq!(admin.event("voice-channel-error").await["code"], "voice_full");
    }
    let before_first = first_state.job_queue.list_jobs(None).await;
    let before_second = second_state.job_queue.list_jobs(None).await;
    refresh_participant_permissions(&first_state, &first_channel, first_member as i64).await.unwrap();
    refresh_participant_permissions(&second_state, &second_channel, second_member as i64).await.unwrap();
    let new_jobs = |jobs: Vec<wabi_server::jobs::Job>, old: &[wabi_server::jobs::Job]| jobs.into_iter()
        .filter(|job| !old.iter().any(|before| before.job_id == job.job_id)).collect::<Vec<_>>();
    let first_jobs = new_jobs(first_state.job_queue.list_jobs(None).await, &before_first);
    let second_jobs = new_jobs(second_state.job_queue.list_jobs(None).await, &before_second);
    assert_eq!(first_jobs.len(), 2);
    assert_eq!(second_jobs.len(), 2);
    let device_identity = |jobs: &[wabi_server::jobs::Job]| jobs.iter().find(|job| job.payload["identity"].as_str().unwrap().contains(":device:"))
        .unwrap().payload["identity"].as_str().unwrap().to_string();
    let surviving_device = device_identity(&second_jobs);
    assert_ne!(device_identity(&first_jobs), surviving_device);
    first_admin.emit("voice-channel-kick", json!({"channelId":first_channel,"targetUserId":format!("user-{first_member}")})).await;
    first.event("voice-self-kicked").await;
    let before_first = first_state.job_queue.list_jobs(None).await;
    let before_second = second_state.job_queue.list_jobs(None).await;
    refresh_participant_permissions(&first_state, &first_channel, first_member as i64).await.unwrap();
    refresh_participant_permissions(&second_state, &second_channel, second_member as i64).await.unwrap();
    let first_jobs = new_jobs(first_state.job_queue.list_jobs(None).await, &before_first);
    let second_jobs = new_jobs(second_state.job_queue.list_jobs(None).await, &before_second);
    assert_eq!(first_jobs.len(), 1, "only the legacy identity remains after this Authority's eviction");
    assert_eq!(second_jobs.len(), 2, "the other Authority retains its admitted device");
    assert_eq!(device_identity(&second_jobs), surviving_device);
}

#[tokio::test]
async fn a_reused_username_cannot_edit_or_delete_the_earlier_authors_message() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let room = state
        .wdb
        .create_channel("names", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for uid in [member, guest] {
        state
            .wdb
            .add_channel_member(&room, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let app = app(&state);
    let named = |uid: u64, name: &str, is_guest: bool| {
        let mut credential = claims(uid, is_guest);
        credential.username = name.into();
        jwt(&state, &credential)
    };
    let rename = |name: &str| wabidb::domain::UserUpdate {
        username: Some(name.into()),
        ..Default::default()
    };

    // The author posts as "member", then changes name; a guest takes the freed name.
    let mut author = SocketClient::connect(&app, &named(member, "member", false)).await;
    let mut messages = Vec::new();
    for (client_id, text) in [("c1", "original"), ("c2", "second")] {
        author
            .emit(
                "message",
                json!({"channelId": room, "text": text, "clientMessageId": client_id}),
            )
            .await;
        messages.push(
            author.event("message-accepted").await["messageId"]
                .as_str()
                .unwrap()
                .to_string(),
        );
    }
    let message = messages[0].clone();
    state
        .wdb
        .update_user(member, rename("member-renamed"))
        .await
        .unwrap();
    state.wdb.update_user(guest, rename("member")).await.unwrap();

    // What /auth/guest or /auth/refresh would now mint for the namesake.
    let mut thief = SocketClient::connect(&app, &named(guest, "member", true)).await;
    thief.emit("join-channel", json!(room)).await;
    assert_eq!(thief.event("channel-messages").await["channelId"], room);
    // The thief is in the room, so an accepted change would reach it as the
    // broadcast instead of the error.
    async fn outcome(client: &mut SocketClient, refused: &str, accepted: &str) -> Value {
        let missing = format!("neither {refused} nor {accepted}");
        client
            .poll_until(20, EVENT_DEADLINE, &missing, |events| {
                events
                    .iter()
                    .find(|event| event[0] == refused || event[0] == accepted)
                    .cloned()
            })
            .await
    }
    thief
        .emit(
            "edit-message",
            json!({"channelId": room, "messageId": message, "newText": "forged"}),
        )
        .await;
    assert_eq!(
        outcome(&mut thief, "edit-error", "message-edited").await,
        json!(["edit-error", {"messageId": message, "error": "Cannot edit others' messages"}])
    );
    thief.events.clear();
    thief
        .emit(
            "delete-message",
            json!({"channelId": room, "messageId": message}),
        )
        .await;
    assert_eq!(
        outcome(&mut thief, "delete-error", "message-deleted").await,
        json!(["delete-error", {"messageId": message, "error": "Cannot delete others' messages"}])
    );
    let stored = state.wdb.get_message_typed(&message).await.unwrap().unwrap();
    assert_eq!((stored.content.as_str(), stored.is_deleted), ("original", false));
    if let Some(cached) = state.session_messages.read().await.get(&room) {
        let cached = cached
            .iter()
            .find(|m| m["id"] == message.as_str())
            .expect("the cached copy is kept");
        assert_eq!(cached["text"], "original");
    }

    // The author, under a renamed claim, still edits and deletes by account id.
    let mut renamed = SocketClient::connect(&app, &named(member, "member-renamed", false)).await;
    renamed.emit("join-channel", json!(room)).await;
    assert_eq!(renamed.event("channel-messages").await["channelId"], room);
    renamed
        .emit(
            "edit-message",
            json!({"channelId": room, "messageId": message, "newText": "edited"}),
        )
        .await;
    renamed.event("message-edited").await;
    let stored = state.wdb.get_message_typed(&message).await.unwrap().unwrap();
    assert_eq!(stored.content, "edited");
    renamed
        .emit(
            "delete-message",
            json!({"channelId": room, "messageId": message}),
        )
        .await;
    renamed.event("message-deleted").await;
    assert!(state.wdb.get_message_typed(&message).await.unwrap().unwrap().is_deleted);

    // Staff moderation of someone else's message is unchanged.
    let mut staff = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    staff
        .emit(
            "delete-message",
            json!({"channelId": room, "messageId": messages[1]}),
        )
        .await;
    staff.event("message-deleted").await;
    assert!(state.wdb.get_message_typed(&messages[1]).await.unwrap().unwrap().is_deleted);
}

#[tokio::test]
async fn staff_rank_cannot_rewrite_or_rename_a_server_readable_conversation() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _guest) = accounts(&state).await;
    let room = "group-staff-edit";
    state
        .wdb
        .create_group(room, "staff-edit", member, &[member, owner])
        .await
        .unwrap();
    assert!(state.is_admin(owner as i64).await, "fixture: the owner is staff");
    let app = app(&state);

    let mut author = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    author.emit("join-channel", json!(room)).await;
    assert_eq!(author.event("channel-messages").await["channelId"], room);
    author
        .emit(
            "message",
            json!({"channelId": room, "text": "original", "clientMessageId": "c1"}),
        )
        .await;
    let message = author.event("message-accepted").await["messageId"]
        .as_str()
        .unwrap()
        .to_string();
    let watermark = state.wdb.engine().projection_state().applied_commit_seq();

    // A participant with staff rank has no edit power over another
    // participant's message in a DM or group, as with delete.
    let mut staff = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    staff.emit("join-channel", json!(room)).await;
    assert_eq!(staff.event("channel-messages").await["channelId"], room);
    staff
        .emit(
            "edit-message",
            json!({"channelId": room, "messageId": message, "newText": "I agree"}),
        )
        .await;
    // Staff is in the room, so an accepted edit arrives as the broadcast.
    let mut outcome = None;
    for _ in 0..20 {
        outcome = staff
            .events
            .iter()
            .find(|event| event[0] == "edit-error" || event[0] == "message-edited")
            .cloned();
        if outcome.is_some() {
            break;
        }
        staff.barrier().await;
    }
    assert_eq!(
        state.wdb.get_message_typed(&message).await.unwrap().unwrap().content,
        "original"
    );
    assert_eq!(
        outcome.expect("an edit outcome"),
        json!(["edit-error", {"messageId": message, "error": "Cannot edit others' messages"}])
    );
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        watermark
    );

    // Nor does the REST channel settings route rename the conversation.
    let response = app
        .clone()
        .oneshot(
            Request::patch(format!("/channels/{room}"))
                .header("authorization", format!("Bearer {}", jwt(&state, &claims(owner, false))))
                .header("content-type", "application/json")
                .body(Body::from(json!({"name": "renamed", "force_spoiler": true}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let stored = state.wdb.get_channel(room).await.unwrap().unwrap();
    assert_eq!((stored.name.as_str(), stored.force_spoiler), ("staff-edit", false));
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        watermark
    );

    // The author still edits their own message.
    author
        .emit(
            "edit-message",
            json!({"channelId": room, "messageId": message, "newText": "mine"}),
        )
        .await;
    author.event("message-edited").await;
    assert_eq!(
        state.wdb.get_message_typed(&message).await.unwrap().unwrap().content,
        "mine"
    );
}

#[tokio::test]
async fn recorder_disconnect_tells_only_the_call_audience_and_own_devices() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let stranger = state.wdb.create_user("stranger", None, "registered-test-hash").await.unwrap();
    // The guest is told that the recorder leaves only because they share a room.
    let lobby = state.wdb.create_channel("lobby", ChannelKind::Text, member, false).await.unwrap();
    for uid in [member, guest] {
        state.wdb.add_channel_member(&lobby, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state);
    let member_token = jwt(&state, &claims(member, false));
    let mut recorder = SocketClient::connect(&app, &member_token).await;
    let mut other_device = SocketClient::connect(&app, &member_token).await;
    let mut peer = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut bystander = SocketClient::connect(&app, &jwt(&state, &claims(stranger, false))).await;
    let mut visitor = SocketClient::connect(&app, &jwt(&state, &claims(guest, true))).await;

    // A real direct call relationship with `peer`.
    recorder.emit("call-initiate", json!({"targetUserId": format!("user-{owner}"), "requestId": "rec-call"})).await;
    recorder.event("call-ringing").await;
    peer.event("call-incoming").await;
    // Ringing alone is not a call: only the peer's answer links the two.
    peer.emit("call-answer", json!({"callerId": format!("user-{member}")})).await;
    recorder.event("call-accepted").await;

    recorder.emit("call-recording-set-active", json!({"active": true, "scope": "direct"})).await;
    assert_eq!(recorder.event("call-recording-presence-changed").await["active"], true);
    assert_eq!(other_device.event("call-recording-presence-changed").await["active"], true);
    assert_eq!(peer.event("call-recording-presence-changed").await["active"], true);

    // One device drops while the account stays connected elsewhere.
    SocketClient::transport(&recorder.app, Method::POST, &recorder.path(), "41".into()).await;
    let stopped = other_device.event("call-recording-presence-changed").await;
    assert_eq!(stopped["active"], false);
    assert_eq!(stopped["recorder"]["userId"], format!("user-{member}"));
    assert_eq!(peer.event("call-recording-presence-changed").await["active"], false);
    for client in [&mut bystander, &mut visitor] {
        client.barrier().await;
        assert!(
            !client.events.iter().any(|event| event[0] == "call-recording-presence-changed"),
            "a socket with no call relationship received the recorder's direct-call recording state"
        );
    }

    // The last device drops: the DM peer is still told, nobody else is.
    other_device.emit("call-recording-set-active", json!({"active": true, "scope": "direct"})).await;
    assert_eq!(other_device.event("call-recording-presence-changed").await["active"], true);
    assert_eq!(peer.event("call-recording-presence-changed").await["active"], true);
    SocketClient::transport(&other_device.app, Method::POST, &other_device.path(), "41".into()).await;
    let cleared = peer.event("call-recording-presence-changed").await;
    assert_eq!(cleared["active"], false);
    assert_eq!(cleared["recorder"]["userId"], format!("user-{member}"));
    for client in [&mut bystander, &mut visitor] {
        // Control: the deliberate namespace-wide departure event arrives.
        assert_eq!(client.event("user-left").await["dbUserId"], member);
        client.barrier().await;
        assert!(
            !client.events.iter().any(|event| event[0] == "call-recording-presence-changed"),
            "a socket with no call relationship received the recorder's direct-call recording state"
        );
    }
}

/// Answering or declining on one device ends the ringing on the person's other devices, for direct
/// and group calls. Only those devices hear it, and it never ends the call that was just answered.
#[tokio::test]
async fn one_device_answers_or_declines_and_the_others_stop_ringing() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let third = state.wdb.create_user("third", None, "registered-test-hash").await.unwrap();
    let group = state.wdb.create_channel("team", ChannelKind::GroupDm, owner, false).await.unwrap();
    for uid in [owner, member, third] {
        state.wdb.add_channel_member(&group, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state);
    let mut caller = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let member_token = jwt(&state, &claims(member, false));
    let mut phone = SocketClient::connect(&app, &member_token).await;
    let mut laptop = SocketClient::connect(&app, &member_token).await;
    let mut other = SocketClient::connect(&app, &jwt(&state, &claims(third, false))).await;
    let (me, them) = (format!("user-{owner}"), format!("user-{member}"));

    for (kind, answer) in [("direct", true), ("direct", false), ("group", true), ("group", false)] {
        let what = format!("{kind}, {}", if answer { "answered" } else { "declined" });
        let (start, mut reply) = if kind == "direct" {
            (json!({"targetUserId": them, "requestId": what}), json!({"callerId": me}))
        } else {
            (json!({"channelId": group, "requestId": what}), json!({"callerId": me, "channelId": group, "requestId": what}))
        };
        caller.emit("call-initiate", start).await;
        phone.event("call-incoming").await;
        laptop.event("call-incoming").await;
        if !answer { reply["reason"] = json!("declined"); }
        phone.emit(if answer { "call-answer" } else { "call-reject" }, reply).await;
        let stopped = laptop.event("call-cancelled").await;
        assert_eq!(stopped["userId"], me, "{what}");
        assert_eq!(stopped["channelId"], if kind == "group" { json!(group) } else { Value::Null }, "{what}");
        for client in [&mut phone, &mut caller, &mut other] {
            client.barrier().await;
            assert!(!client.events.iter().any(|event| event[0] == "call-cancelled"), "{what}: told somebody else");
        }
        if kind == "direct" {
            caller.emit("call-end", json!({"participants": [them]})).await;
        } else {
            for client in [&mut phone, &mut caller] { client.emit("group-call-leave", json!({"channelId": group})).await; }
        }
        for client in [&mut caller, &mut phone, &mut laptop, &mut other] {
            client.barrier().await;
            client.events.clear();
        }
    }
    // A device that is busy with another call refuses only for itself.
    caller.emit("call-initiate", json!({"channelId": group, "requestId": "busy"})).await;
    phone.event("call-incoming").await;
    laptop.event("call-incoming").await;
    phone.emit("call-reject", json!({"callerId": me, "channelId": group, "reason": "busy"})).await;
    caller.event("group-call-invite-cleared").await;
    laptop.barrier().await;
    assert!(!laptop.events.iter().any(|event| event[0] == "call-cancelled"), "the other device stopped ringing");
}

/// Whoever comes into a room where somebody records is told at once, and hears when it ends. A
/// recording that nobody could be told about is refused, and staff who take the recorder out of the
/// room take the notice away with them.
#[tokio::test]
async fn whoever_comes_in_is_told_who_records() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let mut late = Vec::new();
    for name in ["comes later", "listens later"] {
        late.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
    }
    let room = state.wdb.create_channel("recorded room", ChannelKind::Voice, owner, false).await.unwrap();
    let group = state.wdb.create_channel("recorded group", ChannelKind::GroupDm, owner, false).await.unwrap();
    for uid in [member, late[0], late[1]] {
        for place in [&room, &group] { state.wdb.add_channel_member(place, uid, MemberRole::Member).await.unwrap(); }
    }
    let app = app(&state);
    let mut recorder = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut speaker = SocketClient::connect(&app, &jwt(&state, &claims(late[0], false))).await;
    let mut listener = SocketClient::connect(&app, &jwt(&state, &claims(late[1], false))).await;
    let mut staff = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let recorder_stable = format!("user-{member}");
    const CHANGED: &str = "call-recording-presence-changed";

    // Not in any call: there is nobody to tell, so nothing is announced.
    for scope in ["channel", "direct"] {
        recorder.emit("call-recording-set-active", json!({"active": true, "scope": scope})).await;
        recorder.barrier().await;
        assert!(!recorder.events.iter().any(|event| event[0] == CHANGED), "{scope}: announced outside a call");
    }

    recorder.emit("voice-channel-join", json!({"channelId": room})).await;
    recorder.event("voice-channel-admitted").await;
    recorder.emit("call-recording-set-active", json!({"active": true, "scope": "channel"})).await;
    assert_eq!(recorder.event(CHANGED).await["active"], true);
    for (client, how) in [(&mut speaker, "voice-channel-join"), (&mut listener, "voice-channel-subscribe")] {
        client.emit(how, json!({"channelId": room})).await;
        client.event("voice-channel-admitted").await;
        let told = client.event(CHANGED).await;
        assert_eq!((told["active"].clone(), told["channelIds"].clone()), (json!(true), json!([room])), "{how}: {told}");
        assert_eq!(told["recorder"]["userId"], recorder_stable.as_str());
    }
    staff.emit("voice-channel-kick", json!({"channelId": room, "targetUserId": recorder_stable})).await;
    for client in [&mut speaker, &mut listener] {
        let ended = client.event(CHANGED).await;
        assert_eq!((ended["active"].clone(), ended["channelIds"].clone()), (json!(false), json!([room])), "{ended}");
    }

    // The same in a group call.
    recorder.emit("call-initiate", json!({"channelId": group, "requestId": "recorded"})).await;
    recorder.event("group-call-started").await;
    recorder.emit("call-recording-set-active", json!({"active": true, "scope": "group", "channelId": group})).await;
    speaker.event("call-incoming").await;
    speaker.barrier().await;
    assert!(!speaker.events.iter().any(|event| event[0] == CHANGED), "told before coming in");
    speaker.emit("call-answer", json!({"callerId": recorder_stable, "channelId": group, "requestId": "in"})).await;
    speaker.event("group-call-admitted").await;
    let told = speaker.event(CHANGED).await;
    assert_eq!((told["active"].clone(), told["scope"].clone(), told["channelIds"].clone()), (json!(true), json!("group"), json!([group])), "{told}");
    recorder.emit("call-recording-set-active", json!({"active": false})).await;
    assert_eq!(speaker.event(CHANGED).await["active"], false);
}

/// Two rooms are recorded: the people in one learn nothing about the other. One of two devices of the
/// same person stops: the sign stays. Leaving a room takes the sign there down, also without a Stop.
#[tokio::test]
async fn a_recording_sign_is_per_room_and_stays_for_a_second_device() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let other = state.wdb.create_user("in the other room", None, "registered-test-hash").await.unwrap();
    let mut rooms = Vec::new();
    for name in ["first room", "second room"] {
        let room = state.wdb.create_channel(name, ChannelKind::Voice, owner, false).await.unwrap();
        for uid in [member, other] { state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap(); }
        rooms.push(room);
    }
    let app = app(&state);
    let token = jwt(&state, &claims(member, false));
    let mut computer = SocketClient::connect(&app, &token).await;
    let mut phone = SocketClient::connect(&app, &token).await;
    let mut first = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut second = SocketClient::connect(&app, &jwt(&state, &claims(other, false))).await;
    const CHANGED: &str = "call-recording-presence-changed";
    let record = |id: &str, active: bool| json!({"active": active, "scope": "channel", "recordingId": id});

    for (client, joins) in [
        (&mut first, vec![("voice-channel-join", 0)]), (&mut second, vec![("voice-channel-join", 1)]), (&mut phone, vec![("voice-channel-subscribe", 0)]),
        (&mut computer, vec![("voice-channel-join", 0), ("voice-channel-subscribe", 1)]),
    ] {
        for (how, room) in joins {
            client.emit(how, json!({"channelId": rooms[room]})).await;
            client.event("voice-channel-admitted").await;
        }
    }
    computer.emit("call-recording-set-active", record("computer", true)).await;
    for (client, room) in [(&mut first, 0), (&mut second, 1)] {
        let told = client.event(CHANGED).await;
        assert_eq!((&told["active"], &told["channelIds"]), (&json!(true), &json!([rooms[room]])), "{told}");
        client.barrier().await;
        assert!(!client.events.iter().any(|event| event[0] == CHANGED), "told about the other room");
    }

    // An earlier recording is over, and the word of it comes late.
    computer.emit("call-recording-set-active", record("the one before", false)).await;
    computer.barrier().await;
    for client in [&mut first, &mut second] {
        client.barrier().await;
        assert!(!client.events.iter().any(|event| event[0] == CHANGED), "the sign of the new recording stays");
    }

    phone.emit("call-recording-set-active", record("phone", true)).await;
    assert_eq!(first.event(CHANGED).await["active"], true);
    computer.emit("call-recording-set-active", record("computer", false)).await;
    assert_eq!(second.event(CHANGED).await["active"], false, "nobody records the second room any more");
    computer.barrier().await;
    first.barrier().await;
    assert!(!first.events.iter().any(|event| event[0] == CHANGED), "the phone still records");

    phone.emit("voice-channel-unsubscribe", json!({"channelId": rooms[0]})).await;
    let ended = first.event(CHANGED).await;
    assert_eq!((&ended["active"], &ended["channelIds"]), (&json!(false), &json!([rooms[0]])), "{ended}");
}

/// One person has a direct call on each of two devices. Only the one that is recorded is told, also on
/// a device that connects while it runs.
#[tokio::test]
async fn a_direct_recording_is_told_to_the_person_in_that_call() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    accounts(&state).await;
    // Who is in a direct call is remembered once per process, by account number, and the other tests here
    // use the low ones.
    let mut people = Vec::new();
    for n in 0..60 { people.push(state.wdb.create_user(&format!("person {n}"), None, "registered-test-hash").await.unwrap()); }
    let [member, owner, other] = people[57..] else { unreachable!() };
    let app = app(&state);
    let token = jwt(&state, &claims(member, false));
    let mut computer = SocketClient::connect(&app, &token).await;
    let mut phone = SocketClient::connect(&app, &token).await;
    let recorded_token = jwt(&state, &claims(owner, false));
    let mut recorded = SocketClient::connect(&app, &recorded_token).await;
    let mut elsewhere = SocketClient::connect(&app, &jwt(&state, &claims(other, false))).await;
    const CHANGED: &str = "call-recording-presence-changed";
    for (device, peer, uid) in [(&mut computer, &mut recorded, owner), (&mut phone, &mut elsewhere, other)] {
        device.emit("call-initiate", json!({"targetUserId": format!("user-{uid}"), "requestId": format!("to-{uid}")})).await;
        device.event("call-ringing").await;
        peer.event("call-incoming").await;
        peer.emit("call-answer", json!({"callerId": format!("user-{member}")})).await;
        device.event("call-accepted").await;
    }
    computer.emit("call-recording-set-active", json!({"active": true, "scope": "direct", "recordingId": "one", "peerId": format!("user-{owner}")})).await;
    assert_eq!(recorded.event(CHANGED).await["active"], true);
    let mut second_device = SocketClient::connect(&app, &recorded_token).await;
    assert_eq!(second_device.event(CHANGED).await["active"], true, "a device that connects meanwhile");
    computer.emit("call-recording-set-active", json!({"active": false, "recordingId": "one"})).await;
    for told in [&mut recorded, &mut second_device] { assert_eq!(told.event(CHANGED).await["active"], false); }
    // That call is over, the other one goes on: nobody else is told in its place.
    recorded.emit("call-end", json!({"participants": [format!("user-{member}")]})).await;
    computer.event("call-ended").await;
    computer.emit("call-recording-set-active", json!({"active": true, "scope": "direct", "recordingId": "two", "peerId": format!("user-{owner}")})).await;
    computer.barrier().await;
    elsewhere.barrier().await;
    assert!(!elsewhere.events.iter().any(|event| event[0] == CHANGED), "told of a call they are not in");
}

/// Starts the same recording again and again until the server says no, because the line of somebody in
/// the call is full.
async fn start_until_no(recorder: &mut SocketClient, record: Value) {
    for _ in 0..200 {
        let answer = recorder.asked("call-recording-set-active", record.clone()).await;
        if answer["ok"] != true { return assert_eq!(answer["error"], "not everybody could be told", "{answer}"); }
        recorder.events.clear();
    }
    panic!("it always said yes");
}

/// A page that can say so is asked whether the sign is up, and the one who records gets no yes before.
#[tokio::test]
async fn a_recording_begins_when_the_others_see_the_sign() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let room = state.wdb.create_channel("room far away", ChannelKind::Voice, owner, false).await.unwrap();
    state.wdb.add_channel_member(&room, member, MemberRole::Member).await.unwrap();
    let app = app(&state);
    let showing = json!({"token": jwt(&state, &claims(owner, false)), "showsRecording": true});
    let mut recorder = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut other = SocketClient::connect_as(&app, showing.clone()).await;
    // It never answers, but isn't in the call.
    let _asleep = SocketClient::connect_as(&app, showing).await;
    for client in [&mut recorder, &mut other] {
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        client.event("voice-channel-admitted").await;
    }
    const CHANGED: &str = "call-recording-presence-changed";
    let record = |id: &str, active: bool| json!({"active": active, "scope": "channel", "recordingId": id});

    let answer = recorder.asked("call-recording-set-active", record("one", true)).await;
    assert_eq!((&answer["ok"], &answer["error"]), (&json!(false), &json!("not everybody could be told")), "{answer}");
    recorder.asked("call-recording-set-active", record("one", false)).await;
    for active in [true, false] { assert_eq!(other.event(CHANGED).await["active"], active); }

    other.answers = true;
    let (answer, sign) = tokio::join!(recorder.asked("call-recording-set-active", record("two", true)), other.event(CHANGED));
    assert_eq!((&answer["ok"], &answer["rooms"], &sign["active"]), (&json!(true), &json!([room]), &json!(true)), "{answer}");

    // It is up: announcing the same recording again waits for nobody.
    other.answers = false;
    assert_eq!(recorder.asked("call-recording-set-active", record("two", true)).await["ok"], true);
    // After a stop it is down, and the next one asks again.
    recorder.asked("call-recording-set-active", record("two", false)).await;
    assert_eq!(recorder.asked("call-recording-set-active", record("three", true)).await["ok"], false);

    // Whoever leaves meanwhile isn't waited for.
    recorder.asked("call-recording-set-active", record("three", false)).await;
    other.barrier().await;
    other.events.clear();
    let (answer, ()) = tokio::join!(recorder.asked("call-recording-set-active", record("four", true)), async {
        other.event(CHANGED).await;
        SocketClient::transport(&other.app, Method::POST, &other.path(), "41".into()).await;
    });
    assert_eq!(answer["ok"], true, "{answer}");

    // Back in the room they hear who records there now, and after a stop that nobody does.
    for recorders in [json!([format!("user-{member}")]), json!([])] {
        let mut back = SocketClient::connect_as(&app, json!({"token": jwt(&state, &claims(owner, false))})).await;
        back.emit("voice-channel-join", json!({"channelId": room})).await;
        assert_eq!(back.event("call-recording-recorders").await, json!({"channelId": room, "recorders": recorders}));
        SocketClient::transport(&back.app, Method::POST, &back.path(), "41".into()).await;
        recorder.asked("call-recording-set-active", record("four", false)).await;
    }
}

/// In a direct call only the device in the call has to show the sign, whoever of the two records.
#[tokio::test]
async fn a_direct_recording_waits_for_no_other_device() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    accounts(&state).await;
    // Account numbers no other test here uses for a direct call.
    let mut people = Vec::new();
    for n in 0..68 { people.push(state.wdb.create_user(&format!("person {n}"), None, "registered-test-hash").await.unwrap()); }
    let app = app(&state);
    let showing = |uid: u64| json!({"token": jwt(&state, &claims(uid, false)), "showsRecording": true});
    for (caller, called, caller_records) in [(people[64], people[65], false), (people[66], people[67], true)] {
        let mut calls = SocketClient::connect_as(&app, showing(caller)).await;
        let mut takes = SocketClient::connect_as(&app, showing(called)).await;
        let _asleep = (SocketClient::connect_as(&app, showing(caller)).await, SocketClient::connect_as(&app, showing(called)).await);
        calls.emit("call-initiate", json!({"targetUserId": format!("user-{called}"), "requestId": "one"})).await;
        calls.event("call-ringing").await;
        takes.event("call-incoming").await;
        takes.emit("call-answer", json!({"callerId": format!("user-{caller}")})).await;
        calls.event("call-accepted").await;
        let (recorder, other, peer) = if caller_records { (&mut calls, &mut takes, called) } else { (&mut takes, &mut calls, caller) };
        let record = |id: &str| json!({"active": true, "scope": "direct", "recordingId": format!("{id}-by-{peer}"), "peerId": format!("user-{peer}")});
        assert_eq!(recorder.asked("call-recording-set-active", record("one")).await["ok"], false, "the device in the call has not said it");
        // Fetched, and still not answered.
        other.barrier().await;
        other.events.clear();
        other.answers = true;
        let (answer, _) = tokio::join!(recorder.asked("call-recording-set-active", record("two")), other.event_within("call-recording-presence-changed", Duration::from_secs(3)));
        assert_eq!(answer["ok"], true, "{answer}");
    }
}

/// The same in a direct call, whoever of the two records.
#[tokio::test]
async fn a_direct_recording_waits_for_the_other_one_in_the_call() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    accounts(&state).await;
    // Account numbers no other test here uses for a direct call.
    let mut people = Vec::new();
    for n in 0..64 { people.push(state.wdb.create_user(&format!("person {n}"), None, "registered-test-hash").await.unwrap()); }
    let app = app(&state);
    for (caller, called, caller_records) in [(people[60], people[61], false), (people[62], people[63], true)] {
        let mut calls = SocketClient::connect(&app, &jwt(&state, &claims(caller, false))).await;
        let mut takes = SocketClient::connect(&app, &jwt(&state, &claims(called, false))).await;
        calls.emit("call-initiate", json!({"targetUserId": format!("user-{called}"), "requestId": "one"})).await;
        calls.event("call-ringing").await;
        takes.event("call-incoming").await;
        takes.emit("call-answer", json!({"callerId": format!("user-{caller}")})).await;
        calls.event("call-accepted").await;
        let (recorder, peer) = if caller_records { (&mut calls, called) } else { (&mut takes, caller) };
        start_until_no(recorder, json!({"active": true, "scope": "direct", "recordingId": format!("by-{peer}"), "peerId": format!("user-{peer}")})).await;
    }
}

/// Somebody in the call has a line that takes nothing more: nothing is recorded before they are told.
/// Afterwards they are told how things are by then. And a stop that came first keeps its start out.
#[tokio::test]
async fn a_recording_waits_for_somebody_who_cannot_be_told() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let room = state.wdb.create_channel("slow room", ChannelKind::Voice, owner, false).await.unwrap();
    state.wdb.add_channel_member(&room, member, MemberRole::Member).await.unwrap();
    let app = app(&state);
    let other_token = jwt(&state, &claims(owner, false));
    let mut recorder = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut other = SocketClient::connect(&app, &other_token).await;
    // A second device of the other person, which is not in the call and never fetches anything.
    let _asleep = SocketClient::connect(&app, &other_token).await;
    for client in [&mut recorder, &mut other] {
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        client.event("voice-channel-admitted").await;
    }
    const CHANGED: &str = "call-recording-presence-changed";
    let record = |id: &str, active: bool| json!({"active": active, "scope": "channel", "recordingId": id});

    // Nobody fetches for `other` meanwhile, so its line fills up.
    start_until_no(&mut recorder, record("one", true)).await;
    assert_eq!(recorder.asked("call-recording-set-active", record("one", false)).await["ok"], true);
    // Many old ones were waiting. The last word is that nobody records.
    async fn last_word(client: &mut SocketClient, active: bool) {
        for _ in 0..20 {
            client.barrier().await;
            if client.events.iter().rev().find(|event| event[0] == CHANGED).is_some_and(|event| event[1]["active"] == active) { return; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the last word is not {active}: {:?}", client.events.last());
    }
    last_word(&mut other, false).await;

    assert_eq!(recorder.asked("call-recording-set-active", record("one", true)).await["error"], "this recording is over");
    // The line is free again. The device that sleeps still can't be told, and holds nothing up.
    let answer = recorder.asked("call-recording-set-active", record("two", true)).await;
    assert_eq!((&answer["ok"], &answer["rooms"]), (&json!(true), &json!([room])), "{answer}");
    last_word(&mut other, true).await;
}

/// Which recordings run is remembered once per process, and every test server calls its first room
/// `ch_a`: without this, one of these tests hears of another's, also of one that is over.
async fn no_other_recordings() -> tokio::sync::MutexGuard<'static, ()> {
    static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let alone = ONE_AT_A_TIME.lock().await;
    wabi_server::socketio::recording_presence_forget_all();
    alone
}

/// The recorder's connection breaks: the sign stays for the others, and for whoever comes in
/// meanwhile, until the recorder stops over a new connection or stays away too long.
#[tokio::test]
async fn the_recording_sign_outlives_a_short_drop() {
    let _alone = no_other_recordings().await;
    const LASTS: Duration = Duration::from_secs(6);
    wabi_server::socketio::RECORDING_SIGN_OUTLIVES_CONNECTION_MS.store(LASTS.as_millis() as u64, std::sync::atomic::Ordering::Relaxed);
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let late = state.wdb.create_user("late", None, "registered-test-hash").await.unwrap();
    let room = state.wdb.create_channel("recorded room", ChannelKind::Voice, owner, false).await.unwrap();
    for uid in [member, late] { state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap(); }
    let app = app(&state);
    let token = jwt(&state, &claims(member, false));
    const CHANGED: &str = "call-recording-presence-changed";
    let recording = json!({"active": true, "scope": "channel", "recordingId": "one"});
    let join = json!({"channelId": room});

    let mut recorder = SocketClient::connect(&app, &token).await;
    let mut other = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    for client in [&mut recorder, &mut other] {
        client.emit("voice-channel-join", join.clone()).await;
        client.event("voice-channel-admitted").await;
    }
    recorder.emit("call-recording-set-active", recording.clone()).await;
    assert_eq!(other.event(CHANGED).await["active"], true);
    SocketClient::transport(&recorder.app, Method::POST, &recorder.path(), "41".into()).await;
    other.event("voice-channel-user-left").await;
    let mut newcomer = SocketClient::connect(&app, &jwt(&state, &claims(late, false))).await;
    newcomer.emit("voice-channel-join", join.clone()).await;
    assert_eq!(newcomer.event(CHANGED).await["active"], true, "told while the recorder is away");

    // Back over a new connection: first not in the room yet, then in it.
    let mut back = SocketClient::connect(&app, &token).await;
    back.emit("call-recording-set-active", recording.clone()).await;
    back.barrier().await;
    for client in [&mut other, &mut newcomer] {
        client.barrier().await;
        assert!(!client.events.iter().any(|event| event[0] == CHANGED && event[1]["active"] == false), "the sign went off");
    }
    back.emit("voice-channel-join", join.clone()).await;
    back.event("voice-channel-admitted").await;
    back.emit("call-recording-set-active", recording).await;
    for client in [&mut other, &mut newcomer] { assert_eq!(client.event(CHANGED).await["active"], true); }
    // The old connection's time runs out: nothing happens to the recording that goes on.
    tokio::time::sleep(LASTS + Duration::from_millis(500)).await;
    for client in [&mut other, &mut newcomer] {
        client.barrier().await;
        assert!(!client.events.iter().any(|event| event[0] == CHANGED), "the sign went off");
    }

    // Away for good: it ends by itself, for everybody who was told.
    SocketClient::transport(&back.app, Method::POST, &back.path(), "41".into()).await;
    other.event("voice-channel-user-left").await;
    for client in [&mut other, &mut newcomer] { assert_eq!(client.event(CHANGED).await["active"], false); }
}

#[tokio::test]
async fn recording_stop_and_scope_change_reach_the_audience_that_saw_it_start() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let listener = state.wdb.create_user("listener", None, "registered-test-hash").await.unwrap();
    let outsider = state.wdb.create_user("outsider", None, "registered-test-hash").await.unwrap();
    let room = state.wdb.create_channel("recorded voice room", ChannelKind::Voice, owner, false).await.unwrap();
    for uid in [member, listener] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state);
    let mut recorder = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut audience = SocketClient::connect(&app, &jwt(&state, &claims(listener, false))).await;
    let mut bystander = SocketClient::connect(&app, &jwt(&state, &claims(outsider, false))).await;
    for client in [&mut recorder, &mut audience] {
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        assert_eq!(client.event("voice-channel-admitted").await["channelId"], room.as_str());
    }
    let recorder_stable = format!("user-{member}");

    // (1) The room is told the recording started.
    recorder.emit("call-recording-set-active", json!({"active": true, "scope": "channel"})).await;
    let started = audience.event("call-recording-presence-changed").await;
    assert_eq!((started["active"].clone(), started["scope"].clone()), (json!(true), json!("channel")), "{started}");
    assert_eq!(started["recorder"]["userId"], recorder_stable.as_str());

    // (2) An explicit stop reaches the same audience.
    recorder.emit("call-recording-set-active", json!({"active": false})).await;
    recorder.barrier().await;
    audience.barrier().await;
    let stopped = audience.event("call-recording-presence-changed").await;
    assert_eq!((stopped["active"].clone(), stopped["scope"].clone()), (json!(false), json!("channel")), "{stopped}");
    assert_eq!(stopped["recorder"]["userId"], recorder_stable.as_str());
    assert_eq!(stopped["channelIds"], json!([room]));

    // (3) A scope change withdraws the channel badge from the same audience.
    recorder.emit("call-recording-set-active", json!({"active": true, "scope": "channel"})).await;
    assert_eq!(audience.event("call-recording-presence-changed").await["active"], true);
    recorder.emit("call-recording-set-active", json!({"active": true, "scope": "direct"})).await;
    recorder.barrier().await;
    audience.barrier().await;
    let withdrawn = audience.event("call-recording-presence-changed").await;
    assert_eq!((withdrawn["active"].clone(), withdrawn["scope"].clone()), (json!(false), json!("channel")), "{withdrawn}");
    assert_eq!(withdrawn["channelIds"], json!([room]));

    // (4) A socket with no call relationship heard none of it.
    bystander.barrier().await;
    assert!(
        !bystander.events.iter().any(|event| event[0] == "call-recording-presence-changed"),
        "a socket with no call relationship received recording state: {:?}", bystander.events
    );
}

#[tokio::test]
async fn recording_reannouncement_keeps_the_audience_told_earlier() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let listener = state.wdb.create_user("listener", None, "registered-test-hash").await.unwrap();
    let room = state.wdb.create_channel("recorded voice room", ChannelKind::Voice, owner, false).await.unwrap();
    for uid in [member, listener] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state);
    let mut recorder = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut audience = SocketClient::connect(&app, &jwt(&state, &claims(listener, false))).await;
    for client in [&mut recorder, &mut audience] {
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        assert_eq!(client.event("voice-channel-admitted").await["channelId"], room.as_str());
    }

    recorder.emit("call-recording-set-active", json!({"active": true, "scope": "channel"})).await;
    assert_eq!(audience.event("call-recording-presence-changed").await["active"], true);

    // The listener leaves the call relationship, then the recorder re-announces
    // the same recording: the new audience scan no longer finds the listener,
    // so only the remembered audience can carry the stop to them.
    audience.emit("voice-channel-leave", json!({"channelId": room})).await;
    audience.barrier().await;
    recorder.emit("call-recording-set-active", json!({"active": true, "scope": "channel"})).await;
    recorder.barrier().await;
    audience.barrier().await;
    audience.events.retain(|event| event[0] != "call-recording-presence-changed");

    recorder.emit("call-recording-set-active", json!({"active": false})).await;
    recorder.barrier().await;
    audience.barrier().await;
    let stopped = audience.event("call-recording-presence-changed").await;
    assert_eq!((stopped["active"].clone(), stopped["scope"].clone()), (json!(false), json!("channel")), "{stopped}");
    assert_eq!(stopped["channelIds"], json!([room]));
}

#[tokio::test]
async fn ban_broadcast_names_the_account_but_not_the_staff_reason_or_actor() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let stranger = state.wdb.create_user("stranger", None, "registered-test-hash").await.unwrap();
    let room = state.wdb.create_channel("reported", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.add_channel_member(&room, member, MemberRole::Member).await.unwrap();
    let app = app(&state);
    let owner_token = jwt(&state, &claims(owner, false));
    let mut staff = SocketClient::connect(&app, &owner_token).await;
    let mut author = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut visitor = SocketClient::connect(&app, &jwt(&state, &claims(guest, true))).await;
    let assert_public = |event: &Value, target: u64| {
        assert_eq!(event["targetUserId"], target);
        assert!(event.get("reason").is_none(), "user-banned carries the staff reason: {event}");
        assert!(event.get("bannedByUserId").is_none(), "user-banned names the acting staff member: {event}");
    };

    // Socket ban: the requester still gets the reason in its own ack.
    staff.emit("admin-ban-user", json!({
        "requestId": "public-ban", "targetUserId": stranger, "reason": "socket reason canary"
    })).await;
    assert_eq!(staff.event("admin-ban-success").await["reason"], "socket reason canary");
    assert_public(&author.event("user-banned").await, stranger);
    assert_public(&staff.event("user-banned").await, stranger);

    // Report case action ban.
    author.emit("message", json!({"channelId": room, "text": "reported", "clientMessageId": "r1"})).await;
    let message = author.event("message-accepted").await["messageId"].as_str().unwrap().to_string();
    let request = |path: String, body: Value| Request::post(path)
        .header("authorization", format!("Bearer {owner_token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string())).unwrap();
    let response = app.clone().oneshot(request("/server-center/reports".into(),
        json!({"channelId": room, "messageId": message, "reason": "spam"}))).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let report: Value = serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
    let report_id = report["report"]["id"].as_str().unwrap();
    let response = app.clone().oneshot(request(format!("/server-center/reports/{report_id}/action"),
        json!({"kind": "server_ban", "reason": "case reason canary"}))).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(state.get_blacklist().await.unwrap().is_user_banned(member as i64).await.is_some());
    assert_public(&staff.event("user-banned").await, member);

    let assert_unban_public = |event: &Value, target: u64| {
        assert_eq!(event["targetUserId"], target);
        assert!(event.get("unbannedByUserId").is_none(), "user-unbanned names the acting staff member: {event}");
    };

    // Socket unban: the requester has its own ack, so the broadcast names no actor.
    staff.emit("admin-unban-user", json!({"requestId": "public-unban", "targetUserId": stranger})).await;
    staff.event("admin-unban-success").await;
    assert_unban_public(&staff.event("user-unbanned").await, stranger);

    // Report case action: lift the server ban applied above.
    let response = app.clone().oneshot(request(format!("/server-center/reports/{report_id}/action"),
        json!({"kind": "lift_server_ban", "reason": "lift canary"}))).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(state.get_blacklist().await.unwrap().is_user_banned(member as i64).await.is_none());
    assert_unban_public(&staff.event("user-unbanned").await, member);

    // A guest hears nothing about what staff did to a named member (answer 6).
    visitor.barrier().await;
    assert!(!visitor.events.iter().any(|event| event[0] == "user-banned" || event[0] == "user-unbanned"), "{:?}", visitor.events);
}

async fn call(app: &Router, method: Method, path: &str, token: &str, body: Value) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(path).header("authorization", format!("Bearer {token}"));
    let body = if body.is_null() { Body::empty() } else {
        builder = builder.header("content-type", "application/json");
        Body::from(body.to_string())
    };
    let response = app.clone().oneshot(builder.body(body).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// The owner reports the member's message in a text room; returns the room and the report id.
async fn reported_member_message(state: &Arc<AppState>, app: &Router, owner: u64, member: u64) -> (String, String) {
    let room = state.wdb.create_channel("reported", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.add_channel_member(&room, member, MemberRole::Member).await.unwrap();
    let message = state.wdb.send_message(&room, member, "reported words", false, &[]).await.unwrap();
    let (status, body) = call(app, Method::POST, "/server-center/reports", &jwt(state, &claims(owner, false)),
        json!({"channelId": room, "messageId": message, "reason": "spam"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    (room, body["report"]["id"].as_str().unwrap().to_string())
}

async fn report_by_id(state: &AppState, app: &Router, owner: u64, id: &str) -> Value {
    let (status, body) = call(app, Method::GET, "/server-center/reports", &jwt(state, &claims(owner, false)), Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["reports"].as_array().unwrap().iter().find(|report| report["id"] == id).cloned()
        .unwrap_or_else(|| panic!("report {id} is missing: {body}"))
}

/// The report queue is staff-only: a member, a guest and a guest session
/// carrying a moderator's or the owner's id are refused, a moderator reads it.
#[tokio::test]
async fn report_queue_is_staff_only() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let app = app(&state);
    let moderator = staff_account(&state, "moderator", "Moderator", owner).await;
    let (_, report_id) = reported_member_message(&state, &app, owner, member).await;

    // A guest session carrying a staff id passes the role check, so only
    // staff_auth's is_guest refusal stops it.
    for token in [
        jwt(&state, &claims(member, false)),
        jwt(&state, &claims(guest, true)),
        jwt(&state, &claims(moderator, true)),
        jwt(&state, &claims(owner, true)),
    ] {
        let (status, body) = call(&app, Method::GET, "/server-center/reports", &token, Value::Null).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(body["error"], "Staff access required");
        assert!(body.get("reports").is_none(), "a refused caller read the queue: {body}");
    }

    let (status, body) = call(&app, Method::GET, "/server-center/reports", &jwt(&state, &claims(moderator, false)), Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["reports"].as_array().unwrap().iter().any(|report| report["id"] == report_id.as_str()), "{body}");
}

/// Safety rules are admin-only: a member's save is refused and the policy
/// is unchanged; the owner's same save succeeds.
#[tokio::test]
async fn safety_rules_are_admin_only() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _guest) = accounts(&state).await;
    let app = app(&state);
    let owner_token = jwt(&state, &claims(owner, false));
    let forged = json!({"enabled": true, "rules": [{
        "id": "x", "enabled": true, "name": "forged", "pattern": "canary", "match": "contains",
        "caseSensitive": false, "action": "flag", "timeoutMinutes": null, "reason": null
    }]});
    let (status, before) = call(&app, Method::GET, "/server-center/safety", &owner_token, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{before}");

    let (status, body) = call(&app, Method::PUT, "/server-center/safety", &jwt(&state, &claims(member, false)), forged.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"], "Admin access required");
    let (status, after) = call(&app, Method::GET, "/server-center/safety", &owner_token, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{after}");
    assert_eq!(after, before, "a refused save changed the safety policy");

    let (status, body) = call(&app, Method::PUT, "/server-center/safety", &owner_token, forged).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["policy"]["rules"][0]["pattern"], "canary", "{body}");
}

/// A moderator may act on a report about a member, but a server ban is for
/// administrators: the refusal bans nobody, records no action and announces
/// nothing.
#[tokio::test]
async fn moderator_cannot_server_ban_from_a_report_but_can_time_out_a_member() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let app = app(&state);
    let moderator = staff_account(&state, "moderator", "Moderator", owner).await;
    let moderator_token = jwt(&state, &claims(moderator, false));
    let (room, report_id) = reported_member_message(&state, &app, owner, member).await;
    let mut observer = connect_guest(&app, &state, guest).await;
    observer.barrier().await;
    observer.events.clear();
    let action = format!("/server-center/reports/{report_id}/action");

    let (status, body) = call(&app, Method::POST, &action, &moderator_token,
        json!({"kind": "server_ban", "reason": "mod canary"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"], "Only administrators can ban an account from the server");
    assert!(state.get_blacklist().await.unwrap().is_user_banned(member as i64).await.is_none());
    assert_eq!(report_by_id(&state, &app, owner, &report_id).await["actions"], json!([]));
    observer.barrier().await;
    assert!(!observer.events.iter().any(|event| event[0] == "user-banned"), "a refused server ban was broadcast");

    let (status, body) = call(&app, Method::POST, &action, &moderator_token,
        json!({"kind": "channel_timeout", "minutes": 5, "reason": "mod ok"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(state.get_blacklist().await.unwrap().is_channel_timed_out(&room, member as i64).await.is_some());
    assert!(state.get_blacklist().await.unwrap().is_user_banned(member as i64).await.is_none());
}

/// Removing a preserved report snapshot is for the owner alone: a moderator
/// and a non-owner administrator are refused and the evidence stays.
#[tokio::test]
async fn only_the_owner_removes_preserved_report_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _guest) = accounts(&state).await;
    let app = app(&state);
    let moderator = staff_account(&state, "moderator", "Moderator", owner).await;
    let admin = staff_account(&state, "admin", "Admin", owner).await;
    let (_, report_id) = reported_member_message(&state, &app, owner, member).await;
    let evidence = format!("/server-center/reports/{report_id}/evidence");
    let intact = |report: &Value| {
        assert!(report["messageSnapshot"].as_str().is_some_and(|snapshot| !snapshot.is_empty()), "{report}");
        assert!(report["evidenceDeletedAt"].is_null(), "{report}");
    };
    intact(&report_by_id(&state, &app, owner, &report_id).await);

    for (actor, error) in [
        (moderator, "Admin access required"),
        (admin, "Only the server owner can remove preserved report snapshots"),
    ] {
        let (status, body) = call(&app, Method::DELETE, &evidence, &jwt(&state, &claims(actor, false)), Value::Null).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(body["error"], error);
        intact(&report_by_id(&state, &app, owner, &report_id).await);
    }

    let (status, body) = call(&app, Method::DELETE, &evidence, &jwt(&state, &claims(owner, false)), Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"success": true}));
    let report = report_by_id(&state, &app, owner, &report_id).await;
    assert_eq!(report["messageSnapshot"], "", "{report}");
    assert!(report["evidenceDeletedAt"].is_string(), "{report}");
}

async fn put_voice_policy(state: &Arc<AppState>, app: &Router, owner: u64, channel: &str, settings: Value) {
    let response = app.clone().oneshot(Request::put(format!("/voice-policy/{channel}"))
        .header("authorization", format!("Bearer {}", jwt(state, &claims(owner, false))))
        .header("content-type", "application/json")
        .body(Body::from(json!({"voiceSettings": settings}).to_string())).unwrap()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test(flavor = "current_thread")]
async fn self_move_cannot_bypass_destination_listen_only_policy() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let open = unique_relay_channel(&state, "open source", owner).await;
    let stage = unique_relay_channel(&state, "listen-only stage", owner).await;
    for channel in [&open, &stage] {
        for uid in [member, owner] {
            state.wdb.add_channel_member(channel, uid, MemberRole::Member).await.unwrap();
        }
    }
    let app = app(&state);
    put_voice_policy(&state, &app, owner, &stage, json!({"entryMode": "listen_only"})).await;
    let mut mover = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut listener = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let session = format!("channel:{stage}");
    listener.emit("voice-channel-join", json!({"channelId": stage})).await;
    // The room is listen-only from now on, so the owner and admins speak there.
    assert_eq!(listener.event("voice-channel-admitted").await["listeningOnly"], false);
    listener.emit("join-wabidb-call", json!({"channelId": stage, "sessionId": session, "requestId": "l"})).await;
    listener.event("wabidb-call-joined").await;

    mover.emit("voice-channel-join", json!({"channelId": open})).await;
    assert_eq!(mover.event("voice-channel-admitted").await["listeningOnly"], false);
    mover.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": stage})).await;
    // The self-move itself still succeeds; it only lands as a listener.
    mover.event("breakout-user-moved").await;
    mover.emit("join-wabidb-call", json!({"channelId": stage, "sessionId": session, "requestId": "m"})).await;
    mover.event("wabidb-call-joined").await;
    for (seq, kind) in ["audio", "video"].into_iter().enumerate() {
        mover.emit("wabidb-media", json!({"sessionId": session, "kind": kind, "seq": seq, "data": "stage-bypass"})).await;
    }
    listener.barrier().await;
    assert!(
        !listener.events.iter().any(|event| event[0] == "wabidb-media" && event[1]["data"] == "stage-bypass"),
        "a self-move published into a listen-only room: {:?}",
        listener.events
    );
}

#[tokio::test(flavor = "current_thread")]
async fn self_move_respects_destination_capacity_but_moderators_may_still_move_members() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let open = unique_relay_channel(&state, "open source", owner).await;
    let full = unique_relay_channel(&state, "one-seat room", owner).await;
    for channel in [&open, &full] {
        for uid in [member, owner] {
            state.wdb.add_channel_member(channel, uid, MemberRole::Member).await.unwrap();
        }
    }
    let app = app(&state);
    put_voice_policy(&state, &app, owner, &full, json!({"userLimit": 1})).await;
    let mut mover = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut moderator = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    moderator.emit("voice-channel-join", json!({"channelId": full})).await;
    moderator.event("voice-channel-admitted").await;
    mover.emit("voice-channel-join", json!({"channelId": open})).await;
    mover.event("voice-channel-admitted").await;

    mover.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": full})).await;
    mover.barrier().await;
    assert!(
        !mover.events.iter().any(|event| event[0] == "breakout-user-moved" || event[0] == "voice-self-moved"),
        "a self-move overfilled a full room: {:?}",
        mover.events
    );
    assert_eq!(mover.event("move-user-to-voice-channel-error").await["code"], "voice_full");
    let rosters = |client: &SocketClient, channel: &str| client.events.iter()
        .filter(|event| event[0] == "voice-channel-state" && event[1]["channelId"] == channel)
        .map(|event| event[1]["members"].as_array().unwrap().len()).last();
    assert_ne!(rosters(&mover, &full), Some(2), "{:?}", mover.events);

    // A moderator's relocation is a staff decision and is not capacity-gated.
    moderator.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": full})).await;
    moderator.event("breakout-user-moved").await;
    assert_eq!(mover.event("voice-self-moved").await["toChannelId"], full);
}

#[tokio::test]
async fn channel_ban_in_voice_parent_evicts_existing_breakout_child_receivers() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let retained = state
        .wdb
        .create_user("retained breakout member", None, "registered-test-hash")
        .await
        .unwrap();
    let parent = state
        .wdb
        .create_channel("banned parent", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    for uid in [member, retained] {
        state
            .wdb
            .add_channel_member(&parent, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let app = app(&state);
    let mut moderator = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut allowed = SocketClient::connect(&app, &jwt(&state, &claims(retained, false))).await;
    let mut banned = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    moderator
        .emit(
            "create-breakout-rooms",
            json!({"parentChannelId": parent, "roomCount": 1}),
        )
        .await;
    let rooms = moderator.event("breakout-rooms-created").await;
    let child = rooms["rooms"][0]["id"].as_str().unwrap().to_string();
    for client in [&mut moderator, &mut allowed, &mut banned] {
        client.emit("join-channel", json!(child)).await;
        assert_eq!(client.event("channel-messages").await["channelId"], child.as_str());
    }
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&parent, member as i64, "parent channel ban", None)
        .await
        .unwrap();
    let io = state.socket_io().unwrap();
    wabi_server::socketio::evict_channel_user(&io, &state, &parent, member as i64).await;
    assert!(
        wabi_server::channel_access::require_access(&state, member as i64, &child)
            .await
            .is_err()
    );
    let receiver = io
        .sockets()
        .into_iter()
        .find(|socket| socket.id.to_string() == banned.socket_id)
        .unwrap();
    assert!(
        !receiver.rooms().iter().any(|room| room.as_ref() == child.as_str()),
        "a socket banned in the Voice parent must leave its existing breakout child room"
    );
    banned.barrier().await;
    banned.events.clear();
    moderator
        .emit(
            "message",
            json!({"channelId": child, "text": "after parent ban",
        "clientMessageId": "after-parent-ban"}),
        )
        .await;
    moderator.event("message-accepted").await;
    assert_eq!(
        allowed.event("message").await["message"]["text"],
        "after parent ban"
    );
    banned.barrier().await;
    assert!(
        !banned
            .events
            .iter()
            .any(|event| event[0] == "message" && event[1]["channelId"] == child.as_str()),
        "banned-in-parent receiver still got breakout messages: {:?}",
        banned.events
    );
    // The retained member still holds the child room after the eviction.
    let kept = io
        .sockets()
        .into_iter()
        .find(|socket| socket.id.to_string() == allowed.socket_id)
        .unwrap();
    assert!(kept.rooms().iter().any(|room| room.as_ref() == child.as_str()));
}

#[tokio::test]
async fn channel_eviction_removes_the_evicted_socket_from_the_channel_game_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    state.set_addon_enabled("game-sync", true).await.unwrap();
    let channel = state
        .wdb
        .create_channel("game channel", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for uid in [owner, member] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let app = app(&state);
    let mut player = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut banned = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    for client in [&mut player, &mut banned] {
        client.emit("game:join", json!({"channelId": channel})).await;
        assert_eq!(client.event("game:state").await["channelId"], channel.as_str());
    }
    let game_room = format!("game:{channel}");
    let io = state.socket_io().unwrap();
    let socket_of = |id: &str| {
        io.sockets()
            .into_iter()
            .find(|socket| socket.id.to_string() == id)
            .unwrap()
    };
    assert!(socket_of(&banned.socket_id)
        .rooms()
        .iter()
        .any(|room| room.as_ref() == game_room));
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&channel, member as i64, "game channel ban", None)
        .await
        .unwrap();
    wabi_server::socketio::evict_channel_user(&io, &state, &channel, member as i64).await;
    assert!(
        !socket_of(&banned.socket_id)
            .rooms()
            .iter()
            .any(|room| room.as_ref() == game_room),
        "an evicted socket must leave the channel's game room"
    );
    assert!(socket_of(&player.socket_id)
        .rooms()
        .iter()
        .any(|room| room.as_ref() == game_room));

    // A later broadcast to the room reaches the remaining player only.
    banned.events.clear();
    player
        .emit("game:create", json!({"channelId": channel, "size": 9}))
        .await;
    let created = player.event("game:state").await;
    assert_eq!(created["status"], "waiting", "{created}");
    banned.barrier().await;
    assert!(
        banned.events.iter().all(|event| event[0] != "game:state"),
        "an evicted socket must not receive later game:state broadcasts: {:?}",
        banned.events
    );
}

#[tokio::test]
async fn group_kick_removes_the_removed_socket_from_the_group_game_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let bob = state
        .wdb
        .create_user("bob", None, "registered-test-hash")
        .await
        .unwrap();
    state.set_addon_enabled("game-sync", true).await.unwrap();
    let group = format!("group-{}", uuid::Uuid::new_v4());
    let revision = state
        .wdb
        .create_group(&group, "go night", owner, &[owner, bob, member])
        .await
        .unwrap();
    let app = app(&state);
    let mut alice = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut bobby = SocketClient::connect(&app, &jwt(&state, &claims(bob, false))).await;
    let mut mallory = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    for client in [&mut alice, &mut bobby, &mut mallory] {
        client.emit("game:join", json!({"channelId": group})).await;
        assert_eq!(client.event("game:state").await["channelId"], group.as_str());
    }
    alice
        .emit("game:create", json!({"channelId": group, "size": 9}))
        .await;
    // Before the kick every member of the room receives the new game.
    for client in [&mut alice, &mut bobby, &mut mallory] {
        let created = client.event("game:state").await;
        assert_eq!(created["status"], "waiting", "{created}");
    }
    let game_room = format!("game:{group}");
    let io = state.socket_io().unwrap();
    let socket_of = |id: &str| {
        io.sockets()
            .into_iter()
            .find(|socket| socket.id.to_string() == id)
            .unwrap()
    };
    let in_game_room = |id: &str| {
        socket_of(id)
            .rooms()
            .iter()
            .any(|room| room.as_ref() == game_room)
    };
    assert!(in_game_room(&mallory.socket_id));

    let request_id = uuid::Uuid::new_v4().to_string();
    alice
        .emit(
            "kick-group-member",
            json!({"channelId": group, "requestId": request_id,
                "expectedRevision": revision.to_string(),
                "targetUserId": format!("user-{member}")}),
        )
        .await;
    let result = alice.event("group-operation-result").await;
    assert_eq!(result["ok"], true, "{result}");
    mallory.event("group-removed").await;
    // What mallory received before the kick was legitimate.
    mallory.events.clear();

    assert!(
        !in_game_room(&mallory.socket_id),
        "a removed group member must leave the group's game room"
    );
    // Only the room is left: the remaining members keep their room and the
    // game they were playing.
    assert!(in_game_room(&alice.socket_id));
    assert!(in_game_room(&bobby.socket_id));
    bobby.emit("game:join", json!({"channelId": group})).await;
    let session = bobby.event("game:state").await;
    assert_eq!(session["status"], "waiting", "{session}");
    assert_eq!(session["seats"], json!([owner, null]));
    bobby.emit("game:claim", json!({"channelId": group})).await;
    // Delivered to both remaining players by broadcast, not by rejoining.
    let claimed = alice.event("game:state").await;
    assert_eq!(claimed["status"], "active", "{claimed}");
    assert_eq!(bobby.event("game:state").await["seats"], json!([owner, bob]));
    bobby.barrier().await;
    assert!(bobby.events.iter().all(|event| event[0] != "game:error"), "{:?}", bobby.events);
    alice.emit("game:join", json!({"channelId": group})).await;
    let session = alice.event("game:state").await;
    assert_eq!(session["status"], "active", "{session}");
    assert_eq!(session["seats"], json!([owner, bob]));
    alice
        .emit("game:move", json!({"channelId": group, "x": 2, "y": 2}))
        .await;
    let moved = bobby.event("game:state").await;
    assert_eq!(
        moved["revision"],
        claimed["revision"].as_u64().unwrap() + 1,
        "{moved}"
    );
    assert_eq!(alice.event("game:state").await["revision"], moved["revision"]);

    // The removed socket cannot rejoin and has received no game state.
    mallory.emit("game:join", json!({"channelId": group})).await;
    assert_eq!(mallory.event("game:error").await["error"], "Channel access denied");
    assert!(!in_game_room(&mallory.socket_id));
    mallory.barrier().await;
    assert!(
        mallory.events.iter().all(|event| event[0] != "game:state"),
        "a removed group member must not receive the group's game state: {:?}",
        mallory.events
    );
}

/// A channel with game-sync on, owner and member as members, both sockets in the game room.
async fn game_channel(state: &Arc<AppState>, app: &Router, owner: u64, member: u64) -> (String, SocketClient, SocketClient) {
    state.set_addon_enabled("game-sync", true).await.unwrap();
    // Game rooms are process-wide, so each fixture needs its own channel ID
    // rather than the ordinary sequence-derived one.
    let channel = format!("game-fixture-{}", uuid::Uuid::new_v4());
    let mut record = wabidb::domain::Channel::new(&channel, "game participation", owner);
    record.channel_kind = ChannelKind::Text;
    let engine = state.wdb.engine();
    engine.get_or_create_stream_key(&channel).await.unwrap();
    engine
        .run_command(wabidb::sequencer::types::CommandCommit {
            caller_user_id: owner,
            caller_device_id: "fixture".into(),
            command_name: "game_channel_fixture".into(),
            idempotency_key: None,
            room_owner_precondition: None,
            essential: true,
            response_tx: tokio::sync::oneshot::channel().0,
            events: vec![wabidb::sequencer::types::EventToWrite {
                stream_id: channel.clone(),
                event_type: "channel_created".into(),
                stream_kind: 6,
                record_kind: wabidb::format::record::RecordKind::Event,
                plaintext: serde_json::to_vec(&record).unwrap(),
            }],
        })
        .await
        .unwrap();
    assert_eq!(state.wdb.get_channel(&channel).await.unwrap().unwrap().channel_kind, ChannelKind::Text);
    for uid in [owner, member] {
        state.wdb.add_channel_member(&channel, uid, MemberRole::Member).await.unwrap();
    }
    let mut watcher = SocketClient::connect(app, &jwt(state, &claims(owner, false))).await;
    let mut player = SocketClient::connect(app, &jwt(state, &claims(member, false))).await;
    for client in [&mut watcher, &mut player] {
        client.emit("game:join", json!({"channelId": channel})).await;
        assert_eq!(client.event("game:state").await["status"], "none");
    }
    (channel, watcher, player)
}

fn game_states(events: &[Value]) -> Vec<Value> {
    events.iter().filter(|event| event[0] == "game:state").map(|event| event[1].clone()).collect()
}

#[tokio::test]
async fn timed_out_member_cannot_create_claim_move_or_pass_in_the_channel_game() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (channel, mut watcher, mut player) = game_channel(&state, &app, owner, member).await;

    // Seated before the timeout: the member claims and the owner opens.
    watcher.emit("game:create", json!({"channelId": channel, "size": 9})).await;
    assert_eq!(watcher.event("game:state").await["status"], "waiting");
    player.event("game:state").await;
    player.emit("game:claim", json!({"channelId": channel})).await;
    assert_eq!(watcher.event("game:state").await["seats"], json!([owner, member]));
    player.event("game:state").await;
    watcher.emit("game:move", json!({"channelId": channel, "x": 2, "y": 2})).await;
    let opened = watcher.event("game:state").await;
    assert_eq!(opened["toPlay"], 1, "{opened}");
    player.event("game:state").await;

    time_out_in_channel(&state, &channel, member).await;
    watcher.barrier().await;
    watcher.events.clear();

    // A timed-out player can neither move nor pass on their turn.
    player.emit("game:move", json!({"channelId": channel, "x": 3, "y": 3})).await;
    let refused = player.event("game:error").await;
    assert!(refused["error"].as_str().unwrap().contains("timed out"), "{refused}");
    player.emit("game:pass", json!({"channelId": channel})).await;
    let refused = player.event("game:error").await;
    assert!(refused["error"].as_str().unwrap().contains("timed out"), "{refused}");
    watcher.barrier().await;
    assert!(
        game_states(&watcher.events).is_empty(),
        "a timed-out player's move or pass was broadcast: {:?}",
        watcher.events
    );

    // The owner may still end the game; the timed-out member may not start a new one.
    watcher.emit("game:resign", json!({"channelId": channel})).await;
    assert_eq!(watcher.event("game:state").await["status"], "finished");
    watcher.barrier().await;
    watcher.events.clear();
    player.emit("game:create", json!({"channelId": channel, "size": 9})).await;
    let refused = player.event("game:error").await;
    assert!(refused["error"].as_str().unwrap().contains("timed out"), "{refused}");
    watcher.barrier().await;
    assert!(
        game_states(&watcher.events).is_empty(),
        "a timed-out member's game:create was broadcast: {:?}",
        watcher.events
    );

    // An account that is not timed out still creates; the timed-out member cannot claim the seat.
    watcher.emit("game:create", json!({"channelId": channel, "size": 9})).await;
    let created = watcher.event("game:state").await;
    assert_eq!(created["status"], "waiting", "{created}");
    assert_eq!(created["seats"], json!([owner, null]));
    player.emit("game:claim", json!({"channelId": channel})).await;
    let refused = player.event("game:error").await;
    assert!(refused["error"].as_str().unwrap().contains("timed out"), "{refused}");
    watcher.barrier().await;
    for game in game_states(&watcher.events) {
        assert!(game["seats"][1].is_null(), "a timed-out member took a seat: {game}");
        assert_eq!(game["status"], "waiting", "{game}");
    }

    // A timed-out member may still watch the game.
    player.barrier().await;
    player.events.clear();
    player.emit("game:join", json!({"channelId": channel})).await;
    assert_eq!(player.event("game:state").await["seats"], json!([owner, null]));
}

#[tokio::test]
async fn unacknowledged_rules_block_game_create_and_claim() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (channel, mut watcher, mut player) = game_channel(&state, &app, owner, member).await;
    let response = app
        .clone()
        .oneshot(
            Request::put("/server-center/rules")
                .header("authorization", format!("Bearer {}", jwt(&state, &claims(owner, false))))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({"text": "Be kind.", "requireAckBeforePosting": true, "materialChange": true}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    watcher.barrier().await;
    watcher.events.clear();

    player.emit("game:create", json!({"channelId": channel, "size": 9})).await;
    let refused = player.event("game:error").await;
    assert!(refused["error"].as_str().unwrap().contains("acknowledge"), "{refused}");
    watcher.barrier().await;
    assert!(
        game_states(&watcher.events).is_empty(),
        "an unacknowledged member's game:create was broadcast: {:?}",
        watcher.events
    );

    // The owner is exempt from the rules gate and still creates.
    watcher.emit("game:create", json!({"channelId": channel, "size": 9})).await;
    assert_eq!(watcher.event("game:state").await["status"], "waiting");
    player.emit("game:claim", json!({"channelId": channel})).await;
    let refused = player.event("game:error").await;
    assert!(refused["error"].as_str().unwrap().contains("acknowledge"), "{refused}");
    watcher.barrier().await;
    for game in game_states(&watcher.events) {
        assert!(game["seats"][1].is_null(), "an unacknowledged member took a seat: {game}");
    }
}

#[tokio::test]
async fn signed_guest_reaction_is_refused_and_not_stored() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let room = state
        .wdb
        .create_channel("lobby", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for uid in [member, guest] {
        state
            .wdb
            .add_channel_member(&room, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let message = state
        .wdb
        .send_message(&room, member, "react to me", false, &[])
        .await
        .unwrap();
    let app = app(&state);

    let mut visitor = SocketClient::connect(&app, &jwt(&state, &claims(guest, true))).await;
    visitor.emit("join-channel", json!(room)).await;
    visitor.event("channel-messages").await;
    visitor
        .emit(
            "add-emoji-reaction",
            json!({"channelId": room, "messageId": message, "emojiId": "1F44D"}),
        )
        .await;
    // The guest is in the room, so an accepted reaction would reach it as the
    // broadcast instead of the error.
    let outcome = visitor
        .poll_until(
            20,
            EVENT_DEADLINE,
            "neither reaction-error nor emoji-reaction-added",
            |events| {
                events
                    .iter()
                    .find(|event| event[0] == "reaction-error" || event[0] == "emoji-reaction-added")
                    .cloned()
            },
        )
        .await;
    assert_eq!(outcome, json!(["reaction-error", {"messageId": message, "error": "Guests cannot react"}]));
    assert!(state.wdb.list_reactions(&message).await.unwrap().is_empty());

    // A registered member in the same room still reacts.
    let mut regular = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    regular.emit("join-channel", json!(room)).await;
    regular.event("channel-messages").await;
    regular
        .emit(
            "add-emoji-reaction",
            json!({"channelId": room, "messageId": message, "emojiId": "1F44D"}),
        )
        .await;
    assert_eq!(
        regular.event("emoji-reaction-added").await["userId"],
        member
    );
    let stored = state.wdb.list_reactions(&message).await.unwrap();
    assert_eq!(stored.len(), 1);
}

async fn time_out_in_channel(state: &Arc<AppState>, channel: &str, uid: u64) {
    let until = chrono::Utc::now().timestamp() as u64 + 3600;
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(channel, uid as i64, "voice timeout canary", Some(until))
        .await
        .unwrap();
}

/// Every roster entry of `uid` in the latest `voice-channel-state` for `channel`.
fn roster_entries(events: &[Value], channel: &str, uid: u64) -> Vec<Value> {
    let stable = format!("user-{uid}");
    events
        .iter()
        .rev()
        .find(|event| event[0] == "voice-channel-state" && event[1]["channelId"] == channel)
        .map(|event| {
            event[1]["members"].as_array().unwrap().iter()
                .filter(|p| p["userId"] == stable.as_str()).cloned().collect()
        })
        .unwrap_or_default()
}

#[tokio::test(flavor = "current_thread")]
async fn a_timed_out_member_is_refused_by_a_voice_room_and_hears_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let room = unique_relay_channel(&state, "timeout room", owner).await;
    for uid in [member, owner] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state);
    time_out_in_channel(&state, &room, member).await;
    let session = format!("channel:{room}");

    // An account that is not timed out still joins as a speaker.
    let mut speaker = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    speaker.emit("voice-channel-join", json!({"channelId": room})).await;
    assert_eq!(speaker.event("voice-channel-admitted").await["listeningOnly"], false);
    speaker.emit("join-wabidb-call", json!({"channelId": room, "sessionId": session, "requestId": "s"})).await;
    speaker.event("wabidb-call-joined").await;

    // Owner's answer V1: not even to listen.
    let mut joined = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut subscribed = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    for (device, event) in [(&mut joined, "voice-channel-join"), (&mut subscribed, "voice-channel-subscribe")] {
        device.emit(event, json!({"channelId": room})).await;
        assert_eq!(device.event("voice-channel-error").await["code"], "timed_out");
        device.emit("set-voice-transmit-mode", json!({"mode": "primary"})).await;
        device.emit("join-wabidb-call", json!({"channelId": room, "sessionId": session, "requestId": "t"})).await;
        device.event("wabidb-call-denied").await;
        device.emit("wabidb-media", json!({"sessionId": session, "kind": "audio", "seq": 0, "data": "timed-out-speech"})).await;
        device.barrier().await;
    }
    speaker.emit("wabidb-media", json!({"sessionId": session, "kind": "audio", "seq": 0, "data": "allowed-speech"})).await;
    speaker.barrier().await;
    assert!(
        !speaker.events.iter().any(|event| event[0] == "wabidb-media" && event[1]["data"] == "timed-out-speech"),
        "a timed-out member's voice was relayed: {:?}",
        speaker.events
    );
    assert!(roster_entries(&speaker.events, &room, member).is_empty());
    for device in [&mut joined, &mut subscribed] {
        device.barrier().await;
        assert!(!device.events.iter().any(|event| event[0] == "wabidb-media" || event[0] == "voice-channel-admitted"), "{:?}", device.events);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn timeout_stops_a_member_already_speaking_and_refuses_a_self_move() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let open = unique_relay_channel(&state, "open room", owner).await;
    let room = unique_relay_channel(&state, "timeout room", owner).await;
    for channel in [&open, &room] {
        for uid in [member, owner] {
            state.wdb.add_channel_member(channel, uid, MemberRole::Member).await.unwrap();
        }
    }
    let app = app(&state);
    let session = format!("channel:{room}");
    let mut listener = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    listener.emit("voice-channel-join", json!({"channelId": room})).await;
    assert_eq!(listener.event("voice-channel-admitted").await["listeningOnly"], false);
    listener.emit("join-wabidb-call", json!({"channelId": room, "sessionId": session, "requestId": "l"})).await;
    listener.event("wabidb-call-joined").await;

    // Speaking before the timeout reaches the room.
    let mut talker = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    talker.emit("voice-channel-join", json!({"channelId": room})).await;
    assert_eq!(talker.event("voice-channel-admitted").await["listeningOnly"], false);
    talker.emit("join-wabidb-call", json!({"channelId": room, "sessionId": session, "requestId": "t"})).await;
    talker.event("wabidb-call-joined").await;
    talker.emit("wabidb-media", json!({"sessionId": session, "kind": "audio", "seq": 0, "data": "before-timeout"})).await;
    assert_eq!(listener.event("wabidb-media").await["data"], "before-timeout");

    time_out_in_channel(&state, &room, member).await;
    talker.emit("wabidb-media", json!({"sessionId": session, "kind": "audio", "seq": 1, "data": "after-timeout"})).await;
    talker.barrier().await;
    listener.barrier().await;
    assert!(
        !listener.events.iter().any(|event| event[0] == "wabidb-media" && event[1]["data"] == "after-timeout"),
        "speech after a timeout was relayed: {:?}",
        listener.events
    );

    // Whoever is still on the list hears nothing either, before being taken out.
    talker.events.clear();
    listener.emit("wabidb-media", json!({"sessionId": session, "kind": "audio", "seq": 1, "data": "said-to-the-room"})).await;
    listener.barrier().await;
    talker.barrier().await;
    assert!(!talker.events.iter().any(|event| event[0] == "wabidb-media"), "a timed-out member heard the room: {:?}", talker.events);

    // They cannot move themselves into another room.
    talker.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": open})).await;
    let refused = talker.event("move-user-to-voice-channel-error").await;
    assert!(refused["error"].as_str().unwrap().starts_with("You are timed out, so you cannot be in a voice room until "), "{refused}");
    listener.barrier().await;
    assert!(roster_entries(&listener.events, &open, member).is_empty(), "{:?}", listener.events);
}

#[tokio::test(flavor = "current_thread")]
async fn a_member_refused_while_timed_out_joins_and_speaks_once_the_timeout_is_lifted() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let room = unique_relay_channel(&state, "lifted room", owner).await;
    for uid in [member, owner] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state);
    let session = format!("channel:{room}");
    let mut listener = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    listener.emit("voice-channel-join", json!({"channelId": room})).await;
    listener.event("voice-channel-admitted").await;
    listener.emit("join-wabidb-call", json!({"channelId": room, "sessionId": session, "requestId": "l"})).await;
    listener.event("wabidb-call-joined").await;

    time_out_in_channel(&state, &room, member).await;
    let mut talker = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    talker.emit("voice-channel-join", json!({"channelId": room})).await;
    talker.event("voice-channel-error").await;

    state.get_blacklist().await.unwrap().remove_channel_restriction(&room, member as i64, true).await.unwrap();
    talker.barrier().await;
    talker.events.clear();
    talker.emit("voice-channel-join", json!({"channelId": room})).await;
    assert_eq!(talker.event("voice-channel-admitted").await["listeningOnly"], false);
    talker.emit("join-wabidb-call", json!({"channelId": room, "sessionId": session, "requestId": "t"})).await;
    talker.event("wabidb-call-joined").await;
    listener.barrier().await;
    let joined = listener.event("voice-channel-joined").await["user"].clone();
    assert_eq!((&joined["userId"], &joined["transmitMode"], &joined["isListeningOnly"]),
        (&json!(format!("user-{member}")), &json!("primary"), &json!(false)), "{joined}");
    talker.emit("wabidb-media", json!({"sessionId": session, "kind": "audio", "seq": 0, "data": "after-lift"})).await;
    assert_eq!(listener.event("wabidb-media").await["data"], "after-lift");

    // The presence is still the member's primary one: a leave removes it.
    talker.emit("voice-channel-leave", json!({"channelId": room})).await;
    assert_eq!(listener.event("voice-channel-left").await["userId"], format!("user-{member}"));
}

#[tokio::test(flavor = "current_thread")]
async fn moderator_move_of_a_timed_out_member_and_a_move_of_nobody_are_errors() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let moderator = staff_account(&state, "moderator", "Moderator", owner).await;
    let absent = state.wdb.create_user("absent", None, "registered-test-hash").await.unwrap();
    let room = unique_relay_channel(&state, "timeout room", owner).await;
    let other = unique_relay_channel(&state, "other room", owner).await;
    for channel in [&room, &other] {
        for uid in [member, owner, moderator, absent] {
            state.wdb.add_channel_member(channel, uid, MemberRole::Member).await.unwrap();
        }
    }
    let app = app(&state);
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut mod_c = SocketClient::connect(&app, &jwt(&state, &claims(moderator, false))).await;
    member_c.emit("voice-channel-join", json!({"channelId": room})).await;
    member_c.event("voice-channel-admitted").await;
    // The timeout is saved and the person is not taken out yet: a move by staff
    // does not carry them into another room meanwhile.
    time_out_in_channel(&state, &room, member).await;
    mod_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": other})).await;
    let error = mod_c.event("move-user-to-voice-channel-error").await;
    assert_eq!(error["error"], "This person is timed out and cannot be in a voice room", "{error}");
    mod_c.barrier().await;
    assert!(roster_entries(&mod_c.events, &other, member).is_empty(), "{:?}", mod_c.events);

    // A move of an account with no voice presence is refused, not reported.
    mod_c.events.clear();
    mod_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{absent}"), "toChannelId": other})).await;
    let error = mod_c.event("move-user-to-voice-channel-error").await;
    assert!(error["error"].as_str().unwrap().contains("no voice presence"), "{error}");
    assert!(
        !mod_c.events.iter().any(|event| event[0] == "breakout-user-moved"),
        "a move that moved nobody was reported: {:?}",
        mod_c.events
    );
}

#[tokio::test]
async fn restricted_voice_rosters_reach_only_accounts_that_can_access_the_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let barred = state.wdb.create_user("channel-banned", None, "registered-test-hash").await.unwrap();
    let staff_room = state.wdb.create_channel("staff voice", ChannelKind::Voice, owner, false).await.unwrap();
    let banned_room = state.wdb.create_channel("banned voice", ChannelKind::Voice, owner, false).await.unwrap();
    let lobby = state.wdb.create_channel("lobby voice", ChannelKind::Voice, owner, false).await.unwrap();
    let app = app(&state);
    let owner_token = jwt(&state, &claims(owner, false));
    let gate = Request::put(format!("/server-center/channel-gates/{staff_room}"))
        .header("authorization", format!("Bearer {owner_token}"))
        .header("content-type", "application/json")
        .body(Body::from(json!({"minRole": "admin"}).to_string())).unwrap();
    assert_eq!(app.clone().oneshot(gate).await.unwrap().status(), StatusCode::OK);
    state.get_blacklist().await.unwrap()
        .restrict_channel(&banned_room, barred as i64, "roster audience test", None).await.unwrap();

    let mut speaker = SocketClient::connect(&app, &owner_token).await;
    let mut staff_device = SocketClient::connect(&app, &owner_token).await;
    let mut outsider = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut banned = SocketClient::connect(&app, &jwt(&state, &claims(barred, false))).await;
    for channel in [&staff_room, &banned_room, &lobby] {
        speaker.emit("voice-channel-join", json!({"channelId": channel})).await;
        assert_eq!(speaker.event("voice-channel-admitted").await["channelId"], *channel);
    }
    for channel in [&staff_room, &banned_room, &lobby] {
        speaker.emit("voice-channel-leave", json!({"channelId": channel})).await;
    }
    for channel in [&staff_room, &banned_room, &lobby] {
        speaker.emit("voice-channel-join", json!({"channelId": channel})).await;
        assert_eq!(speaker.event("voice-channel-admitted").await["channelId"], *channel);
    }
    drop(state.membership_gate.write().await); // join/leave callbacks and their fanout have finished
    let carries = |client: &SocketClient, event: &str, channel: &str| client.events.iter()
        .any(|e| e[0] == event && e[1]["channelId"] == channel);
    for client in [&mut staff_device, &mut outsider, &mut banned] {
        client.barrier().await;
        // Control: an ordinary voice room's roster still reaches every signed-in socket.
        for event in ["voice-channel-joined", "voice-channel-user-joined", "voice-channel-left", "voice-channel-user-left"] {
            assert!(carries(client, event, &lobby), "ordinary room lost its {event}");
        }
    }
    // The right principal still sees each restricted room's roster.
    for channel in [&staff_room, &banned_room] {
        assert!(carries(&staff_device, "voice-channel-joined", channel));
        assert!(carries(&staff_device, "voice-channel-left", channel));
    }
    assert!(carries(&outsider, "voice-channel-joined", &banned_room));
    assert!(!outsider.events.iter().any(|e| e[1]["channelId"] == staff_room),
        "roster event for a role-gated room reached a member without the role");
    assert!(!banned.events.iter().any(|e| e[1]["channelId"] == banned_room),
        "roster event for a room reached an account banned from it");

    // init.voiceState: a member without the role sees the banned room's roster
    // but not the gated one; the banned account sees neither restricted room.
    for (token, hidden, shown) in [
        (jwt(&state, &claims(member, false)), vec![&staff_room], vec![&banned_room, &lobby]),
        (jwt(&state, &claims(barred, false)), vec![&staff_room, &banned_room], vec![&lobby]),
    ] {
        let (mut late, _) = SocketClient::namespace(&app, &token).await;
        late.emit("join", json!("late")).await;
        let init = late.event("init").await;
        for channel in shown {
            assert!(init["voiceState"][channel.as_str()].is_array(), "init.voiceState lost {channel}");
        }
        for channel in hidden {
            assert!(init["voiceState"][channel.as_str()].is_null(), "init.voiceState lists a room the account cannot access");
        }
    }
    let (mut staff_late, _) = SocketClient::namespace(&app, &owner_token).await;
    staff_late.emit("join", json!("late")).await;
    let init = staff_late.event("init").await;
    for channel in [&staff_room, &banned_room, &lobby] {
        assert!(init["voiceState"][channel.as_str()].is_array(), "staff lost the roster of {channel}");
    }
}

#[tokio::test]
async fn role_gated_channel_metadata_reaches_only_accounts_that_can_access_the_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let staff_room = state.wdb.create_channel("staff text", ChannelKind::Text, owner, false).await.unwrap();
    let lobby = state.wdb.create_channel("lobby text", ChannelKind::Text, owner, false).await.unwrap();
    let staff_voice = state.wdb.create_channel("staff voice", ChannelKind::Voice, owner, false).await.unwrap();
    let lobby_voice = state.wdb.create_channel("lobby voice", ChannelKind::Voice, owner, false).await.unwrap();
    let app = app(&state);
    let owner_token = jwt(&state, &claims(owner, false));
    for gated in [&staff_room, &staff_voice] {
        let gate = Request::put(format!("/server-center/channel-gates/{gated}"))
            .header("authorization", format!("Bearer {owner_token}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"minRole": "admin"}).to_string())).unwrap();
        assert_eq!(app.clone().oneshot(gate).await.unwrap().status(), StatusCode::OK);
    }

    let mut admin = SocketClient::connect(&app, &owner_token).await;
    let mut staff_device = SocketClient::connect(&app, &owner_token).await;
    let mut outsider = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut guest = connect_guest(&app, &state, member).await;
    for channel in [&staff_room, &lobby] {
        admin.emit("update-channel-settings", json!({"channelId": channel,
            "settings": {"name": "secret-name", "description": "secret-desc"}})).await;
        assert_eq!(admin.event("channel-settings-updated").await["channelId"], *channel);
        let response = app.clone().oneshot(Request::put(format!("/channels/{channel}/retention"))
            .header("authorization", format!("Bearer {owner_token}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"retention": "forever"}).to_string())).unwrap()).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
    for channel in [&staff_voice, &lobby_voice] {
        put_voice_policy(&state, &app, owner, channel, json!({"userLimit": 7})).await;
    }

    let updates = |client: &SocketClient, channel: &str, key: &str| client.events.iter()
        .any(|e| e[0] == "channel-updated" && e[1]["channelId"] == channel && !e[1][key].is_null());
    for client in [&mut staff_device, &mut outsider, &mut guest] {
        client.barrier().await;
        // Control: an ordinary room's metadata still reaches every signed-in socket.
        assert!(updates(client, &lobby, "name"), "ordinary room lost its settings channel-updated");
        assert!(updates(client, &lobby, "autoDeleteAfter"), "ordinary room lost its retention channel-updated");
        assert!(updates(client, &lobby_voice, "voiceSettings"), "ordinary voice room lost its policy channel-updated");
    }
    // The right principal still sees the gated rooms' metadata.
    assert!(updates(&staff_device, &staff_room, "name"));
    assert!(updates(&staff_device, &staff_room, "autoDeleteAfter"));
    assert!(updates(&staff_device, &staff_voice, "voiceSettings"));
    for client in [&outsider, &guest] {
        assert!(!client.events.iter().any(|e| e[0] == "channel-updated"
                && (e[1]["channelId"] == staff_room || e[1]["channelId"] == staff_voice)),
            "metadata of a role-gated room reached an account without the role");
    }
}

async fn staff_account(state: &Arc<AppState>, name: &str, role: &str, owner: u64) -> u64 {
    let uid = state.wdb.create_user(name, None, "registered-test-hash").await.unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId": uid, "workspaceId": "default-workspace", "role": role, "assignedBy": owner}),
        )
        .await
        .unwrap();
    uid
}

async fn connect_guest(app: &Router, state: &AppState, uid: u64) -> SocketClient {
    SocketClient::connect(app, &jwt(state, &claims(uid, true))).await
}

#[tokio::test(flavor = "current_thread")]
async fn voice_mute_deafen_and_kick_refuse_targets_of_equal_or_higher_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let admin = staff_account(&state, "admin", "Admin", owner).await;
    let peer_admin = staff_account(&state, "peer admin", "Admin", owner).await;
    let moderator = staff_account(&state, "moderator", "Moderator", owner).await;
    let peer_moderator = staff_account(&state, "peer moderator", "Moderator", owner).await;
    assert!(state.is_admin(peer_admin as i64).await && !state.is_admin(moderator as i64).await);
    let room = unique_relay_channel(&state, "rank room", owner).await;
    for uid in [member, owner, admin, peer_admin, moderator, peer_moderator] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state);
    let connect = |uid: u64| {
        let app = app.clone();
        let token = jwt(&state, &claims(uid, false));
        async move { SocketClient::connect(&app, &token).await }
    };

    // Kick: a moderator cannot eject the owner, an admin or a peer moderator.
    let mut owner_c = connect(owner).await;
    let mut admin_c = connect(admin).await;
    let mut peer_mod_c = connect(peer_moderator).await;
    let mut member_c = connect(member).await;
    let mut mod_c = connect(moderator).await;
    for client in [&mut owner_c, &mut admin_c, &mut peer_mod_c, &mut member_c] {
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        client.event("voice-channel-admitted").await;
    }
    for target in [owner, admin, peer_moderator] {
        mod_c.emit("voice-channel-kick", json!({"channelId": room, "targetUserId": format!("user-{target}")})).await;
        mod_c.barrier().await;
        for client in [&mut owner_c, &mut admin_c, &mut peer_mod_c] {
            client.barrier().await;
            assert!(
                !client.events.iter().any(|e| e[0] == "voice-self-kicked"),
                "a moderator kicked user-{target}, who holds equal or higher rank"
            );
        }
        assert!(mod_c.events.iter().any(|e| e[0] == "voice-channel-kick-error"));
        mod_c.events.retain(|e| e[0] != "voice-channel-kick-error");
    }
    // The right principals still kick: a moderator a member, an admin a moderator.
    mod_c.emit("voice-channel-kick", json!({"channelId": room, "targetUserId": format!("user-{member}")})).await;
    assert_eq!(member_c.event("voice-self-kicked").await["channelId"], room);
    admin_c.emit("voice-channel-kick", json!({"channelId": room, "targetUserId": format!("user-{peer_moderator}")})).await;
    assert_eq!(peer_mod_c.event("voice-self-kicked").await["channelId"], room);
    // A guest session is refused by its signed guest flag, whatever its account's role.
    member_c.emit("voice-channel-join", json!({"channelId": room})).await;
    member_c.event("voice-channel-admitted").await;
    let mut guest_c = connect_guest(&app, &state, moderator).await;
    guest_c.emit("voice-channel-kick", json!({"channelId": room, "targetUserId": format!("user-{member}")})).await;
    guest_c.barrier().await;
    member_c.barrier().await;
    assert!(!member_c.events.iter().any(|e| e[0] == "voice-self-kicked"), "a guest session kicked a voice member");
    assert!(guest_c.events.iter().any(|e| e[0] == "voice-channel-kick-error"));

    // Mute/deafen: an admin cannot restrict the owner or a peer admin.
    for target in [owner, peer_admin] {
        for (command, error) in [("voice-mute", "voice-mute-error"), ("voice-deafen", "voice-deafen-error")] {
            let seq = state.wdb.engine().projection_state().applied_commit_seq();
            admin_c.emit(command, json!({"channelId": room, "targetUserId": target})).await;
            admin_c.barrier().await;
            assert!(!state.wdb.is_user_muted(&room, target).await.unwrap(), "an admin muted user {target}");
            assert!(!state.wdb.is_user_deafened(&room, target).await.unwrap(), "an admin deafened user {target}");
            assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq);
            assert!(admin_c.event(error).await["error"].as_str().unwrap().contains("rank"));
        }
    }
    // The right principals still restrict: an admin a moderator, the owner an admin.
    admin_c.emit("voice-mute", json!({"channelId": room, "targetUserId": moderator})).await;
    assert_eq!(admin_c.event("voice-user-muted").await["dbUserId"], moderator);
    assert!(state.wdb.is_user_muted(&room, moderator).await.unwrap());
    owner_c.emit("voice-deafen", json!({"channelId": room, "targetUserId": peer_admin})).await;
    assert_eq!(owner_c.event("voice-user-deafened").await["dbUserId"], peer_admin);
    assert!(state.wdb.is_user_deafened(&room, peer_admin).await.unwrap());
    // Lifting is rank-limited too: an admin cannot lift a peer admin's deafen, the owner can.
    admin_c.emit("voice-undeafen", json!({"channelId": room, "targetUserId": peer_admin})).await;
    assert!(admin_c.event("voice-undeafen-error").await["error"].as_str().unwrap().contains("rank"));
    assert!(state.wdb.is_user_deafened(&room, peer_admin).await.unwrap());
    owner_c.emit("voice-undeafen", json!({"channelId": room, "targetUserId": peer_admin})).await;
    assert_eq!(owner_c.event("voice-user-undeafened").await["dbUserId"], peer_admin);
    assert!(!state.wdb.is_user_deafened(&room, peer_admin).await.unwrap());
    // Acting on yourself is unchanged.
    admin_c.emit("voice-mute", json!({"channelId": room, "targetUserId": admin})).await;
    assert_eq!(admin_c.event("voice-user-muted").await["dbUserId"], admin);
    admin_c.emit("voice-unmute", json!({"channelId": room, "targetUserId": admin})).await;
    assert_eq!(admin_c.event("voice-user-unmuted").await["dbUserId"], admin);
}

#[tokio::test(flavor = "current_thread")]
async fn voice_lifts_refuse_equal_or_higher_rank_and_restrictions_placed_by_others() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let admin = staff_account(&state, "admin", "Admin", owner).await;
    let peer_admin = staff_account(&state, "peer admin", "Admin", owner).await;
    let moderator = staff_account(&state, "moderator", "Moderator", owner).await;
    let room = unique_relay_channel(&state, "lift room", owner).await;
    for uid in [owner, admin, peer_admin, moderator] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let app = app(&state);
    let connect = |uid: u64| {
        let app = app.clone();
        let token = jwt(&state, &claims(uid, false));
        async move { SocketClient::connect(&app, &token).await }
    };
    let mut owner_c = connect(owner).await;
    let mut admin_c = connect(admin).await;
    let mut peer_c = connect(peer_admin).await;
    let mut mod_c = connect(moderator).await;
    for client in [&mut owner_c, &mut admin_c, &mut peer_c, &mut mod_c] {
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        client.event("voice-channel-admitted").await;
    }

    // The owner restricts a peer admin; another admin cannot lift either.
    owner_c.emit("voice-mute", json!({"channelId": room, "targetUserId": peer_admin})).await;
    assert_eq!(owner_c.event("voice-user-muted").await["dbUserId"], peer_admin);
    owner_c.emit("voice-deafen", json!({"channelId": room, "targetUserId": peer_admin})).await;
    assert_eq!(owner_c.event("voice-user-deafened").await["dbUserId"], peer_admin);
    for (command, error, lifted) in [
        ("voice-unmute", "voice-unmute-error", "voice-user-unmuted"),
        ("voice-undeafen", "voice-undeafen-error", "voice-user-undeafened"),
    ] {
        let seq = state.wdb.engine().projection_state().applied_commit_seq();
        admin_c.emit(command, json!({"channelId": room, "targetUserId": peer_admin})).await;
        admin_c.barrier().await;
        assert!(state.wdb.is_user_muted(&room, peer_admin).await.unwrap(), "an admin lifted a peer admin's mute");
        assert!(state.wdb.is_user_deafened(&room, peer_admin).await.unwrap(), "an admin lifted a peer admin's deafen");
        assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq);
        let refusal = admin_c.event(error).await;
        assert!(refusal["error"].as_str().unwrap().contains("rank"), "{command} of a peer admin: {refusal}");
        for client in [&mut owner_c, &mut peer_c] {
            client.barrier().await;
            assert!(!client.events.iter().any(|e| e[0] == lifted), "a refused {command} was broadcast");
        }
    }

    // A mute the owner placed on an admin is not lifted by that admin.
    owner_c.emit("voice-mute", json!({"channelId": room, "targetUserId": admin})).await;
    assert_eq!(owner_c.event("voice-user-muted").await["dbUserId"], admin);
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    admin_c.emit("voice-unmute", json!({"channelId": room, "targetUserId": admin})).await;
    admin_c.barrier().await;
    assert!(state.wdb.is_user_muted(&room, admin).await.unwrap(), "an admin lifted the owner's mute on themself");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq);
    let refusal = admin_c.event("voice-unmute-error").await;
    assert!(refusal["error"].as_str().unwrap().contains("rank"), "{refusal}");
    owner_c.barrier().await;
    assert!(!owner_c.events.iter().any(|e| e[0] == "voice-user-unmuted"), "a refused self unmute was broadcast");

    // Allowed: the owner lifts anyone's restriction.
    for (command, lifted) in [("voice-unmute", "voice-user-unmuted"), ("voice-undeafen", "voice-user-undeafened")] {
        owner_c.emit(command, json!({"channelId": room, "targetUserId": peer_admin})).await;
        assert_eq!(owner_c.event(lifted).await["dbUserId"], peer_admin);
    }
    assert!(!state.wdb.is_user_muted(&room, peer_admin).await.unwrap());
    assert!(!state.wdb.is_user_deafened(&room, peer_admin).await.unwrap());
    owner_c.emit("voice-unmute", json!({"channelId": room, "targetUserId": admin})).await;
    assert_eq!(owner_c.event("voice-user-unmuted").await["dbUserId"], admin);
    assert!(!state.wdb.is_user_muted(&room, admin).await.unwrap());
    // Allowed: an admin lifts a mute the owner placed on a moderator.
    owner_c.emit("voice-mute", json!({"channelId": room, "targetUserId": moderator})).await;
    assert_eq!(owner_c.event("voice-user-muted").await["dbUserId"], moderator);
    // Drop the broadcasts of the owner's actions so each answer below is the admin's own.
    admin_c.barrier().await;
    admin_c.events.clear();
    admin_c.emit("voice-unmute", json!({"channelId": room, "targetUserId": moderator})).await;
    assert_eq!(admin_c.event("voice-user-unmuted").await["dbUserId"], moderator);
    assert!(!state.wdb.is_user_muted(&room, moderator).await.unwrap());
    // Allowed: an admin lifts a mute and a deafen they placed on themself.
    admin_c.emit("voice-mute", json!({"channelId": room, "targetUserId": admin})).await;
    assert_eq!(admin_c.event("voice-user-muted").await["dbUserId"], admin);
    admin_c.emit("voice-unmute", json!({"channelId": room, "targetUserId": admin})).await;
    assert_eq!(admin_c.event("voice-user-unmuted").await["dbUserId"], admin);
    assert!(!state.wdb.is_user_muted(&room, admin).await.unwrap());
    admin_c.emit("voice-deafen", json!({"channelId": room, "targetUserId": admin})).await;
    assert_eq!(admin_c.event("voice-user-deafened").await["dbUserId"], admin);
    admin_c.emit("voice-undeafen", json!({"channelId": room, "targetUserId": admin})).await;
    assert_eq!(admin_c.event("voice-user-undeafened").await["dbUserId"], admin);
    assert!(!state.wdb.is_user_deafened(&room, admin).await.unwrap());
}

#[tokio::test]
async fn owner_lifts_an_unattributed_voice_restriction_on_itself_and_an_admin_does_not() {
    use wabidb::projections::voice_restrictions::{encode_key, DEAFENS, MUTES};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let admin = staff_account(&state, "admin", "Admin", owner).await;
    let room = unique_relay_channel(&state, "legacy lift room", owner).await;
    // Records as replayed from payloads written before actor metadata existed.
    let ps = state.wdb.engine().projection_state();
    for uid in [owner, admin] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
        let seq = ps.applied_commit_seq();
        ps.insert(MUTES, encode_key(&room, uid), serde_json::to_vec(&json!({"channel_id": room, "user_id": uid,
            "muted_by_user_id": 0, "until_micros": i64::MAX, "set_at_micros": 0})).unwrap(), seq);
        ps.insert(DEAFENS, encode_key(&room, uid), serde_json::to_vec(&json!({"channel_id": room, "user_id": uid,
            "deafened_by_user_id": 0, "set_at_micros": 0})).unwrap(), seq);
        assert!(state.wdb.is_user_muted(&room, uid).await.unwrap());
        assert!(state.wdb.is_user_deafened(&room, uid).await.unwrap());
    }
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut admin_c = SocketClient::connect(&app, &jwt(&state, &claims(admin, false))).await;
    for client in [&mut owner_c, &mut admin_c] {
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        client.event("voice-channel-admitted").await;
    }

    // An admin does not lift an unattributed restriction on itself: the owner may have placed it.
    for (command, error, lifted) in [
        ("voice-unmute", "voice-unmute-error", "voice-user-unmuted"),
        ("voice-undeafen", "voice-undeafen-error", "voice-user-undeafened"),
    ] {
        let seq = ps.applied_commit_seq();
        admin_c.emit(command, json!({"channelId": room, "targetUserId": admin})).await;
        let refusal = admin_c.event(error).await;
        assert!(refusal["error"].as_str().unwrap().contains("rank"), "{command}: {refusal}");
        assert_eq!(ps.applied_commit_seq(), seq);
        owner_c.barrier().await;
        assert!(!owner_c.events.iter().any(|e| e[0] == lifted), "a refused {command} was broadcast");
    }
    assert!(state.wdb.is_user_muted(&room, admin).await.unwrap());
    assert!(state.wdb.is_user_deafened(&room, admin).await.unwrap());

    // Nobody outranks the owner, so the owner lifts it on itself.
    for (command, lifted) in [("voice-unmute", "voice-user-unmuted"), ("voice-undeafen", "voice-user-undeafened")] {
        owner_c.emit(command, json!({"channelId": room, "targetUserId": owner})).await;
        assert_eq!(owner_c.event(lifted).await["dbUserId"], owner, "owner could not lift {command} on itself");
    }
    assert!(!state.wdb.is_user_muted(&room, owner).await.unwrap());
    assert!(!state.wdb.is_user_deafened(&room, owner).await.unwrap());
}

#[tokio::test(flavor = "current_thread")]
async fn voice_relocation_refuses_targets_of_equal_or_higher_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let admin = staff_account(&state, "admin", "Admin", owner).await;
    let moderator = staff_account(&state, "moderator", "Moderator", owner).await;
    let peer_moderator = staff_account(&state, "peer moderator", "Moderator", owner).await;
    let room = unique_relay_channel(&state, "rank room", owner).await;
    let other = unique_relay_channel(&state, "other room", owner).await;
    for channel in [&room, &other] {
        for uid in [member, owner, admin, moderator, peer_moderator] {
            state.wdb.add_channel_member(channel, uid, MemberRole::Member).await.unwrap();
        }
    }
    let app = app(&state);
    let connect = |uid: u64| {
        let app = app.clone();
        let token = jwt(&state, &claims(uid, false));
        async move { SocketClient::connect(&app, &token).await }
    };
    let mut owner_c = connect(owner).await;
    let mut admin_c = connect(admin).await;
    let mut peer_mod_c = connect(peer_moderator).await;
    let mut member_c = connect(member).await;
    let mut mod_c = connect(moderator).await;
    // The member joins last, so auto-assignment reaches it only after the
    // higher-ranked participants it has to pass over.
    for client in [&mut owner_c, &mut admin_c, &mut peer_mod_c, &mut member_c] {
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        client.event("voice-channel-admitted").await;
    }

    // A moderator cannot relocate the owner, an admin or a peer moderator.
    for target in [owner, admin, peer_moderator] {
        mod_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{target}"), "toChannelId": other})).await;
        mod_c.barrier().await;
        for client in [&mut owner_c, &mut admin_c, &mut peer_mod_c] {
            client.barrier().await;
            assert!(
                !client.events.iter().any(|e| e[0] == "voice-self-moved"),
                "a moderator relocated user-{target}, who holds equal or higher rank"
            );
        }
        let error = mod_c.event("move-user-to-voice-channel-error").await;
        assert!(error["error"].as_str().unwrap().contains("rank"), "{error}");
    }

    // Auto-assignment passes over them and still places the member.
    mod_c.emit("create-breakout-rooms", json!({"parentChannelId": room, "roomCount": 2, "autoAssign": true})).await;
    let rooms = mod_c.event("breakout-rooms-created").await;
    let breakout = rooms["rooms"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(member_c.event("voice-self-moved").await["fromChannelId"], room);
    for client in [&mut owner_c, &mut admin_c, &mut peer_mod_c] {
        client.barrier().await;
        assert!(
            !client.events.iter().any(|e| e[0] == "voice-self-moved"),
            "breakout auto-assignment relocated a participant of equal or higher rank"
        );
    }

    // Nor can the moderator move the owner into a breakout by hand.
    mod_c.events.retain(|e| e[0] != "breakout-rooms-error");
    mod_c.emit("move-user-to-breakout", json!({"parentChannelId": room, "targetUserId": format!("user-{owner}"), "toChannelId": breakout})).await;
    mod_c.barrier().await;
    owner_c.barrier().await;
    assert!(!owner_c.events.iter().any(|e| e[0] == "voice-self-moved"), "a moderator moved the owner into a breakout");
    assert!(mod_c.event("breakout-rooms-error").await["error"].as_str().unwrap().contains("rank"));

    // The right principals still relocate: a moderator a member, an admin a peer moderator.
    mod_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": other})).await;
    assert_eq!(member_c.event("voice-self-moved").await["toChannelId"], other);
    admin_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{peer_moderator}"), "toChannelId": other})).await;
    assert_eq!(peer_mod_c.event("voice-self-moved").await["toChannelId"], other);
}

fn in_room(state: &AppState, client: &SocketClient, room: &str) -> bool {
    state
        .socket_io()
        .unwrap()
        .sockets()
        .into_iter()
        .find(|socket| socket.id.to_string() == client.socket_id)
        .unwrap()
        .rooms()
        .iter()
        .any(|joined| joined.as_ref() == room)
}

#[tokio::test]
async fn attaching_a_voice_room_under_a_voice_parent_evicts_receivers_who_lose_access() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let retained = state
        .wdb
        .create_user("parent member", None, "registered-test-hash")
        .await
        .unwrap();
    // P: Voice parent only `retained` belongs to. V and S: ordinary Voice
    // rooms both accounts can use; W: an existing breakout of V.
    let parent = state
        .wdb
        .create_channel("staff voice", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&parent, retained, MemberRole::Member)
        .await
        .unwrap();
    let room = state
        .wdb
        .create_channel("open voice", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    let settings_room = state
        .wdb
        .create_channel("settings voice", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    for id in [&room, &settings_room] {
        for uid in [member, retained] {
            state
                .wdb
                .add_channel_member(id, uid, MemberRole::Member)
                .await
                .unwrap();
        }
    }
    let app = app(&state);
    let mut admin = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut allowed = SocketClient::connect(&app, &jwt(&state, &claims(retained, false))).await;
    let mut mallory = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    admin
        .emit(
            "create-breakout-rooms",
            json!({"parentChannelId": room, "roomCount": 1}),
        )
        .await;
    let rooms = admin.event("breakout-rooms-created").await;
    let breakout = rooms["rooms"][0]["id"].as_str().unwrap().to_string();
    for uid in [member, retained] {
        state
            .wdb
            .add_channel_member(&breakout, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    for client in [&mut admin, &mut allowed, &mut mallory] {
        for id in [&room, &breakout, &settings_room] {
            client.emit("join-channel", json!(id)).await;
            assert_eq!(client.event("channel-messages").await["channelId"], id.as_str());
        }
    }

    // A plain reorder that keeps every parent evicts nobody.
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [{"id": room, "position": 4, "parentId": null}]}),
        )
        .await;
    reordered(&mut admin, &room, Value::Null).await;
    assert!(in_room(&state, &mallory, &room));
    assert!(in_room(&state, &mallory, &breakout));

    admin
        .emit(
            "reorder-channels",
            json!({"channels": [{"id": room, "position": 0, "parentId": parent}]}),
        )
        .await;
    reordered(&mut admin, &room, json!(parent)).await;
    for id in [&room, &breakout] {
        assert!(
            wabi_server::channel_access::require_access(&state, member as i64, id)
                .await
                .is_err()
        );
        assert!(
            !in_room(&state, &mallory, id),
            "a socket that lost access through reparenting must leave {id}"
        );
        assert!(in_room(&state, &allowed, id), "a parent member keeps {id}");
    }

    admin
        .emit(
            "update-channel-settings",
            json!({"channelId": settings_room, "settings": {"parentId": parent}}),
        )
        .await;
    admin.event("channel-settings-updated").await;
    assert!(
        wabi_server::channel_access::require_access(&state, member as i64, &settings_room)
            .await
            .is_err()
    );
    assert!(
        !in_room(&state, &mallory, &settings_room),
        "a socket that lost access through a parentId setting must leave the room"
    );

    mallory.barrier().await;
    mallory.events.clear();
    for (n, id) in [&room, &breakout, &settings_room].into_iter().enumerate() {
        admin
            .emit(
                "message",
                json!({"channelId": id, "text": "staff-only note",
                    "clientMessageId": format!("reparent-{n}")}),
            )
            .await;
        admin.event("message-accepted").await;
    }
    assert_eq!(allowed.event("message").await["message"]["text"], "staff-only note");
    mallory.barrier().await;
    assert!(
        !mallory.events.iter().any(|event| event[0] == "message"),
        "reparented-out receiver still got messages: {:?}",
        mallory.events
    );
}

#[tokio::test]
async fn non_admin_voice_parent_setting_never_queues_the_membership_writer() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let room = state.wdb.create_channel("open voice", ChannelKind::Voice, owner, false).await.unwrap();
    state.wdb.add_channel_member(&room, member, MemberRole::Member).await.unwrap();
    let app = app(&state);
    let mut mallory = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;

    // Hold a shared reader the way an in-flight admission would.
    let held = state.membership_gate.clone().read_owned().await;
    mallory
        .emit("update-channel-settings", json!({"channelId": room, "settings": {"parentId": null}}))
        .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    // Tokio's RwLock is fair: a queued writer would make this reader wait.
    assert!(
        state.membership_gate.try_read().is_ok(),
        "a non-admin settings request must not queue the server-wide membership writer"
    );
    drop(held);

    mallory.barrier().await;
    assert!(state.wdb.get_channel(&room).await.unwrap().unwrap().parent_id.is_none());
    assert!(state.membership_gate.try_write().is_ok());
}

#[tokio::test]
async fn admin_voice_relink_reorder_never_holds_a_credential_reader_while_waiting_for_the_membership_writer(
) {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_member, owner, _) = accounts(&state).await;
    let parent = state.wdb.create_channel("parent", ChannelKind::Voice, owner, false).await.unwrap();
    let loose = state.wdb.create_channel("loose", ChannelKind::Voice, owner, false).await.unwrap();
    let app = app(&state);
    let mut admin = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;

    // A password reset or ownership transfer: the membership reader first...
    let held = state.membership_gate.clone().read_owned().await;
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [{"id": loose, "position": 0, "parentId": parent}]}),
        )
        .await;
    // Let the reorder reach its membership writer (parked behind `held`).
    tokio::time::sleep(Duration::from_millis(300)).await;
    // ...then the revocations writer. A reorder that already holds its event's
    // revocations reader while it waits for the membership writer never lets
    // this complete.
    let writer = tokio::time::timeout(Duration::from_secs(5), state.revocations.write()).await;
    assert!(
        writer.is_ok(),
        "reorder held a credential reader while waiting for the membership writer"
    );
    drop(writer);
    drop(held);
    assert_eq!(reorder_outcome(&mut admin).await, "channels-reordered");
    assert_eq!(
        state.wdb.get_channel(&loose).await.unwrap().unwrap().parent_id.as_deref(),
        Some(parent.as_str())
    );
}

#[tokio::test]
async fn admin_voice_parent_setting_never_holds_a_credential_reader_while_waiting_for_the_membership_writer(
) {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_member, owner, _) = accounts(&state).await;
    let parent = state.wdb.create_channel("parent", ChannelKind::Voice, owner, false).await.unwrap();
    let loose = state.wdb.create_channel("loose", ChannelKind::Voice, owner, false).await.unwrap();
    let app = app(&state);
    let mut admin = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;

    let held = state.membership_gate.clone().read_owned().await;
    admin
        .emit(
            "update-channel-settings",
            json!({"channelId": loose, "settings": {"parentId": parent}}),
        )
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let writer = tokio::time::timeout(Duration::from_secs(5), state.revocations.write()).await;
    assert!(
        writer.is_ok(),
        "a voice parent setting held a credential reader while waiting for the membership writer"
    );
    drop(writer);
    drop(held);
    admin.event("channel-settings-updated").await;
    assert_eq!(
        state.wdb.get_channel(&loose).await.unwrap().unwrap().parent_id.as_deref(),
        Some(parent.as_str())
    );
}

#[tokio::test]
async fn channel_eviction_terminates_on_cyclic_voice_parents() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let first = state.wdb.create_channel("first", ChannelKind::Voice, owner, false).await.unwrap();
    let second = state.wdb.create_channel("second", ChannelKind::Voice, owner, false).await.unwrap();
    let looped = state.wdb.create_channel("looped", ChannelKind::Voice, owner, false).await.unwrap();
    for id in [&first, &second, &looped] {
        state.wdb.add_channel_member(id, member, MemberRole::Member).await.unwrap();
    }
    // Connect first: channel discovery refuses a stored cycle (fail closed).
    let app = app(&state);
    let mut client = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    state.wdb.update_channel(&first, &json!({"parent_id": second}), owner).await.unwrap();
    state.wdb.update_channel(&second, &json!({"parent_id": first}), owner).await.unwrap();
    state.wdb.update_channel(&looped, &json!({"parent_id": looped}), owner).await.unwrap();
    let io = state.socket_io().unwrap();
    for id in [&first, &looped] {
        tokio::time::timeout(
            Duration::from_secs(5),
            wabi_server::socketio::evict_channel_user(&io, &state, id, member as i64),
        )
        .await
        .expect("eviction must terminate on a cyclic voice parent chain");
    }
    // Every room of the cycle was revoked.
    client.barrier().await;
    for id in [&first, &second, &looped] {
        let revoked = client
            .events
            .iter()
            .filter(|event| event[0] == "channel-access-revoked" && event[1]["channelId"] == id.as_str())
            .count();
        assert!(revoked >= 1, "{id} was not revoked: {:?}", client.events);
    }
    let writer = tokio::time::timeout(Duration::from_secs(1), state.membership_gate.write())
        .await
        .expect("membership writer must be acquirable after eviction");
    drop(writer);
}

#[tokio::test(flavor = "current_thread")]
async fn reorder_relink_rechecks_admin_once_it_holds_the_membership_writer() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_member, owner, _) = accounts(&state).await;
    let admin_uid = staff_account(&state, "late admin", "Admin", owner).await;
    let parent = state.wdb.create_channel("p", ChannelKind::Voice, owner, false).await.unwrap();
    let room = state.wdb.create_channel("v", ChannelKind::Voice, owner, false).await.unwrap();
    let app = app(&state);
    let mut admin = SocketClient::connect(&app, &jwt(&state, &claims(admin_uid, false))).await;
    // Hold a reader so the relink queues for the membership writer.
    let hold = state.membership_gate.clone().read_owned().await;
    admin
        .emit(
            "reorder-channels",
            json!({"channels": [{"id": room, "position": 0, "parentId": parent}]}),
        )
        .await;
    // A queued writer makes try_read fail (tokio grants the lock in arrival order).
    tokio::time::timeout(Duration::from_secs(5), async {
        while state.membership_gate.try_read().is_ok() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the relink never queued for the membership writer");
    // Demote before the handler can take the writer.
    state
        .wdb
        .ingest_event(
            "rbac",
            "remove_role",
            &json!({"userId": admin_uid, "workspaceId": "default-workspace", "role": "Admin"}),
        )
        .await
        .unwrap();
    drop(hold);
    assert_eq!(reorder_outcome(&mut admin).await, "reorder-channels-error");
    let v = state.wdb.get_channel(&room).await.unwrap().unwrap();
    assert_eq!(v.parent_id, None, "a demoted admin must not relink a voice room");
}

#[tokio::test(flavor = "current_thread")]
async fn queued_self_move_is_refused_after_a_destination_channel_ban() {
    use wabi_server::channel_access::publication_gate;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let open = unique_relay_channel(&state, "open source", owner).await;
    let dest = unique_relay_channel(&state, "ban destination", owner).await;
    for channel in [&open, &dest] {
        for uid in [member, owner] {
            state.wdb.add_channel_member(channel, uid, MemberRole::Member).await.unwrap();
        }
    }
    let app = app(&state);
    let io = state.socket_io().unwrap();
    let mut mover = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    mover.emit("voice-channel-join", json!({"channelId": open})).await;
    mover.event("voice-channel-admitted").await;
    mover.barrier().await;
    mover.events.clear();

    let gate = publication_gate(&state, &dest).lock().await;
    mover
        .emit(
            "move-user-to-voice-channel",
            json!({"targetUserId": format!("user-{member}"), "toChannelId": dest}),
        )
        .await;
    mover.barrier().await;
    assert!(
        !mover.events.iter().any(|e| e[0] == "breakout-user-moved"),
        "self-move escaped the held publication gate"
    );
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&dest, member as i64, "queued self-move ban", None)
        .await
        .unwrap();
    let mut eviction = Box::pin(wabi_server::socketio::evict_channel_user(
        &io,
        &state,
        &dest,
        member as i64,
    ));
    assert!(futures::poll!(eviction.as_mut()).is_pending());
    drop(gate);
    tokio::time::timeout(Duration::from_secs(3), eviction).await.unwrap();
    // The queued move rechecks access under the gate and is refused, so it
    // records no destination admission for the eviction to have missed.
    mover.event("move-user-to-voice-channel-error").await;
    mover.barrier().await;
    assert!(
        !mover.events.iter().any(|e| e[0] == "breakout-user-moved" || e[0] == "voice-self-moved"),
        "a self-move queued behind a channel ban still entered the destination: {:?}",
        mover.events
    );
}

/// The first of `names` this client receives, removed from its queue.
async fn reply_of(client: &mut SocketClient, names: &[&str]) -> (String, Value) {
    let missing = format!("no {names:?} event");
    client
        .poll_until(20, EVENT_DEADLINE, &missing, |events| {
            let index = events
                .iter()
                .position(|event| names.iter().any(|name| event[0] == *name))?;
            let event = events.remove(index);
            Some((event[0].as_str().unwrap().to_string(), event[1].clone()))
        })
        .await
}

/// Lifting a server ban is a staff power on the banned account: a non-owner
/// admin cannot unban a peer admin the owner banned, but still unbans a member.
#[tokio::test]
async fn unbanning_an_administrator_is_for_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let banned_admin = staff_account(&state, "banned admin", "Admin", owner).await;
    let admin = staff_account(&state, "acting admin", "Admin", owner).await;
    let app = app(&state);
    let mut owner_client = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut actor = SocketClient::connect(&app, &jwt(&state, &claims(admin, false))).await;
    let blacklist = state.get_blacklist().await.unwrap();

    for target in [banned_admin, member] {
        owner_client.emit("admin-ban-user", json!({"requestId": format!("ban-{target}"), "targetUserId": target})).await;
        owner_client.event("admin-ban-success").await;
        assert!(blacklist.is_user_banned(target as i64).await.is_some());
    }
    actor.barrier().await;
    actor.events.clear();

    actor.emit("admin-unban-user", json!({"requestId": "peer", "targetUserId": banned_admin})).await;
    let (kind, reply) = reply_of(&mut actor, &["admin-unban-success", "admin-unban-error"]).await;
    assert_eq!(kind, "admin-unban-error", "a non-owner admin must not lift a ban on an administrator: {reply}");
    assert_eq!(reply["targetUserId"], banned_admin);
    assert!(blacklist.is_user_banned(banned_admin as i64).await.is_some(), "the ban still holds");
    actor.barrier().await;
    assert!(!actor.events.iter().any(|event| event[0] == "user-unbanned"), "a refused unban broadcasts nothing");

    // A lower-ranked account's ban is still the admin's to lift, and the owner
    // lifts the admin's.
    actor.emit("admin-unban-user", json!({"requestId": "member", "targetUserId": member})).await;
    let (kind, _) = reply_of(&mut actor, &["admin-unban-success", "admin-unban-error"]).await;
    assert_eq!(kind, "admin-unban-success");
    assert!(blacklist.is_user_banned(member as i64).await.is_none());
    owner_client.emit("admin-unban-user", json!({"requestId": "owner", "targetUserId": banned_admin})).await;
    owner_client.event("admin-unban-success").await;
    assert!(blacklist.is_user_banned(banned_admin as i64).await.is_none());
}

/// Emoji are content their uploader owns: an admin deletes only its own and
/// those uploaded by a lower rank; the owner deletes anyone's.
#[tokio::test]
async fn emoji_deletion_reaches_only_uploads_of_lower_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let admin = staff_account(&state, "emoji admin", "Admin", owner).await;
    let peer_admin = staff_account(&state, "emoji peer admin", "Admin", owner).await;
    for (name, uploader) in [("by_owner", owner), ("by_peer", peer_admin), ("by_member", member), ("by_self", admin)] {
        state
            .wdb
            .upsert_emote(name, "/uploads/canary", name, "", "custom", "emoji", uploader)
            .await
            .unwrap();
    }
    let app = app(&state);
    let mut actor = SocketClient::connect(&app, &jwt(&state, &claims(admin, false))).await;
    let mut owner_client = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let exists = |name: &'static str| {
        let state = state.clone();
        async move { state.wdb.get_emotes().await.unwrap().iter().any(|emote| emote.name == name) }
    };

    for name in ["by_owner", "by_peer"] {
        actor.emit("delete-emoji", json!({"name": name})).await;
        let (kind, reply) = reply_of(&mut actor, &["delete-emoji-success", "delete-emoji-error"]).await;
        assert_eq!(kind, "delete-emoji-error", "a non-owner admin must not delete {name}: {reply}");
        assert!(exists(name).await, "{name} must survive a refused delete");
    }
    actor.barrier().await;
    assert!(!actor.events.iter().any(|event| event[0] == "emojis-list"), "a refused delete broadcasts nothing");

    for name in ["by_member", "by_self"] {
        actor.emit("delete-emoji", json!({"name": name})).await;
        let (kind, reply) = reply_of(&mut actor, &["delete-emoji-success", "delete-emoji-error"]).await;
        assert_eq!(kind, "delete-emoji-success", "{name}: {reply}");
        assert!(!exists(name).await);
    }
    owner_client.emit("delete-emoji", json!({"name": "by_peer"})).await;
    owner_client.event("delete-emoji-success").await;
    assert!(!exists("by_peer").await);
    assert!(exists("by_owner").await);
}

/// Emoji deletion is a staff power: a member or a guest socket is refused
/// before any rank comparison, and nothing is deleted or broadcast.
#[tokio::test]
async fn non_admin_cannot_delete_a_custom_emoji() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    state
        .wdb
        .upsert_emote("party", "/uploads/party.png", "Party", "", "custom", "image", owner)
        .await
        .unwrap();
    let app = app(&state);
    let mut observer = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let member_client = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let guest_client = connect_guest(&app, &state, guest).await;
    let exists = || {
        let state = state.clone();
        async move { state.wdb.get_emotes().await.unwrap().iter().any(|emote| emote.name == "party") }
    };
    observer.barrier().await;
    observer.events.clear();

    for mut actor in [member_client, guest_client] {
        actor.emit("delete-emoji", json!({"name": "party"})).await;
        let (kind, reply) = reply_of(&mut actor, &["delete-emoji-success", "delete-emoji-error"]).await;
        assert_eq!(kind, "delete-emoji-error", "{reply}");
        assert_eq!(reply["error"], "Only admins can delete emojis");
        assert!(exists().await, "the emote must survive a refused delete");
    }
    observer.barrier().await;
    assert!(!observer.events.iter().any(|event| event[0] == "emojis-list"), "a refused delete broadcasts nothing");

    observer.emit("delete-emoji", json!({"name": "party"})).await;
    observer.event("delete-emoji-success").await;
    assert!(!exists().await);
}

/// Banning is a staff power: a member or a guest socket is refused, and the
/// refusal neither blacklists, commits, evicts nor announces anything.
#[tokio::test]
async fn non_staff_cannot_ban_and_nothing_is_revoked_or_broadcast() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let target = state.wdb.create_user("ban target", None, "registered-test-hash").await.unwrap();
    let app = app(&state);
    let mut owner_client = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut target_client = SocketClient::connect(&app, &jwt(&state, &claims(target, false))).await;
    let member_client = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let guest_client = connect_guest(&app, &state, guest).await;
    let blacklist = state.get_blacklist().await.unwrap();
    for client in [&mut owner_client, &mut target_client] {
        client.barrier().await;
        client.events.clear();
    }
    let before = state.wdb.engine().projection_state().applied_commit_seq();

    for mut actor in [member_client, guest_client] {
        actor.emit("admin-ban-user", json!({"requestId": "x", "targetUserId": target})).await;
        let (kind, reply) = reply_of(&mut actor, &["admin-ban-success", "admin-ban-error"]).await;
        assert_eq!(kind, "admin-ban-error", "{reply}");
        assert_eq!(reply["error"], "Only admins can ban users");
        assert!(blacklist.is_user_banned(target as i64).await.is_none());
        assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);
    }
    target_client.barrier().await;
    assert!(!target_client.events.iter().any(|event| event[0] == "auth-revoked" || event[0] == "user-banned"),
        "the target was evicted or told of a ban by a refused request");
    owner_client.barrier().await;
    assert!(!owner_client.events.iter().any(|event| event[0] == "user-banned"), "a refused ban broadcasts nothing");

    owner_client.emit("admin-ban-user", json!({"requestId": "x", "targetUserId": target})).await;
    owner_client.event("admin-ban-success").await;
    assert!(blacklist.is_user_banned(target as i64).await.is_some());
}

/// Lifting a server ban is a staff power: a member socket is refused and the
/// ban holds.
#[tokio::test]
async fn non_staff_cannot_lift_a_server_ban() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let stranger = state.wdb.create_user("stranger", None, "registered-test-hash").await.unwrap();
    let app = app(&state);
    let mut owner_client = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut actor = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let blacklist = state.get_blacklist().await.unwrap();
    owner_client.emit("admin-ban-user", json!({"requestId": "b", "targetUserId": stranger})).await;
    owner_client.event("admin-ban-success").await;
    assert!(blacklist.is_user_banned(stranger as i64).await.is_some());
    owner_client.barrier().await;
    owner_client.events.clear();

    actor.emit("admin-unban-user", json!({"requestId": "u", "targetUserId": stranger})).await;
    let (kind, reply) = reply_of(&mut actor, &["admin-unban-success", "admin-unban-error"]).await;
    assert_eq!(kind, "admin-unban-error", "{reply}");
    assert_eq!(reply["error"], "Only admins can unban users");
    assert!(blacklist.is_user_banned(stranger as i64).await.is_some(), "the ban still holds");
    owner_client.barrier().await;
    assert!(!owner_client.events.iter().any(|event| event[0] == "user-unbanned"), "a refused unban broadcasts nothing");

    owner_client.emit("admin-unban-user", json!({"requestId": "u", "targetUserId": stranger})).await;
    owner_client.event("admin-unban-success").await;
    assert!(blacklist.is_user_banned(stranger as i64).await.is_none());
}

/// Reception is the owner's alone: a non-owner admin and a member are refused
/// and no namespace-wide toggle is announced.
#[tokio::test]
async fn only_the_owner_toggles_reception() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let admin = staff_account(&state, "reception admin", "Admin", owner).await;
    let app = app(&state);
    let mut observer = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let admin_client = SocketClient::connect(&app, &jwt(&state, &claims(admin, false))).await;
    let member_client = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let owner_client = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    observer.barrier().await;
    observer.events.clear();

    for mut actor in [admin_client, member_client] {
        actor.emit("toggle-reception", json!({"enabled": true})).await;
        let (kind, reply) = reply_of(&mut actor, &["toggle-reception-success", "toggle-reception-error"]).await;
        assert_eq!(kind, "toggle-reception-error", "{reply}");
        assert_eq!(reply["error"], "Only the server owner can manage Reception");
    }
    observer.barrier().await;
    assert!(!observer.events.iter().any(|event| event[0] == "toggle-reception-success"), "a refused toggle broadcasts nothing");

    owner_client.emit("toggle-reception", json!({"enabled": true})).await;
    assert_eq!(observer.event("toggle-reception-success").await["enabled"], true);
}

/// Nobody bans the server owner, and the refusal says so rather than falling
/// through to the rank check.
#[tokio::test]
async fn nobody_can_ban_the_server_owner() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let admin = staff_account(&state, "owner ban admin", "Admin", owner).await;
    let app = app(&state);
    let mut owner_client = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut actor = SocketClient::connect(&app, &jwt(&state, &claims(admin, false))).await;
    let blacklist = state.get_blacklist().await.unwrap();
    owner_client.barrier().await;
    owner_client.events.clear();
    let before = state.wdb.engine().projection_state().applied_commit_seq();

    actor.emit("admin-ban-user", json!({"requestId": "o", "targetUserId": owner})).await;
    let (kind, reply) = reply_of(&mut actor, &["admin-ban-success", "admin-ban-error"]).await;
    assert_eq!(kind, "admin-ban-error", "{reply}");
    assert_eq!(reply["error"], "The server owner cannot be banned");
    assert!(blacklist.is_user_banned(owner as i64).await.is_none());
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);
    owner_client.barrier().await;
    assert!(!owner_client.events.iter().any(|event| event[0] == "auth-revoked" || event[0] == "user-banned"),
        "the owner was evicted or told of a ban by a refused request");

    // The same admin still bans a member, so the refusal is about the target.
    actor.emit("admin-ban-user", json!({"requestId": "m", "targetUserId": member})).await;
    let (kind, reply) = reply_of(&mut actor, &["admin-ban-success", "admin-ban-error"]).await;
    assert_eq!(kind, "admin-ban-success", "{reply}");
    assert!(blacklist.is_user_banned(member as i64).await.is_some());
}

/// A server whose config names `admins` as configured admins.
async fn server_with_admins(path: &Path, admins: Vec<i64>) -> Arc<AppState> {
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
            admin_user_ids: admins,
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

/// A staff edit of another account's message in a community channel reaches
/// only authors the editor strictly outranks: not the owner, not a peer admin,
/// and a configured admin is a peer of a role admin.
#[tokio::test]
async fn staff_edit_reaches_only_authors_of_lower_rank() {
    let dir = tempfile::tempdir().unwrap();
    // Accounts are numbered in creation order from 3; the fourth (6) is
    // the configured admin.
    let state = server_with_admins(dir.path(), vec![6]).await;
    let mut ids = Vec::new();
    for name in ["owner", "admin-a", "admin-b", "admin-c", "member-u"] {
        ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
    }
    let [owner, admin_a, admin_b, admin_c, member_u] = [ids[0], ids[1], ids[2], ids[3], ids[4]];
    assert_eq!(admin_c, 6, "fixture: the configured admin id");
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    for id in [admin_a, admin_b] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": id,
            "workspaceId": "default-workspace", "role": "Admin", "assignedBy": owner})).await.unwrap();
    }
    assert!(state.is_admin(admin_a as i64).await && !state.is_owner(admin_a as i64).await);
    assert!(state.is_admin(admin_c as i64).await && !state.has_role(admin_c as i64, "Admin").await);
    let room = state.wdb.create_channel("ranked edits", ChannelKind::Text, owner, false).await.unwrap();
    for id in &ids[1..] {
        state.wdb.add_channel_member(&room, *id, MemberRole::Member).await.unwrap();
    }
    let post = |author: u64, text: &'static str| {
        let state = state.clone();
        let room = room.clone();
        async move { state.wdb.send_message(&room, author, text, false, &[]).await.unwrap() }
    };
    let by_owner = post(owner, "owner").await;
    let by_a = post(admin_a, "admin a").await;
    let by_b = post(admin_b, "admin b").await;
    let by_u = post(member_u, "member u").await;
    let by_u_own = post(member_u, "member u own").await;

    let app = app(&state);
    let mut observer = SocketClient::connect(&app, &jwt(&state, &claims(member_u, false))).await;
    observer.emit("join-channel", json!(room)).await;
    observer.event("channel-messages").await;
    let mut clients = std::collections::HashMap::new();
    for actor in [owner, admin_a, admin_c] {
        let mut client = SocketClient::connect(&app, &jwt(&state, &claims(actor, false))).await;
        client.emit("join-channel", json!(room)).await;
        client.event("channel-messages").await;
        clients.insert(actor, client);
    }
    let content = |id: String| {
        let state = state.clone();
        async move { state.wdb.get_message_typed(&id).await.unwrap().unwrap().content }
    };

    for (actor, message, text) in [(admin_a, &by_owner, "owner"), (admin_a, &by_b, "admin b"), (admin_c, &by_b, "admin b")] {
        let client = clients.get_mut(&actor).unwrap();
        client.emit("edit-message", json!({"channelId": room, "messageId": message, "newText": "rewritten"})).await;
        let (name, error) = reply_of(client, &["edit-error", "message-edited"]).await;
        assert_eq!(name, "edit-error", "{actor} rewrote {message}: {error}");
        assert_eq!(error["messageId"], json!(message));
        assert_eq!(error["code"], "rank", "{actor} editing {message}: {error}");
        assert_eq!(content(message.clone()).await, text, "{actor} must not rewrite {message}");
    }

    async fn edited(client: &mut SocketClient, room: &str, message: &str) {
        client.emit("edit-message", json!({"channelId": room, "messageId": message, "newText": "edited"})).await;
        loop {
            let (name, event) = reply_of(client, &["edit-error", "message-edited"]).await;
            assert_eq!(name, "message-edited", "edit of {message} refused: {event}");
            if event["messageId"] == json!(message) {
                return;
            }
        }
    }
    edited(clients.get_mut(&admin_a).unwrap(), &room, &by_u).await;
    edited(clients.get_mut(&owner).unwrap(), &room, &by_a).await;
    for message in [&by_u, &by_a] {
        assert_eq!(content(message.clone()).await, "edited");
    }
    // The author's own edit is the last broadcast on the room; no refused
    // edit came through before it.
    observer.emit("edit-message", json!({"channelId": room, "messageId": by_u_own, "newText": "edited"})).await;
    let mut broadcast = Vec::new();
    loop {
        let (name, event) = reply_of(&mut observer, &["edit-error", "message-edited"]).await;
        assert_eq!(name, "message-edited", "the author's own edit was refused: {event}");
        broadcast.push(event["messageId"].clone());
        if event["messageId"] == json!(by_u_own) {
            break;
        }
    }
    for message in [&by_owner, &by_b] {
        assert!(!broadcast.contains(&json!(message)), "refused edit of {message} was broadcast");
    }
}

/// A text channel with owner and member, both sockets joined to its board.
async fn board_channel(state: &Arc<AppState>, app: &Router, owner: u64, member: u64) -> (String, SocketClient, SocketClient) {
    let channel = state
        .wdb
        .create_channel("cursor board", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for uid in [owner, member] {
        state.wdb.add_channel_member(&channel, uid, MemberRole::Member).await.unwrap();
    }
    let board = format!("channel:{channel}");
    let mut drawer = SocketClient::connect(app, &jwt(state, &claims(owner, false))).await;
    let mut viewer = SocketClient::connect(app, &jwt(state, &claims(member, false))).await;
    for client in [&mut drawer, &mut viewer] {
        client.emit("whiteboard:join", json!({"boardId": board})).await;
        assert_eq!(client.event("whiteboard:joined").await["boardId"], board.as_str());
    }
    (board, drawer, viewer)
}

/// The member's cursor is refused, the owner's still reaches the member.
async fn assert_member_cursor_not_relayed(board: &str, owner: u64, member: u64, owner_socket: &mut SocketClient, member_socket: &mut SocketClient) {
    owner_socket.barrier().await;
    owner_socket.events.clear();
    member_socket.emit("whiteboard:cursor", json!({"boardId": board, "cursor": {"x": 1, "y": 2}})).await;
    member_socket.barrier().await;
    owner_socket.emit("whiteboard:cursor", json!({"boardId": board, "cursor": {"x": 3, "y": 4}})).await;
    let allowed = member_socket.event("whiteboard:cursor").await;
    assert_eq!(allowed["userId"], format!("user-{owner}"), "{allowed}");
    assert_eq!(allowed["cursor"]["x"], 3);
    owner_socket.barrier().await;
    assert!(
        !owner_socket
            .events
            .iter()
            .any(|event| event[0] == "whiteboard:cursor" && event[1]["userId"] == format!("user-{member}")),
        "a refused member's cursor was relayed: {:?}",
        owner_socket.events
    );
}

#[tokio::test]
async fn timed_out_member_cursor_is_not_relayed() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (board, mut owner_socket, mut member_socket) = board_channel(&state, &app, owner, member).await;
    time_out_in_channel(&state, board.strip_prefix("channel:").unwrap(), member).await;
    assert_member_cursor_not_relayed(&board, owner, member, &mut owner_socket, &mut member_socket).await;
}

#[tokio::test]
async fn unacknowledged_rules_member_cursor_is_not_relayed() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (board, mut owner_socket, mut member_socket) = board_channel(&state, &app, owner, member).await;
    let response = app
        .clone()
        .oneshot(
            Request::put("/server-center/rules")
                .header("authorization", format!("Bearer {}", jwt(&state, &claims(owner, false))))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({"text": "Be kind.", "requireAckBeforePosting": true, "materialChange": true}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_member_cursor_not_relayed(&board, owner, member, &mut owner_socket, &mut member_socket).await;
}

#[tokio::test]
async fn non_member_whiteboard_join_does_not_wait_on_the_channel_gate() {
    use wabi_server::channel_access::publication_gate;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let outsider = state
        .wdb
        .create_user("outsider", None, "registered-test-hash")
        .await
        .unwrap();
    let channel = state
        .wdb
        .create_channel("gated board", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for uid in [owner, member] {
        state.wdb.add_channel_member(&channel, uid, MemberRole::Member).await.unwrap();
    }
    let board = format!("channel:{channel}");
    let app = app(&state);
    let mut stranger = SocketClient::connect(&app, &jwt(&state, &claims(outsider, false))).await;
    let mut insider = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;

    let gate = publication_gate(&state, &channel).lock().await;
    stranger.emit("whiteboard:join", json!({"boardId": board})).await;
    let refused = tokio::time::timeout(Duration::from_secs(1), stranger.event("whiteboard:error"))
        .await
        .expect("a non-member's whiteboard:join waited on the channel's publication gate");
    assert_eq!(refused["code"], "UNAUTHORIZED", "{refused}");
    assert_eq!(refused["boardId"], board.as_str(), "{refused}");
    drop(gate);

    stranger.barrier().await;
    assert!(
        !stranger.events.iter().any(|event| event[0] == "whiteboard:joined"),
        "a non-member joined the board: {:?}",
        stranger.events
    );
    insider.emit("whiteboard:join", json!({"boardId": board})).await;
    assert_eq!(insider.event("whiteboard:joined").await["boardId"], board.as_str());
}

#[tokio::test]
async fn non_member_whiteboard_snapshot_patch_and_cursor_do_not_wait_on_the_channel_gate() {
    use wabi_server::channel_access::publication_gate;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let outsider = state
        .wdb
        .create_user("outsider", None, "registered-test-hash")
        .await
        .unwrap();
    let channel = state
        .wdb
        .create_channel("gated board", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for uid in [owner, member] {
        state.wdb.add_channel_member(&channel, uid, MemberRole::Member).await.unwrap();
    }
    let board = format!("channel:{channel}");
    let app = app(&state);
    let mut stranger = SocketClient::connect(&app, &jwt(&state, &claims(outsider, false))).await;

    let gate = publication_gate(&state, &channel).lock().await;
    stranger
        .emit("whiteboard:snapshot", json!({"boardId": board, "document": {"elements": []}}))
        .await;
    let refused = tokio::time::timeout(Duration::from_secs(1), stranger.event("whiteboard:error"))
        .await
        .expect("a non-member's whiteboard:snapshot waited on the channel's publication gate");
    assert_eq!(refused["code"], "UNAUTHORIZED", "{refused}");
    assert_eq!(refused["boardId"], board.as_str(), "{refused}");

    stranger
        .emit("whiteboard:patch", json!({"boardId": board, "patchId": "p1", "patch": {"ops": []}}))
        .await;
    let refused = tokio::time::timeout(Duration::from_secs(1), stranger.event("whiteboard:error"))
        .await
        .expect("a non-member's whiteboard:patch waited on the channel's publication gate");
    assert_eq!(refused["code"], "UNAUTHORIZED", "{refused}");
    assert_eq!(refused["boardId"], board.as_str(), "{refused}");

    stranger
        .emit("whiteboard:cursor", json!({"boardId": board, "cursor": {"x": 1, "y": 1}}))
        .await;
    let refused = tokio::time::timeout(Duration::from_secs(1), stranger.event("whiteboard:error"))
        .await
        .expect("a non-member's whiteboard:cursor waited on the channel's publication gate");
    assert_eq!(refused["channelId"], channel.as_str(), "{refused}");
    drop(gate);
}

/// Bob (owner), Carol and Mallory sit in one Voice room's roster.
async fn voice_trio(state: &Arc<AppState>, app: &Router, owner: u64, name: &str, carol_role: &str)
    -> (String, u64, SocketClient, SocketClient, SocketClient) {
    let carol = staff_account(state, &format!("{name} carol"), carol_role, owner).await;
    let mallory = state.wdb.create_user(&format!("{name} mallory"), None, "registered-test-hash").await.unwrap();
    let room = state.wdb.create_channel(name, ChannelKind::Voice, owner, false).await.unwrap();
    for uid in [carol, mallory] {
        state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let mut bob = SocketClient::connect(app, &jwt(state, &claims(owner, false))).await;
    let mut carol_client = SocketClient::connect(app, &jwt(state, &claims(carol, false))).await;
    let mut mallory_client = SocketClient::connect(app, &jwt(state, &claims(mallory, false))).await;
    for client in [&mut bob, &mut carol_client, &mut mallory_client] {
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        assert_eq!(client.event("voice-channel-admitted").await["channelId"], room.as_str());
    }
    (room, mallory, bob, carol_client, mallory_client)
}

/// After Mallory lost access to `room`: Bob's screen share and offer do not
/// reach her, her channel recording names nobody's room, and Bob and Carol
/// still share the room's signaling.
async fn assert_voice_slot_gone(
    room: &str, owner: u64, mallory: u64,
    bob: &mut SocketClient, carol: &mut SocketClient, mallory_client: &mut SocketClient,
) {
    let mallory_stable = format!("user-{mallory}");
    mallory_client.barrier().await;
    mallory_client.events.clear();

    bob.emit("start-screen-share", json!({"channelId": room, "requestId": "after-revocation"})).await;
    let targets = bob.event("screen-share-targets").await;
    let ids: Vec<&str> = targets["targets"].as_array().unwrap().iter()
        .filter_map(|target| target["userId"].as_str()).collect();
    assert!(!ids.contains(&mallory_stable.as_str()), "revoked account still a screen-share target: {targets}");
    assert!(ids.iter().any(|id| id.starts_with("user-") && *id != mallory_stable),
        "the retained participant lost the screen share: {targets}");
    assert_eq!(carol.event("screen-share-started").await["senderId"], format!("user-{owner}"));
    bob.emit("webrtc-offer", json!({"channelId": room, "targetId": mallory_client.socket_id,
        "offer": {"type": "offer", "sdp": "revoked-canary"}})).await;

    mallory_client.emit("call-recording-set-active", json!({"active": true, "scope": "channel"})).await;
    bob.emit("call-recording-set-active", json!({"active": true, "scope": "channel"})).await;
    let own = carol.event("call-recording-presence-changed").await;
    assert_eq!(own["recorder"]["userId"], format!("user-{owner}"), "{own}");
    assert_eq!(own["channelIds"], json!([room]), "{own}");

    for client in [&mut *bob, &mut *mallory_client] {
        client.barrier().await;
    }
    assert!(
        !mallory_client.events.iter().any(|event| event[0] == "screen-share-started" || event[0] == "webrtc-offer"),
        "revoked account still received the room's signaling: {:?}", mallory_client.events
    );
    assert!(
        !bob.events.iter().chain(carol.events.iter()).any(|event| event[0] == "call-recording-presence-changed"
            && event[1]["recorder"]["userId"] == mallory_stable.as_str()),
        "revoked account announced a recording in the room: {:?}", bob.events
    );
    // The room's remaining participants are told the slot is gone.
    assert!(
        bob.events.iter().any(|event| event[0] == "voice-channel-user-left" && event[1]["channelId"] == room
            && event[1]["userId"] == mallory_stable.as_str()
            && event[1]["socketId"] == mallory_client.socket_id.as_str()),
        "the room was not told the revoked account left: {:?}", bob.events
    );
}

#[tokio::test]
async fn channel_ban_drops_voice_roster_consent_for_screen_share_and_recording() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (room, mallory, mut bob, mut carol, mut mallory_client) =
        voice_trio(&state, &app, owner, "banned voice room", "Member").await;
    state.get_blacklist().await.unwrap()
        .restrict_channel(&room, mallory as i64, "ban", None).await.unwrap();
    let io = state.socket_io().unwrap();
    wabi_server::socketio::evict_channel_user(&io, &state, &room, mallory as i64).await;
    assert_voice_slot_gone(&room, owner, mallory, &mut bob, &mut carol, &mut mallory_client).await;
}

#[tokio::test]
async fn raised_gate_drops_voice_roster_slot() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (room, mallory, mut bob, mut carol, mut mallory_client) =
        voice_trio(&state, &app, owner, "gated voice room", "Admin").await;
    let gate = Request::put(format!("/server-center/channel-gates/{room}"))
        .header("authorization", format!("Bearer {}", jwt(&state, &claims(owner, false))))
        .header("content-type", "application/json")
        .body(Body::from(json!({"minRole": "admin"}).to_string())).unwrap();
    assert_eq!(app.clone().oneshot(gate).await.unwrap().status(), StatusCode::OK);
    assert_voice_slot_gone(&room, owner, mallory, &mut bob, &mut carol, &mut mallory_client).await;
}

#[tokio::test]
async fn channel_ban_withdraws_a_recording_announced_before_it() {
    let _alone = no_other_recordings().await;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (room, mallory, mut bob, mut carol, mallory_client) =
        voice_trio(&state, &app, owner, "recorded banned room", "Member").await;
    let mallory_stable = format!("user-{mallory}");
    mallory_client.emit("call-recording-set-active", json!({"active": true, "scope": "channel"})).await;
    for client in [&mut bob, &mut carol] {
        let started = client.event("call-recording-presence-changed").await;
        assert_eq!(started["active"], true, "{started}");
        assert_eq!(started["recorder"]["userId"], mallory_stable.as_str());
        assert_eq!(started["channelIds"], json!([room]));
    }

    state.get_blacklist().await.unwrap()
        .restrict_channel(&room, mallory as i64, "ban", None).await.unwrap();
    let io = state.socket_io().unwrap();
    wabi_server::socketio::evict_channel_user(&io, &state, &room, mallory as i64).await;

    for client in [&mut bob, &mut carol] {
        let stopped = client.event("call-recording-presence-changed").await;
        assert_eq!(stopped["active"], false, "{stopped}");
        assert_eq!(stopped["recorder"]["userId"], mallory_stable.as_str());
        assert_eq!(stopped["channelIds"], json!([room]));
    }
}

#[tokio::test]
async fn voice_offer_refused_to_peer_that_kept_its_slot_but_lost_access() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (room, mallory, mut bob, mut carol, mut mallory_client) =
        voice_trio(&state, &app, owner, "stale slot voice room", "Member").await;
    // Ban without eviction: Mallory's roster slot stays, her access does not.
    state.get_blacklist().await.unwrap()
        .restrict_channel(&room, mallory as i64, "ban", None).await.unwrap();
    mallory_client.barrier().await;
    mallory_client.events.clear();

    bob.emit("webrtc-offer", json!({"channelId": room, "targetId": mallory_client.socket_id,
        "offer": {"type": "offer", "sdp": "stale-slot-canary"}})).await;
    bob.emit("webrtc-offer", json!({"channelId": room, "targetId": carol.socket_id,
        "offer": {"type": "offer", "sdp": "retained-canary"}})).await;
    // The retained peer still gets channel-scoped signaling.
    assert_eq!(carol.event("webrtc-offer").await["offer"]["sdp"], "retained-canary");

    for client in [&mut bob, &mut mallory_client] {
        client.barrier().await;
    }
    assert!(
        !mallory_client.events.iter().any(|event| event[0] == "webrtc-offer"),
        "a roster slot without access still received an offer: {:?}", mallory_client.events
    );
}

/// Q20: a server-muted member sends nothing in a voice room, the
/// browser-to-browser screen-share fallback included. She may still answer
/// someone else's share, and sharing works again after the unmute.
#[tokio::test]
async fn server_muted_member_cannot_start_a_peer_screen_share_in_a_voice_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (room, mallory, mut bob, mut carol, mut mallory_client) =
        voice_trio(&state, &app, owner, "muted share room", "Member").await;
    let mallory_stable = format!("user-{mallory}");
    let session = format!("channel:{room}");
    const REFUSAL: &str = "You are muted in this voice room, so you cannot share your screen here";

    // The real moderation path: the mute drops her slot, a rejoin restores it muted.
    bob.emit("voice-mute", json!({"channelId": room, "targetUserId": mallory})).await;
    assert_eq!(bob.event("voice-user-muted").await["dbUserId"], mallory);
    mallory_client.emit("voice-channel-join", json!({"channelId": room})).await;
    assert_eq!(mallory_client.event("voice-channel-admitted").await["serverMuted"], true);
    for client in [&mut bob, &mut carol, &mut mallory_client] {
        client.barrier().await;
        client.events.clear();
    }

    mallory_client.emit("start-screen-share", json!({"channelId": room, "requestId": "muted-share"})).await;
    mallory_client.barrier().await;
    assert!(
        !mallory_client.events.iter().any(|event| event[0] == "screen-share-targets"),
        "a server-muted member got screen-share targets: {:?}", mallory_client.events
    );
    let refused = mallory_client.event("screen-share-error").await;
    assert_eq!(refused["requestId"], "muted-share", "{refused}");
    assert_eq!(refused["channelId"], room.as_str(), "{refused}");
    assert_eq!(refused["error"], REFUSAL, "{refused}");
    mallory_client.emit("webrtc-offer", json!({"channelId": room, "targetId": carol.socket_id,
        "offer": {"type": "offer", "sdp": "muted-canary"}})).await;

    // Twins: Bob still shares and offers; Mallory may still answer him.
    bob.emit("start-screen-share", json!({"channelId": room, "requestId": "staff-share"})).await;
    bob.event("screen-share-targets").await;
    assert_eq!(carol.event("screen-share-started").await["senderId"], format!("user-{owner}"));
    bob.emit("webrtc-offer", json!({"channelId": room, "targetId": carol.socket_id,
        "offer": {"type": "offer", "sdp": "staff-canary"}})).await;
    assert_eq!(carol.event("webrtc-offer").await["offer"]["sdp"], "staff-canary");
    mallory_client.emit("webrtc-answer", json!({"channelId": room, "targetId": bob.socket_id,
        "answer": {"type": "answer", "sdp": "muted-answer"}})).await;
    assert_eq!(bob.event("webrtc-answer").await["answer"]["sdp"], "muted-answer");

    // The relay already refuses every source from a muted sender.
    for client in [&mut carol, &mut mallory_client] {
        client.emit("join-wabidb-call", json!({"channelId": room, "sessionId": session, "requestId": "muted-relay"})).await;
        client.event("wabidb-call-joined").await;
    }
    for (seq, (kind, source)) in [("video", "screen"), ("audio", "screen"), ("video", "camera")].into_iter().enumerate() {
        mallory_client.emit("wabidb-media", json!({"sessionId": session, "kind": kind, "source": source,
            "seq": seq + 2, "data": format!("muted-{kind}-{source}")})).await;
    }

    for client in [&mut mallory_client, &mut bob, &mut carol] {
        client.barrier().await;
    }
    assert!(
        !mallory_client.events.iter().any(|event| event[0] == "screen-share-targets"),
        "a server-muted member got screen-share targets: {:?}", mallory_client.events
    );
    for client in [&bob, &carol] {
        assert!(
            !client.events.iter().any(|event| event[0] == "screen-share-started"
                && event[1]["senderId"] == mallory_stable.as_str()),
            "a server-muted member's share was announced: {:?}", client.events
        );
    }
    assert!(
        !carol.events.iter().any(|event| event[0] == "webrtc-offer" && event[1]["offer"]["sdp"] == "muted-canary"),
        "a server-muted member's offer was forwarded: {:?}", carol.events
    );
    assert!(
        !carol.events.iter().any(|event| event[0] == "wabidb-media"
            && event[1]["data"].as_str().is_some_and(|data| data.starts_with("muted-"))),
        "a server-muted member's relay media was forwarded: {:?}", carol.events
    );

    // After the unmute her share is accepted again.
    bob.emit("voice-unmute", json!({"channelId": room, "targetUserId": mallory})).await;
    assert_eq!(bob.event("voice-user-unmuted").await["dbUserId"], mallory);
    mallory_client.emit("start-screen-share", json!({"channelId": room, "requestId": "unmuted-share"})).await;
    assert_eq!(mallory_client.event("screen-share-targets").await["requestId"], "unmuted-share");
}

#[tokio::test(flavor = "current_thread")]
async fn closing_breakouts_needs_to_outrank_every_occupant_and_creator() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let admin_a = staff_account(&state, "admin a", "Admin", owner).await;
    let admin_b = staff_account(&state, "admin b", "Admin", owner).await;
    let moderator = staff_account(&state, "moderator", "Moderator", owner).await;
    let peer_moderator = staff_account(&state, "peer moderator", "Moderator", owner).await;
    let mut parents = Vec::new();
    for name in ["owner rooms", "moderator rooms", "admin rooms", "creator rooms"] {
        let parent = unique_relay_channel(&state, name, owner).await;
        for uid in [member, owner, admin_a, admin_b, moderator, peer_moderator] {
            state.wdb.add_channel_member(&parent, uid, MemberRole::Member).await.unwrap();
        }
        parents.push(parent);
    }
    let app = app(&state);
    let connect = |uid: u64| {
        let app = app.clone();
        let token = jwt(&state, &claims(uid, false));
        async move { SocketClient::connect(&app, &token).await }
    };
    let mut owner_c = connect(owner).await;
    let mut admin_a_c = connect(admin_a).await;
    let mut admin_b_c = connect(admin_b).await;
    let mut mod_c = connect(moderator).await;
    let mut peer_c = connect(peer_moderator).await;
    let mut member_c = connect(member).await;

    async fn create(creator: &mut SocketClient, parent: &str) -> Vec<String> {
        creator.emit("create-breakout-rooms", json!({"parentChannelId": parent, "roomCount": 2})).await;
        // Skip the broadcast of an earlier case's rooms.
        let rooms = loop {
            let rooms = creator.event("breakout-rooms-created").await;
            if rooms["parentChannelId"] == parent { break rooms; }
        };
        rooms["rooms"].as_array().unwrap().iter().map(|room| room["id"].as_str().unwrap().to_string()).collect()
    }
    async fn enter(client: &mut SocketClient, room: &str) {
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        assert_eq!(client.event("voice-channel-admitted").await["channelId"], room);
    }
    async fn assert_refused(state: &Arc<AppState>, closer: &mut SocketClient, occupants: &mut [&mut SocketClient], parent: &str, rooms: &[String]) {
        for occupant in occupants.iter_mut() {
            occupant.events.clear();
        }
        closer.events.clear();
        closer.emit("close-breakout-rooms", json!({"parentChannelId": parent})).await;
        closer.barrier().await;
        assert!(
            !closer.events.iter().any(|e| e[0] == "breakout-rooms-closed" && e[1]["parentChannelId"] == parent),
            "breakouts were closed by an account that does not outrank everyone in them"
        );
        let error = closer.event("breakout-rooms-error").await;
        assert!(error["error"].as_str().unwrap().contains("outranks"), "{error}");
        for occupant in occupants.iter_mut() {
            occupant.barrier().await;
            assert!(
                !occupant.events.iter().any(|e| e[0] == "voice-self-moved" || e[0] == "voice-self-kicked"
                    || (e[0] == "breakout-rooms-closed" && e[1]["parentChannelId"] == parent)),
                "a refused close still moved or notified an occupant: {:?}", occupant.events
            );
        }
        for room in rooms {
            assert!(state.wdb.get_channel(room).await.unwrap().is_some(), "a refused close deleted breakout {room}");
        }
        // The session survives: a second create still finds it in place.
        closer.emit("create-breakout-rooms", json!({"parentChannelId": parent, "roomCount": 2})).await;
        let error = closer.event("breakout-rooms-error").await;
        assert!(error["error"].as_str().unwrap().contains("already exist"), "{error}");
    }
    async fn assert_closed(state: &Arc<AppState>, closer: &mut SocketClient, parent: &str, rooms: &[String]) {
        closer.emit("close-breakout-rooms", json!({"parentChannelId": parent})).await;
        while closer.event("breakout-rooms-closed").await["parentChannelId"] != parent {}
        for room in rooms {
            assert!(state.wdb.get_channel(room).await.unwrap().is_none());
        }
    }

    // A moderator cannot pull the owner out of the owner's breakouts; the owner closes them.
    let rooms = create(&mut owner_c, &parents[0]).await;
    enter(&mut owner_c, &rooms[0]).await;
    assert_refused(&state, &mut mod_c, &mut [&mut owner_c], &parents[0], &rooms).await;
    assert_closed(&state, &mut owner_c, &parents[0], &rooms).await;
    assert_eq!(owner_c.event("voice-self-moved").await["toChannelId"], parents[0]);

    // A moderator cannot close its own breakouts over a peer moderator; the owner can.
    let rooms = create(&mut mod_c, &parents[1]).await;
    enter(&mut peer_c, &rooms[0]).await;
    assert_refused(&state, &mut mod_c, &mut [&mut peer_c], &parents[1], &rooms).await;
    assert_closed(&state, &mut owner_c, &parents[1], &rooms).await;
    assert_eq!(peer_c.event("voice-self-moved").await["toChannelId"], parents[1]);

    // An admin cannot close breakouts holding another admin.
    let rooms = create(&mut admin_a_c, &parents[2]).await;
    enter(&mut admin_b_c, &rooms[1]).await;
    assert_refused(&state, &mut admin_a_c, &mut [&mut admin_b_c], &parents[2], &rooms).await;
    assert_closed(&state, &mut owner_c, &parents[2], &rooms).await;
    assert_eq!(admin_b_c.event("voice-self-moved").await["toChannelId"], parents[2]);

    // A moderator cannot close an admin's breakouts, even with only a member
    // inside; the admin who created them closes them, itself included.
    let rooms = create(&mut admin_a_c, &parents[3]).await;
    enter(&mut member_c, &rooms[0]).await;
    assert_refused(&state, &mut mod_c, &mut [&mut member_c], &parents[3], &rooms).await;
    enter(&mut admin_a_c, &rooms[1]).await;
    assert_closed(&state, &mut admin_a_c, &parents[3], &rooms).await;
    assert_eq!(member_c.event("voice-self-moved").await["toChannelId"], parents[3]);
    assert_eq!(admin_a_c.event("voice-self-moved").await["toChannelId"], parents[3]);
}

/// The rules gate must not run before access: an unacknowledged outsider
/// would otherwise learn which deterministic DM ids exist.
#[tokio::test]
async fn unacknowledged_outsider_cannot_tell_an_existing_dm_from_a_missing_one_by_message() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let app = app(&state);
    let existing = format!("dm-user-{owner}-user-{guest}");
    state
        .wdb
        .create_dm_channel(
            &existing,
            "secret DM",
            Some(&[format!("user-{owner}"), format!("user-{guest}")]),
            owner as i64,
        )
        .await
        .unwrap();
    let missing = format!("dm-user-{owner}-user-{}", member + 1000);
    let response = app
        .clone()
        .oneshot(
            Request::put("/server-center/rules")
                .header("authorization", format!("Bearer {}", jwt(&state, &claims(owner, false))))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({"text": "Be kind.", "requireAckBeforePosting": true, "materialChange": true}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);

    let mut outsider = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut codes = Vec::new();
    for id in [&existing, &missing] {
        outsider
            .emit("message", json!({"channelId": id, "text": "probe", "clientMessageId": id}))
            .await;
        let refused = outsider.event("message-error").await;
        assert_eq!(refused["channelId"], json!(id), "{refused}");
        codes.push(refused["code"].clone());
    }
    assert_eq!(codes[0], codes[1], "existing vs missing DM answered differently: {codes:?}");
    assert_eq!(codes[0], "access_denied");
}

/// socketioxide sends an io-level emit with an empty room list to every
/// socket (a plain `io.to(vec![])` failed this test). A DM whose recipient rooms were all filtered out (for example by a
/// channel ban that lands while the sender is past its access check) must
/// reach nobody, not the whole namespace.
#[tokio::test]
async fn an_empty_recipient_room_list_reaches_no_socket() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let io = state.socket_io().unwrap();
    let mut outsider = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut addressed = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    outsider.barrier().await;
    addressed.barrier().await;
    outsider.events.clear();
    addressed.events.clear();

    let payload = json!({"channelId": "dm-probe", "message": {"text": "nobody"}});
    wabi_server::socketio::emit_to_rooms_nonempty(&io, Vec::new(), "message", &payload)
        .await
        .unwrap();
    for client in [&mut outsider, &mut addressed] {
        client.barrier().await;
        assert!(
            !client.events.iter().any(|event| event[0] == "message"),
            "an empty recipient list reached a socket: {:?}",
            client.events
        );
    }

    // Twin: a non-empty list still reaches exactly the addressed account.
    let payload = json!({"channelId": "dm-probe", "message": {"text": "addressed"}});
    wabi_server::socketio::emit_to_rooms_nonempty(&io, vec![format!("user-{owner}")], "message", &payload)
        .await
        .unwrap();
    assert_eq!(addressed.event("message").await["message"]["text"], "addressed");
    outsider.barrier().await;
    assert!(
        !outsider.events.iter().any(|event| event[0] == "message"),
        "an addressed message reached another account: {:?}",
        outsider.events
    );
}

/// Only the owner lets an AI account into a room. A moderator who makes
/// breakout rooms moves the people along, not the AI accounts.
#[tokio::test]
async fn breakout_rooms_do_not_take_ai_accounts_along() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let parent = state.wdb.create_channel("hall", ChannelKind::Voice, owner, false).await.unwrap();
    let bot = state.wdb.create_user("hall helper", None, "x").await.unwrap();
    state.bot_registry.create(bot).await.unwrap();
    for account in [owner, member, bot] {
        state.wdb.add_channel_member(&parent, account, MemberRole::Member).await.unwrap();
    }
    let app = app(&state);
    let mut client = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    client.emit("create-breakout-rooms", json!({"parentChannelId": parent, "roomCount": 2})).await;
    let made = client.event("breakout-rooms-created").await;
    let rooms = made["rooms"].as_array().unwrap();
    assert_eq!(rooms.len(), 2);
    for room in rooms {
        let people: Vec<u64> = state.wdb.list_channel_members(room["id"].as_str().unwrap()).await.unwrap().iter().map(|m| m.user_id).collect();
        assert!(people.contains(&member) && !people.contains(&bot), "{people:?}");
    }
}

// ---------------------------------------------------------------------------
// Voice rooms follow the owner's rules about who may speak
// (docs/plans/2026-12-22-voice-room-rules.md; questions 19, 20 and 21).
// ---------------------------------------------------------------------------

/// A voice room with two breakout rooms under it; everybody in `members` is in all three.
async fn room_with_breakouts(state: &Arc<AppState>, owner_client: &mut SocketClient, owner: u64, members: &[u64]) -> (String, String, String) {
    let parent = unique_relay_channel(state, "main voice room", owner).await;
    for uid in members.iter().chain([&owner]) {
        state.wdb.add_channel_member(&parent, *uid, MemberRole::Member).await.unwrap();
    }
    owner_client.emit("create-breakout-rooms", json!({"parentChannelId": parent, "roomCount": 2})).await;
    let created = owner_client.event("breakout-rooms-created").await;
    let child = |index: usize| created["rooms"][index]["id"].as_str().unwrap().to_string();
    (parent, child(0), child(1))
}

async fn enter_voice(client: &mut SocketClient, room: &str) -> Value {
    client.emit("voice-channel-join", json!({"channelId": room})).await;
    let admitted = client.event("voice-channel-admitted").await;
    assert_eq!(admitted["channelId"], room, "{admitted}");
    admitted
}

async fn enter_relay(client: &mut SocketClient, room: &str) {
    client.emit("join-wabidb-call", json!({"channelId": room, "sessionId": format!("channel:{room}"), "requestId": "relay"})).await;
    client.event("wabidb-call-joined").await;
}

async fn speak(client: &mut SocketClient, room: &str, words: &str) {
    client.emit("wabidb-media", json!({"sessionId": format!("channel:{room}"), "kind": "audio", "seq": 2, "data": words})).await;
    client.barrier().await;
}

async fn heard(client: &mut SocketClient, words: &str) -> bool {
    client.barrier().await;
    client.events.iter().any(|event| event[0] == "wabidb-media" && event[1]["data"] == words)
}

async fn saw(client: &mut SocketClient, name: &str) -> bool {
    client.barrier().await;
    client.events.iter().any(|event| event[0] == name)
}

/// The latest list of people `client` was sent for `room`, reduced to `uid`.
async fn listed(client: &mut SocketClient, room: &str, uid: u64) -> Value {
    client.barrier().await;
    let entries = roster_entries(&client.events, room, uid);
    assert_eq!(entries.len(), 1, "{room}: {:?}", client.events);
    entries[0].clone()
}

async fn voice_policy_answer(state: &Arc<AppState>, app: &Router, uid: u64, room: &str, settings: Value) -> (StatusCode, Value) {
    call(app, Method::PUT, &format!("/voice-policy/{room}"), &jwt(state, &claims(uid, false)), json!({"voiceSettings": settings})).await
}

async fn stored_speakers(state: &Arc<AppState>, app: &Router, uid: u64, room: &str) -> Value {
    let (status, body) = call(app, Method::GET, &format!("/voice-policy/{room}"), &jwt(state, &claims(uid, false)), Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["voiceSettings"]["listenOnlySpeakers"].clone()
}

#[tokio::test(flavor = "current_thread")]
async fn staff_voice_mute_and_deafen_in_a_main_room_hold_in_its_breakout_rooms() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let retained = state.wdb.create_user("retained", None, "registered-test-hash").await.unwrap();
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut retained_c = SocketClient::connect(&app, &jwt(&state, &claims(retained, false))).await;
    let (parent, child, other) = room_with_breakouts(&state, &mut owner_c, owner, &[member, retained]).await;

    state.wdb.mute_user(&parent, owner, member, i64::MAX).await.unwrap();
    assert!(state.wdb.is_user_muted(&child, member).await.unwrap(), "the main room's mute did not reach the breakout");
    assert!(!state.wdb.is_user_muted(&child, retained).await.unwrap());
    for client in [&mut owner_c, &mut retained_c] {
        assert_eq!(enter_voice(client, &child).await["serverMuted"], false);
        enter_relay(client, &child).await;
    }
    let admitted = enter_voice(&mut member_c, &child).await;
    assert_eq!(admitted["serverMuted"], true, "{admitted}");
    // The person is told where the mute was put.
    assert_eq!(admitted["mutedIn"], json!([{"channelId": parent, "name": "main voice room"}]), "{admitted}");
    enter_relay(&mut member_c, &child).await;
    speak(&mut member_c, &child, "muted above").await;
    assert!(!heard(&mut owner_c, "muted above").await, "a muted person was heard in a breakout room");
    speak(&mut retained_c, &child, "not muted").await;
    assert!(heard(&mut owner_c, "not muted").await);

    // The breakout's chat follows too.
    for (client, accepted) in [(&mut member_c, false), (&mut retained_c, true)] {
        client.emit("join-channel", json!(child)).await;
        client.event("channel-messages").await;
        client.emit("message", json!({"channelId": child, "text": "hello", "clientMessageId": "c1"})).await;
        let (name, answer) = reply_of(client, &["message-accepted", "message-error"]).await;
        assert_eq!(name == "message-accepted", accepted, "{name} {answer}");
        if !accepted { assert_eq!(answer["error"], wabi_server::channel_access::MUTED_TEXT, "{answer}"); }
    }

    owner_c.emit("voice-unmute", json!({"channelId": parent, "targetUserId": member})).await;
    owner_c.event("voice-user-unmuted").await;
    speak(&mut member_c, &child, "lifted above").await;
    assert!(heard(&mut owner_c, "lifted above").await);

    // Deafened above: a running device hears nothing, a new one is not let in.
    state.wdb.deafen_user(&parent, owner, member).await.unwrap();
    speak(&mut owner_c, &child, "for the others").await;
    assert!(heard(&mut retained_c, "for the others").await);
    assert!(!heard(&mut member_c, "for the others").await, "a deafened person heard a breakout room");
    let mut second_device = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let admitted = enter_voice(&mut second_device, &child).await;
    assert_eq!(admitted["serverDeafened"], true, "{admitted}");
    second_device.emit("join-wabidb-call", json!({"channelId": child, "sessionId": format!("channel:{child}"), "requestId": "deaf"})).await;
    second_device.event("wabidb-call-denied").await;
    state.wdb.undeafen_user(&parent, owner, member).await.unwrap();

    // A mute put only on a breakout holds there: not above it, not beside it.
    state.wdb.mute_user(&child, owner, member, i64::MAX).await.unwrap();
    assert!(state.wdb.is_user_muted(&child, member).await.unwrap());
    assert!(!state.wdb.is_user_muted(&parent, member).await.unwrap());
    assert!(!state.wdb.is_user_muted(&other, member).await.unwrap());
    // One that ran out above does not hold below.
    state.wdb.mute_user(&parent, owner, retained, 1_000).await.unwrap();
    assert!(!state.wdb.is_user_muted(&child, retained).await.unwrap());
}

#[tokio::test(flavor = "current_thread")]
async fn a_main_room_mute_still_holds_in_a_breakout_after_the_server_restarts() {
    fn copy(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() { copy(&entry.path(), &target); } else { std::fs::copy(entry.path(), target).unwrap(); }
        }
    }
    // The router keeps the first server alive, so the "restarted" one opens a
    // copy of what is on disk.
    let dir = tempfile::tempdir().unwrap();
    let first = server(dir.path()).await;
    let (member, owner, _) = accounts(&first).await;
    let first_app = app(&first);
    let mut owner_c = SocketClient::connect(&first_app, &jwt(&first, &claims(owner, false))).await;
    let (parent, child, _) = room_with_breakouts(&first, &mut owner_c, owner, &[member]).await;
    first.wdb.mute_user(&parent, owner, member, i64::MAX).await.unwrap();
    let after = tempfile::tempdir().unwrap();
    copy(dir.path(), after.path());
    let state = server(after.path()).await;
    *state.owner_user_id.write().await = Some(owner as i64);
    let app = app(&state);
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    assert_eq!(enter_voice(&mut member_c, &child).await["serverMuted"], true);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    owner_c.emit("voice-unmute", json!({"channelId": parent, "targetUserId": member})).await;
    owner_c.event("voice-user-unmuted").await;
    assert_eq!(listed(&mut member_c, &child, member).await["isMuted"], false);
}

#[tokio::test(flavor = "current_thread")]
async fn muting_in_a_main_room_refreshes_livekit_grants_and_roster_in_its_breakout_rooms() {
    async fn jobs_for(state: &AppState, room: &str) -> Vec<Value> {
        state.job_queue.list_jobs(None).await.into_iter()
            .filter(|job| job.payload["operation"] == "update_participant_permissions" && job.payload["channelId"] == room)
            .map(|job| job.payload).collect()
    }
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let (parent, child, _) = room_with_breakouts(&state, &mut owner_c, owner, &[member]).await;
    let unrelated = unique_relay_channel(&state, "unrelated", owner).await;
    state.wdb.add_channel_member(&unrelated, member, MemberRole::Member).await.unwrap();
    isolated_livekit_room(&state, &app, &child).await;
    enter_voice(&mut member_c, &child).await;

    owner_c.emit("voice-mute", json!({"channelId": unrelated, "targetUserId": member})).await;
    owner_c.event("voice-user-muted").await;
    assert!(jobs_for(&state, &child).await.is_empty(), "a mute in an unrelated room touched the breakout");

    owner_c.emit("voice-mute", json!({"channelId": parent, "targetUserId": member})).await;
    owner_c.event("voice-user-muted").await;
    let jobs = jobs_for(&state, &child).await;
    assert_eq!(jobs.len(), 2, "the device and the account: {jobs:?}");
    for job in &jobs {
        assert_eq!(job["grants"]["canPublish"], false, "{job}");
        assert_eq!(job["grants"]["canPublishSources"], json!([]), "{job}");
    }
    assert_eq!(listed(&mut owner_c, &child, member).await["isMuted"], true);
    let told = member_c.event("voice-self-restrictions").await;
    assert_eq!((told["channelId"].clone(), told["serverMuted"].clone()), (json!(child), json!(true)), "{told}");
    assert_eq!(told["mutedIn"][0]["channelId"], parent.as_str(), "{told}");
    assert!(!saw(&mut owner_c, "voice-self-restrictions").await, "somebody else was told about the restriction");

    owner_c.emit("voice-unmute", json!({"channelId": parent, "targetUserId": member})).await;
    owner_c.event("voice-user-unmuted").await;
    let jobs = jobs_for(&state, &child).await;
    assert_eq!(jobs.len(), 4, "{jobs:?}");
    assert_eq!(jobs.iter().filter(|job| job["grants"]["canPublish"] == true).count(), 2, "{jobs:?}");
    assert_eq!(listed(&mut owner_c, &child, member).await["isMuted"], false);

    owner_c.emit("voice-deafen", json!({"channelId": parent, "targetUserId": member})).await;
    owner_c.event("voice-user-deafened").await;
    assert_eq!(jobs_for(&state, &child).await.iter().filter(|job| job["grants"]["canSubscribe"] == false).count(), 2);
    assert_eq!(listed(&mut owner_c, &child, member).await["isDeafened"], true);

    // A mute put on the breakout stays there.
    isolated_livekit_room(&state, &app, &parent).await;
    owner_c.emit("voice-mute", json!({"channelId": child, "targetUserId": member})).await;
    owner_c.event("voice-user-muted").await;
    assert!(jobs_for(&state, &parent).await.is_empty());
}

#[tokio::test(flavor = "current_thread")]
async fn lifting_a_main_room_mute_from_inside_a_breakout_is_refused_and_says_where() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let admin_a = staff_account(&state, "admin a", "Admin", owner).await;
    let admin_b = staff_account(&state, "admin b", "Admin", owner).await;
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut a = SocketClient::connect(&app, &jwt(&state, &claims(admin_a, false))).await;
    let mut b = SocketClient::connect(&app, &jwt(&state, &claims(admin_b, false))).await;
    let (parent, child, _) = room_with_breakouts(&state, &mut owner_c, owner, &[member, admin_a, admin_b]).await;

    for (place, placed, lift, lifted, refused, text) in [
        ("voice-mute", "voice-user-muted", "voice-unmute", "voice-user-unmuted", "voice-unmute-error", "This mute was placed in the main voice room; lift it there"),
        ("voice-deafen", "voice-user-deafened", "voice-undeafen", "voice-user-undeafened", "voice-undeafen-error", "This deafen was placed in the main voice room; lift it there"),
    ] {
        for target in [member, admin_b] {
            owner_c.emit(place, json!({"channelId": parent, "targetUserId": target})).await;
            owner_c.event(placed).await;
        }
        // An old row in the breakout itself changes nothing.
        if place == "voice-mute" { state.wdb.mute_user(&child, owner, member, 1_000).await.unwrap(); }
        for (client, target) in [(&mut owner_c, member), (&mut a, member), (&mut b, admin_b)] {
            client.barrier().await;
            client.events.clear();
            client.emit(lift, json!({"channelId": child, "targetUserId": target})).await;
            assert_eq!(client.event(refused).await["error"], text);
            assert!(!saw(client, lifted).await, "a lift that lifted nothing was announced");
        }
        let held = if place == "voice-mute" { state.wdb.is_user_muted(&child, member).await } else { state.wdb.is_user_deafened(&child, member).await };
        assert!(held.unwrap());
        for target in [member, admin_b] {
            owner_c.emit(lift, json!({"channelId": parent, "targetUserId": target})).await;
            owner_c.event(lifted).await;
        }
        let held = if place == "voice-mute" { state.wdb.is_user_muted(&child, member).await } else { state.wdb.is_user_deafened(&child, member).await };
        assert!(!held.unwrap());
    }

    // Admins who may act on each other get the same words, not "no recorded placer".
    std::fs::write(dir.path().join("admin_policies.json"),
        r#"{"auth_policy":{"mode":"open","allowGuest":true},"staff_peer_actions":{"adminsOnAdmins":true}}"#).unwrap();
    a.emit("voice-mute", json!({"channelId": parent, "targetUserId": admin_b})).await;
    a.event("voice-user-muted").await;
    a.events.clear();
    a.emit("voice-unmute", json!({"channelId": child, "targetUserId": admin_b})).await;
    assert_eq!(a.event("voice-unmute-error").await["error"], "This mute was placed in the main voice room; lift it there");
    a.emit("voice-unmute", json!({"channelId": parent, "targetUserId": admin_b})).await;
    a.event("voice-user-unmuted").await;
}

#[tokio::test(flavor = "current_thread")]
async fn unlinking_a_breakout_cannot_shed_a_main_room_mute() {
    const REFUSAL: &str = "A mute or deafen in the voice room above still applies; lift it before unlinking this room, or ask the server owner";
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let admin = staff_account(&state, "muted admin", "Admin", owner).await;
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut admin_c = SocketClient::connect(&app, &jwt(&state, &claims(admin, false))).await;
    let (parent, child, second) = room_with_breakouts(&state, &mut owner_c, owner, &[admin]).await;
    let elsewhere = unique_relay_channel(&state, "elsewhere", owner).await;
    state.wdb.add_channel_member(&elsewhere, admin, MemberRole::Member).await.unwrap();
    let above = |id: &str| { let (state, id) = (state.clone(), id.to_string()); async move { state.wdb.get_channel(&id).await.unwrap().unwrap().parent_id } };

    for deafen in [false, true] {
        if deafen { state.wdb.deafen_user(&parent, owner, admin).await.unwrap(); }
        else { state.wdb.mute_user(&parent, owner, admin, i64::MAX).await.unwrap(); }
        for new_parent in [Value::Null, json!(elsewhere)] {
            admin_c.emit("reorder-channels", json!({"channels": [{"id": child, "position": 0, "parentId": new_parent}]})).await;
            let (name, answer) = reply_of(&mut admin_c, &["reorder-channels-error", "channels-reordered"]).await;
            assert_eq!((name.as_str(), answer["error"].as_str()), ("reorder-channels-error", Some(REFUSAL)), "{answer}");
            admin_c.emit("update-channel-settings", json!({"channelId": child, "settings": {"parentId": new_parent, "name": "renamed"}})).await;
            assert_eq!(admin_c.event("channel-settings-error").await["error"], REFUSAL);
        }
        let stored = state.wdb.get_channel(&child).await.unwrap().unwrap();
        assert_eq!(stored.parent_id.as_deref(), Some(parent.as_str()));
        assert_ne!(stored.name, "renamed", "a refused request changed the room");
        // Only reordering, with the same parent, is not an unlink.
        admin_c.emit("reorder-channels", json!({"channels": [{"id": child, "position": 1, "parentId": parent}]})).await;
        // The sender hears its own reorder once; everybody else hears of their rooms.
        reordered(&mut admin_c, &child, json!(parent)).await;
        if deafen { state.wdb.undeafen_user(&parent, owner, admin).await.unwrap(); }
        else { state.wdb.unmute_user(&parent, owner, admin).await.unwrap(); }
    }

    // A mute that ran out stops nobody.
    state.wdb.mute_user(&parent, owner, admin, 1_000).await.unwrap();
    admin_c.emit("reorder-channels", json!({"channels": [{"id": child, "position": 0, "parentId": null}]})).await;
    reordered(&mut admin_c, &child, Value::Null).await;
    assert_eq!(above(&child).await, None);
    // The owner may always unlink.
    state.wdb.mute_user(&parent, owner, admin, i64::MAX).await.unwrap();
    owner_c.emit("reorder-channels", json!({"channels": [{"id": second, "position": 0, "parentId": null}]})).await;
    reordered(&mut owner_c, &second, Value::Null).await;
    assert_eq!(above(&second).await, None);
}

#[tokio::test(flavor = "current_thread")]
async fn linking_a_room_under_a_muted_one_starts_the_mute_there_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let main = unique_relay_channel(&state, "main", owner).await;
    let side = unique_relay_channel(&state, "side", owner).await;
    for room in [&main, &side] {
        for uid in [member, owner] { state.wdb.add_channel_member(room, uid, MemberRole::Member).await.unwrap(); }
    }
    isolated_livekit_room(&state, &app, &side).await;
    state.wdb.mute_user(&main, owner, member, i64::MAX).await.unwrap();
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    assert_eq!(enter_voice(&mut member_c, &side).await["serverMuted"], false);
    for (parent, muted) in [(json!(main), true), (Value::Null, false)] {
        owner_c.emit("reorder-channels", json!({"channels": [{"id": side, "position": 0, "parentId": parent}]})).await;
        owner_c.event("channels-reordered").await;
        assert_eq!(listed(&mut owner_c, &side, member).await["isMuted"], muted);
        let job = state.job_queue.list_jobs(None).await.into_iter()
            .filter(|job| job.payload["channelId"] == side.as_str()).max_by_key(|job| job.created_at).expect("a permission job");
        assert_eq!(job.payload["grants"]["canPublish"], !muted, "{}", job.payload);
        assert_eq!(member_c.event("voice-self-restrictions").await["serverMuted"], muted);
    }

    // A mute takes a device off the list but not out of the LiveKit room. An
    // altered app that stays there is still found when the room is linked.
    for action in ["voice-mute", "voice-unmute"] {
        owner_c.emit(action, json!({"channelId": side, "targetUserId": member})).await;
        owner_c.event(if action == "voice-mute" { "voice-user-muted" } else { "voice-user-unmuted" }).await;
    }
    owner_c.emit("reorder-channels", json!({"channels": [{"id": side, "position": 0, "parentId": main}]})).await;
    owner_c.barrier().await;
    reordered(&mut owner_c, &side, json!(main)).await;
    let job = state.job_queue.list_jobs(None).await.into_iter()
        .filter(|job| job.payload["channelId"] == side.as_str()).max_by_key(|job| job.created_at).unwrap();
    assert_eq!(job.payload["grants"]["canPublish"], false, "{}", job.payload);
}

#[tokio::test(flavor = "current_thread")]
async fn own_mute_and_deafen_survive_a_self_move_into_a_breakout() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let plain = state.wdb.create_user("plain", None, "registered-test-hash").await.unwrap();
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut plain_c = SocketClient::connect(&app, &jwt(&state, &claims(plain, false))).await;
    let (parent, child, _) = room_with_breakouts(&state, &mut owner_c, owner, &[member, plain]).await;
    enter_voice(&mut owner_c, &child).await;
    enter_relay(&mut owner_c, &child).await;
    for (client, uid) in [(&mut member_c, member), (&mut plain_c, plain)] {
        enter_voice(client, &parent).await;
        if uid == member { client.emit("voice-self-state", json!({"muted": true, "deafened": true})).await; }
        client.barrier().await;
        client.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{uid}"), "toChannelId": child})).await;
        client.event("breakout-user-moved").await;
    }
    let assert_quiet = |entry: Value| { assert_eq!((entry["isMuted"].clone(), entry["isDeafened"].clone()), (json!(true), json!(true)), "{entry}"); };
    assert_quiet(listed(&mut owner_c, &child, member).await);
    for client in [&mut member_c, &mut plain_c] { enter_relay(client, &child).await; }
    speak(&mut member_c, &child, "own mute").await;
    assert!(!heard(&mut owner_c, "own mute").await, "a person's own mute was lost by moving");
    speak(&mut owner_c, &child, "own deafen").await;
    assert!(!heard(&mut member_c, "own deafen").await, "a person's own deafen was lost by moving");
    assert!(heard(&mut plain_c, "own deafen").await);
    speak(&mut plain_c, &child, "never muted").await;
    assert!(heard(&mut owner_c, "never muted").await);

    // The app joins again after a move. An app that does not say what it has
    // keeps what the server has; one that says it is believed.
    enter_voice(&mut member_c, &child).await;
    assert_quiet(listed(&mut owner_c, &child, member).await);
    member_c.emit("voice-channel-join", json!({"channelId": child, "muted": false, "deafened": false})).await;
    member_c.event("voice-channel-admitted").await;
    speak(&mut member_c, &child, "own unmute").await;
    assert!(heard(&mut owner_c, "own unmute").await);

    // Moved by staff, and sent back when the breakout rooms close.
    member_c.emit("voice-self-state", json!({"muted": true, "deafened": true})).await;
    member_c.barrier().await;
    owner_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": parent})).await;
    owner_c.event("breakout-user-moved").await;
    assert_quiet(listed(&mut owner_c, &parent, member).await);
    owner_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": child})).await;
    owner_c.event("breakout-user-moved").await;
    owner_c.emit("close-breakout-rooms", json!({"parentChannelId": parent})).await;
    owner_c.event("breakout-rooms-closed").await;
    assert_quiet(listed(&mut owner_c, &parent, member).await);
}

#[tokio::test(flavor = "current_thread")]
async fn closing_a_breakout_somebody_only_listened_to_keeps_their_place_and_own_mute() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let (parent, child, _) = room_with_breakouts(&state, &mut owner_c, owner, &[member]).await;
    enter_voice(&mut member_c, &parent).await;
    member_c.emit("voice-self-state", json!({"muted": true})).await;
    member_c.barrier().await;
    member_c.emit("voice-channel-subscribe", json!({"channelId": child, "muted": false})).await;
    member_c.event("voice-channel-admitted").await;
    owner_c.emit("close-breakout-rooms", json!({"parentChannelId": parent})).await;
    owner_c.event("breakout-rooms-closed").await;
    let entry = listed(&mut owner_c, &parent, member).await;
    assert_eq!((entry["isMuted"].clone(), entry["isListeningOnly"].clone()), (json!(true), json!(false)), "{entry}");
}

#[tokio::test(flavor = "current_thread")]
async fn a_mute_that_only_the_room_caused_does_not_move_along() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let (parent, child, second) = room_with_breakouts(&state, &mut owner_c, owner, &[member]).await;
    put_voice_policy(&state, &app, owner, &parent, json!({"entryMode": "muted"})).await;
    assert_eq!(enter_voice(&mut member_c, &parent).await["mutedOnEntry"], true);
    member_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": child})).await;
    member_c.event("breakout-user-moved").await;
    assert_eq!(listed(&mut owner_c, &child, member).await["isMuted"], false);
    // Muting oneself in such a room is a choice, and does move along.
    enter_voice(&mut member_c, &parent).await;
    member_c.emit("voice-self-state", json!({"muted": true})).await;
    member_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": second})).await;
    member_c.event("breakout-user-moved").await;
    assert_eq!(listed(&mut owner_c, &second, member).await["isMuted"], true);
}

/// A pin: it passed before the change too, and must keep passing.
#[tokio::test(flavor = "current_thread")]
async fn breakout_rooms_do_not_take_on_the_main_room_entry_mode() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let listener = state.wdb.create_user("listener", None, "registered-test-hash").await.unwrap();
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut listener_c = SocketClient::connect(&app, &jwt(&state, &claims(listener, false))).await;
    for mode in ["listen_only", "muted"] {
        let (parent, child, _) = room_with_breakouts(&state, &mut owner_c, owner, &[member, listener]).await;
        put_voice_policy(&state, &app, owner, &parent, json!({"entryMode": mode})).await;
        for client in [&mut member_c, &mut listener_c] {
            let admitted = enter_voice(client, &child).await;
            assert_eq!((admitted["listeningOnly"].clone(), admitted["mutedOnEntry"].clone()), (json!(false), json!(false)), "{mode}: {admitted}");
            enter_relay(client, &child).await;
        }
        speak(&mut member_c, &child, mode).await;
        assert!(heard(&mut listener_c, mode).await);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn server_mute_tells_viewers_a_running_peer_share_has_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (room, mallory, mut bob, mut carol, mut mallory_c) = voice_trio(&state, &app, owner, "running share", "Member").await;
    let stable = format!("user-{mallory}");
    mallory_c.emit("start-screen-share", json!({"channelId": room, "requestId": "before-mute"})).await;
    assert_eq!(carol.event("screen-share-started").await["senderId"], stable.as_str());
    // Somebody who may not mute stops nothing.
    carol.emit("voice-mute", json!({"channelId": room, "targetUserId": mallory})).await;
    assert_eq!(carol.event("voice-mute-error").await["error"], "Only admins can mute users");
    assert!(!saw(&mut bob, "screen-share-stopped").await);
    // In a breakout room under it the viewers are told as well.
    bob.emit("create-breakout-rooms", json!({"parentChannelId": room, "roomCount": 2})).await;
    let child = bob.event("breakout-rooms-created").await["rooms"][0]["id"].as_str().unwrap().to_string();
    for client in [&mut carol, &mut mallory_c] { enter_voice(client, &child).await; }
    bob.emit("voice-mute", json!({"channelId": room, "targetUserId": mallory})).await;
    bob.event("voice-user-muted").await;
    let mut rooms = Vec::new();
    for _ in 0..2 {
        let stopped = carol.event("screen-share-stopped").await;
        assert_eq!(stopped["senderId"], stable.as_str(), "{stopped}");
        rooms.push(stopped["channelId"].as_str().unwrap().to_string());
    }
    rooms.sort();
    let mut expected = vec![room.clone(), child.clone()];
    expected.sort();
    assert_eq!(rooms, expected);
    assert_eq!(bob.event("screen-share-stopped").await["channelId"], room.as_str());
}

#[tokio::test(flavor = "current_thread")]
async fn a_listener_or_timed_out_person_cannot_start_a_peer_screen_share() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, owner, _) = accounts(&state).await;
    let app = app(&state);
    let (room, mallory, mut bob, mut carol, mut mallory_c) = voice_trio(&state, &app, owner, "stage share", "Member").await;
    put_voice_policy(&state, &app, owner, &room, json!({"entryMode": "listen_only"})).await;
    assert_eq!(enter_voice(&mut mallory_c, &room).await["listeningOnly"], true);
    let offer = |sdp: &str, to: &SocketClient| json!({"channelId": room, "targetId": to.socket_id, "offer": {"type": "offer", "sdp": sdp}});
    mallory_c.emit("start-screen-share", json!({"channelId": room, "requestId": "listener"})).await;
    assert_eq!(mallory_c.event("screen-share-error").await["error"], "You can only listen in this voice room, so you cannot share your screen here");
    mallory_c.emit("webrtc-offer", offer("listener", &carol)).await;
    // The owner still speaks there, and shares.
    enter_voice(&mut bob, &room).await;
    bob.emit("start-screen-share", json!({"channelId": room, "requestId": "owner"})).await;
    bob.event("screen-share-targets").await;

    put_voice_policy(&state, &app, owner, &room, json!({"entryMode": "open"})).await;
    assert_eq!(enter_voice(&mut mallory_c, &room).await["listeningOnly"], false);
    time_out_in_channel(&state, &room, mallory).await;
    mallory_c.emit("start-screen-share", json!({"channelId": room, "requestId": "timeout"})).await;
    assert_eq!(mallory_c.event("screen-share-error").await["error"], "You are timed out in this voice room, so you cannot share your screen here");
    mallory_c.emit("webrtc-offer", offer("timeout", &carol)).await;
    mallory_c.barrier().await;
    assert!(!saw(&mut carol, "webrtc-offer").await, "{:?}", carol.events);

    // Deafened by staff: no share is set up towards that person either.
    let carol_uid = state.wdb.get_user_by_username("stage share carol").await.unwrap().unwrap().user_id;
    enter_voice(&mut bob, &room).await;
    enter_voice(&mut carol, &room).await;
    bob.emit("webrtc-offer", offer("hears it", &carol)).await;
    assert_eq!(carol.event("webrtc-offer").await["offer"]["sdp"], "hears it");
    state.wdb.deafen_user(&room, owner, carol_uid).await.unwrap();
    bob.emit("webrtc-offer", offer("deafened", &carol)).await;
    bob.barrier().await;
    carol.emit("webrtc-answer", json!({"channelId": room, "targetId": bob.socket_id, "answer": {"type": "answer", "sdp": "deafened"}})).await;
    carol.barrier().await;
    assert!(!saw(&mut carol, "webrtc-offer").await, "{:?}", carol.events);
    assert!(!saw(&mut bob, "webrtc-answer").await, "{:?}", bob.events);
}

#[tokio::test(flavor = "current_thread")]
async fn listen_only_room_speakers_follow_the_room_setting() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, guest) = accounts(&state).await;
    let admin = staff_account(&state, "stage admin", "Admin", owner).await;
    let moderator = staff_account(&state, "stage moderator", "Moderator", owner).await;
    let app = app(&state);
    let stage = unique_relay_channel(&state, "stage", owner).await;
    let open = unique_relay_channel(&state, "open", owner).await;
    let legacy = unique_relay_channel(&state, "older stage", owner).await;
    for room in [&stage, &open, &legacy] {
        for uid in [owner, admin, moderator, member, guest] { state.wdb.add_channel_member(room, uid, MemberRole::Member).await.unwrap(); }
    }
    // The file as the version before this setting wrote it.
    std::fs::write(dir.path().join("voice_policies.json"),
        json!({"channels": {legacy.as_str(): {"forceSolo": false, "entryMode": "listen_only"}}}).to_string()).unwrap();
    let everybody = [(owner, false), (admin, false), (moderator, false), (member, false), (guest, true)];
    // Who listens, each on a fresh device: owner, admin, moderator, member, guest.
    let listens = |room: String| { let (state, app) = (state.clone(), app.clone()); async move {
        let mut out = Vec::new();
        for (uid, is_guest) in everybody {
            let mut device = SocketClient::connect(&app, &jwt(&state, &claims(uid, is_guest))).await;
            out.push(enter_voice(&mut device, &room).await["listeningOnly"].as_bool().unwrap());
            device.emit("voice-channel-leave", json!({"channelId": room})).await;
            device.barrier().await;
        }
        out
    }};
    const OWNER_ONLY: [bool; 5] = [false, true, true, true, true];
    const ADMINS: [bool; 5] = [false, false, true, true, true];
    const MODERATORS: [bool; 5] = [false, false, false, true, true];

    // (a) An admin makes the room listen-only: the owner and admins speak.
    let (status, body) = voice_policy_answer(&state, &app, admin, &stage, json!({"entryMode": "listen_only"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(stored_speakers(&state, &app, member, &stage).await, "admins");
    assert_eq!(listens(stage.clone()).await, ADMINS);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut moderator_c = SocketClient::connect(&app, &jwt(&state, &claims(moderator, false))).await;
    for client in [&mut owner_c, &mut member_c, &mut moderator_c] {
        let admitted = enter_voice(client, &stage).await;
        if admitted["listeningOnly"] == true {
            assert_eq!((admitted["listenOnlyReason"].clone(), admitted["listenOnlySpeakers"].clone()), (json!("room"), json!("admins")), "{admitted}");
        }
        enter_relay(client, &stage).await;
    }
    speak(&mut owner_c, &stage, "from the stage").await;
    assert!(heard(&mut member_c, "from the stage").await);
    for client in [&mut member_c, &mut moderator_c] { speak(client, &stage, "from the audience").await; }
    assert!(!heard(&mut owner_c, "from the audience").await);

    // (b) Moderators as well.
    assert_eq!(voice_policy_answer(&state, &app, admin, &stage, json!({"listenOnlySpeakers": "moderators"})).await.0, StatusCode::OK);
    assert_eq!(listens(stage.clone()).await, MODERATORS);

    // (c) Only the owner picks "owner only", and only the owner undoes it.
    let refused = |settings: Value, room: String| { let (state, app) = (state.clone(), app.clone()); async move {
        let before = call(&app, Method::GET, &format!("/voice-policy/{room}"), &jwt(&state, &claims(owner, false)), Value::Null).await;
        let (status, body) = voice_policy_answer(&state, &app, admin, &room, settings).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        let after = call(&app, Method::GET, &format!("/voice-policy/{room}"), &jwt(&state, &claims(owner, false)), Value::Null).await;
        assert_eq!(before, after);
    }};
    refused(json!({"listenOnlySpeakers": "owner"}), stage.clone()).await;
    assert_eq!(voice_policy_answer(&state, &app, owner, &stage, json!({"listenOnlySpeakers": "owner"})).await.0, StatusCode::OK);
    assert_eq!(listens(stage.clone()).await, OWNER_ONLY);
    for settings in [json!({"listenOnlySpeakers": "admins"}), json!({"entryMode": "open"}), json!({"entryMode": "muted"}), json!({"entryMode": "open", "listenOnlySpeakers": "moderators"})] {
        refused(settings, stage.clone()).await;
    }
    // Anything else in the room stays the admin's to change.
    assert_eq!(voice_policy_answer(&state, &app, admin, &stage, json!({"userLimit": 40, "entryMode": "listen_only", "listenOnlySpeakers": "owner"})).await.0, StatusCode::OK);
    assert_eq!(voice_policy_answer(&state, &app, owner, &stage, json!({"entryMode": "open"})).await.0, StatusCode::OK);
    // The owner's choice waits in the open room; an admin cannot switch it on.
    refused(json!({"entryMode": "listen_only"}), stage.clone()).await;
    assert_eq!(voice_policy_answer(&state, &app, owner, &stage, json!({"entryMode": "listen_only"})).await.0, StatusCode::OK);
    assert_eq!(listens(stage.clone()).await, OWNER_ONLY);

    // (d) An unknown word changes nothing.
    let (status, body) = voice_policy_answer(&state, &app, owner, &stage, json!({"listenOnlySpeakers": "everyone"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(stored_speakers(&state, &app, owner, &stage).await, "owner");

    // (e) A room that was listen-only before this setting stays as strict.
    assert_eq!(listens(legacy.clone()).await, OWNER_ONLY);
    assert_eq!(voice_policy_answer(&state, &app, admin, &legacy, json!({"entryMode": "listen_only"})).await.0, StatusCode::OK);
    assert_eq!(listens(legacy.clone()).await, OWNER_ONLY);
    refused(json!({"entryMode": "open"}), legacy.clone()).await;
    refused(json!({"listenOnlySpeakers": "admins"}), legacy.clone()).await;

    // (f) Moving in follows the same rule, and (g) a timeout wins over it.
    assert_eq!(voice_policy_answer(&state, &app, owner, &stage, json!({"listenOnlySpeakers": "admins"})).await.0, StatusCode::OK);
    let mut admin_c = SocketClient::connect(&app, &jwt(&state, &claims(admin, false))).await;
    enter_voice(&mut admin_c, &open).await;
    admin_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{admin}"), "toChannelId": stage})).await;
    admin_c.event("breakout-user-moved").await;
    assert_eq!(listed(&mut admin_c, &stage, admin).await["isListeningOnly"], false);
    admin_c.emit("voice-channel-leave", json!({"channelId": stage})).await;
    time_out_in_channel(&state, &stage, admin).await;
    admin_c.emit("voice-channel-join", json!({"channelId": stage})).await;
    assert_eq!(admin_c.event("voice-channel-error").await["code"], "timed_out");
}

#[tokio::test(flavor = "current_thread")]
async fn a_move_by_staff_or_a_closed_breakout_does_not_open_a_listen_only_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let moderator = staff_account(&state, "helper", "Moderator", owner).await;
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let mut member_c = SocketClient::connect(&app, &jwt(&state, &claims(member, false))).await;
    let mut moderator_c = SocketClient::connect(&app, &jwt(&state, &claims(moderator, false))).await;
    let (stage, child, _) = room_with_breakouts(&state, &mut owner_c, owner, &[member, moderator]).await;
    put_voice_policy(&state, &app, owner, &stage, json!({"entryMode": "listen_only"})).await;
    enter_voice(&mut owner_c, &stage).await;
    enter_relay(&mut owner_c, &stage).await;

    enter_voice(&mut member_c, &child).await;
    moderator_c.emit("move-user-to-voice-channel", json!({"targetUserId": format!("user-{member}"), "toChannelId": stage})).await;
    moderator_c.event("breakout-user-moved").await;
    // An altered app that never joins the room itself.
    enter_relay(&mut member_c, &stage).await;
    speak(&mut member_c, &stage, "moved onto the stage").await;
    assert!(!heard(&mut owner_c, "moved onto the stage").await, "a staff move let a listener speak");
    assert_eq!(listed(&mut owner_c, &stage, member).await["isListeningOnly"], true);

    member_c.emit("voice-channel-leave", json!({"channelId": stage})).await;
    enter_voice(&mut member_c, &child).await;
    owner_c.emit("close-breakout-rooms", json!({"parentChannelId": stage})).await;
    owner_c.event("breakout-rooms-closed").await;
    enter_relay(&mut member_c, &stage).await;
    speak(&mut member_c, &stage, "sent back to the stage").await;
    assert!(!heard(&mut owner_c, "sent back to the stage").await, "closing a breakout let a listener speak");
    assert_eq!(listed(&mut owner_c, &stage, member).await["isListeningOnly"], true);
}

#[tokio::test(flavor = "current_thread")]
async fn an_unreadable_speaker_file_refuses_joins_and_moves() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("voice_listen_only_speakers.json"), r#"{"channels":{"elsewhere":"everyone"}}"#).unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let app = app(&state);
    let room = unique_relay_channel(&state, "room", owner).await;
    for uid in [member, owner] { state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap(); }
    for uid in [member, owner] {
        let mut client = SocketClient::connect(&app, &jwt(&state, &claims(uid, false))).await;
        client.emit("voice-channel-join", json!({"channelId": room})).await;
        assert_eq!(client.event("voice-channel-error").await["error"], "Channel voice policy unavailable");
    }
    let (status, body) = voice_policy_answer(&state, &app, owner, &room, json!({"entryMode": "open"})).await;
    assert!(status.is_client_error() || status.is_server_error(), "{status} {body}");
    assert_eq!(std::fs::read_to_string(dir.path().join("voice_listen_only_speakers.json")).unwrap(), r#"{"channels":{"elsewhere":"everyone"}}"#);
}

#[tokio::test(flavor = "current_thread")]
async fn staff_see_where_a_mute_was_put_and_nobody_learns_of_a_room_they_cannot_open() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, owner, _) = accounts(&state).await;
    let admin = staff_account(&state, "looking admin", "Admin", owner).await;
    let outsider = staff_account(&state, "outside moderator", "Moderator", owner).await;
    let app = app(&state);
    let mut owner_c = SocketClient::connect(&app, &jwt(&state, &claims(owner, false))).await;
    let (parent, child, _) = room_with_breakouts(&state, &mut owner_c, owner, &[member, admin]).await;
    state.wdb.mute_user(&parent, owner, member, i64::MAX).await.unwrap();
    state.wdb.deafen_user(&child, owner, member).await.unwrap();
    let ask = |uid: u64, room: String| { let (state, app) = (state.clone(), app.clone()); async move {
        call(&app, Method::GET, &format!("/voice-policy/{room}/restrictions/{member}"), &jwt(&state, &claims(uid, false)), Value::Null).await
    }};
    let (status, body) = ask(admin, child.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["mutedIn"], json!([{"channelId": parent, "name": "main voice room"}]), "{body}");
    assert_eq!(body["deafenedIn"][0]["channelId"], child.as_str(), "{body}");
    let (_, body) = ask(admin, parent.clone()).await;
    assert_eq!((body["mutedIn"].as_array().unwrap().len(), body["deafenedIn"].as_array().unwrap().len()), (1, 0), "{body}");
    // Not for members, not even about themselves, and not without access to the room.
    assert!(ask(member, child.clone()).await.0.is_client_error());
    let (status, body) = ask(outsider, child.clone()).await;
    assert!(status.is_client_error(), "{status} {body}");
    assert!(!body.to_string().contains("main voice room"), "{body}");
}
