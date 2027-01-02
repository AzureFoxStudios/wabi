//! What the server asks the LiveKit Media Node to do when somebody is signed out,
//! kicked or banned. These tests read the queued jobs; no LiveKit server runs here.
#![allow(dead_code)] // the socket client is only used by some of the features
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};
use tower::ServiceExt;
use wabi_server::{
    api::{
        livekit_removal::remember_device_at,
        media_permissions::{
            livekit_account_prefix, livekit_device_identity, livekit_sign_in_prefix,
            livekit_sign_in_tag,
        },
        routes::create_api_router,
    },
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

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "livekit-removal-contract-secret".into(),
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

/// An access token of one sign-in, as the server mints it: `<sign-in>.<token>`.
fn token(state: &AppState, id: u64, sign_in: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: id.to_string(),
            username: format!("user-{id}"),
            is_guest: false,
            exp: now + 3600,
            iat: now,
            jti: format!("{sign_in}.{}", uuid::Uuid::new_v4()),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn new_sign_in() -> String {
    uuid::Uuid::new_v4().to_string()
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(token) = bearer {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn advertised_livekit_node(state: &AppState, app: &Router) -> String {
    use wabi_server::nodes::{
        JoinNodeRequest, NodeCapability, NodeHeartbeatRequest, NodeReachability,
    };
    let pairing = state
        .node_registry
        .create_pairing_token(
            "test media".into(),
            vec![NodeCapability::MediaRelay],
            std::time::Duration::from_secs(60),
        )
        .await
        .unwrap();
    let node = state
        .node_registry
        .join_with_token(JoinNodeRequest {
            token: pairing.token,
            display_name: "test media".into(),
            public_key: "fixture-key".into(),
            reachability: NodeReachability::OutboundOnly,
            endpoint: Some("https://media.example".into()),
        })
        .await
        .unwrap();
    state
        .node_registry
        .record_heartbeat(
            &node.node.node_id,
            &node.node_secret,
            NodeHeartbeatRequest::default(),
        )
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
    node.node.node_id
}

#[test]
fn livekit_identity_names_account_sign_in_and_device() {
    let sign_in = "0b9d4c1e-6a52-4d0e-9a53-2f1c7c1d8e44";
    let identity = livekit_device_identity(7, Some(sign_in), "a");
    assert!(identity.starts_with(&livekit_sign_in_prefix(7, Some(sign_in))), "{identity}");
    assert!(livekit_sign_in_prefix(7, Some(sign_in)).starts_with("user:7:"));
    assert_ne!(identity, livekit_device_identity(7, Some("another-0"), "a"));
    assert_ne!(identity, livekit_device_identity(7, Some(sign_in), "b"));
    assert_eq!(identity, livekit_device_identity(7, Some(sign_in), "a"));
    assert!(!identity.contains(sign_in), "the sign-in id itself stays private: {identity}");
    // Written out: a changed tag would no longer find people already in a call.
    assert_eq!(livekit_sign_in_tag(Some(sign_in)), "a0d0f7d396ac56fd");
    assert_eq!(livekit_sign_in_tag(None), "none");
    assert!(!livekit_device_identity(42, Some(sign_in), "a").starts_with(&livekit_account_prefix(4)));
}

async fn unique_voice_channel(state: &Arc<AppState>, name: &str, owner: u64) -> String {
    // Who is in a voice room is kept for the whole process, so two servers in one
    // test program must not have the same channel id.
    let channel_id = format!("voice-fixture-{}", uuid::Uuid::new_v4());
    let mut channel = wabidb::domain::Channel::new(&channel_id, name, owner);
    channel.channel_kind = ChannelKind::Voice;
    let engine = state.wdb.engine();
    engine.get_or_create_stream_key(&channel_id).await.unwrap();
    engine
        .run_command(wabidb::sequencer::types::CommandCommit {
            caller_user_id: owner,
            caller_device_id: "fixture".into(),
            command_name: "unique_voice_channel_fixture".into(),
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

struct Fixture {
    _dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: u64,
    member: u64,
    node_id: String,
    /// Three voice channels with an open room on the LiveKit node.
    channels: Vec<String>,
}

impl Fixture {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        let owner = account(&state, "owner").await;
        state.wdb.claim_owner(owner).await.unwrap();
        *state.owner_user_id.write().await = Some(owner as i64);
        let member = account(&state, "member").await;
        let app = create_api_router(state.clone())
            .with_state(state.clone())
            .layer(wabi_server::socketio::create_socket_layer(state.clone()));
        let node_id = advertised_livekit_node(&state, &app).await;
        let mut this =
            Self { _dir: dir, state, app, owner, member, node_id, channels: vec![] };
        for name in ["first", "second", "third"] {
            let channel = this.voice_channel(name, None).await;
            this.channels.push(channel);
        }
        for channel in this.channels.clone() {
            this.open_room(&channel).await;
        }
        this
    }

    async fn voice_channel(&self, name: &str, parent: Option<&str>) -> String {
        let wdb = &self.state.wdb;
        let channel = unique_voice_channel(&self.state, name, self.owner).await;
        for user in [self.owner, self.member] {
            wdb.add_channel_member(&channel, user, MemberRole::Member).await.unwrap();
        }
        if let Some(parent) = parent {
            wdb.update_channel(&channel, &json!({"parent_id": parent}), self.owner).await.unwrap();
        }
        channel
    }

    async fn open_room(&self, channel: &str) -> wabi_server::media::MediaRoom {
        let rooms = &self.state.media_registry;
        let room = rooms.create_room(channel.into(), 10).await.unwrap();
        rooms.assign_room(&room.room_id, &self.node_id, None).await.unwrap();
        rooms.mark_active(&room.room_id, &self.node_id, "wss://media.example".into()).await.unwrap()
    }

    /// As if this server had handed the device a join token `seconds_ago`.
    async fn joined(&self, user: u64, sign_in: &str, channel: &str, seconds_ago: i64) -> String {
        let room = self.state.media_registry.find_by_channel(channel).await.unwrap();
        let identity = livekit_device_identity(user as i64, Some(sign_in), &format!("{channel}-{seconds_ago}"));
        let at = chrono::Utc::now().timestamp() - seconds_ago;
        remember_device_at(&self.state.config.data_dir, &identity, &room, at);
        identity
    }

    async fn room_ids(&self) -> std::collections::BTreeSet<String> {
        self.state.media_registry.list_rooms().await.into_iter().map(|room| room.room_id).collect()
    }

    /// The payloads of every removal queued so far, once no more are coming.
    async fn removals(&self) -> Vec<Value> {
        let mut seen = 0;
        let mut quiet = 0;
        // Sign-outs are collected for 0.2 seconds; half a second of silence is the end.
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let now = self.queued().await.len();
            quiet = if now == seen { quiet + 1 } else { 0 };
            seen = now;
            if quiet >= 10 {
                break;
            }
        }
        self.queued().await
    }

    async fn queued(&self) -> Vec<Value> {
        let jobs = self.state.job_queue.list_jobs(None).await;
        jobs.into_iter()
            .filter(|job| job.payload["operation"].as_str().is_some_and(|name| name.starts_with("remove_")))
            .map(|job| {
                assert_eq!(job.kind, wabi_server::jobs::JobKind::MediaRelay);
                assert_eq!(job.max_retries, 2);
                job.payload
            })
            .collect()
    }

    /// The one job that was queued.
    async fn only_removal(&self) -> Value {
        let mut jobs = self.removals().await;
        assert_eq!(jobs.len(), 1, "{jobs:#?}");
        jobs.remove(0)
    }
}

async fn account(state: &AppState, name: &str) -> u64 {
    let hash = bcrypt::hash("old-password", 4).unwrap();
    state.wdb.create_user(name, None, &hash).await.unwrap()
}

fn named_rooms(job: &Value) -> std::collections::BTreeSet<String> {
    job["rooms"].as_array().unwrap().iter().map(|room| room["roomId"].as_str().unwrap().into()).collect()
}

#[tokio::test]
async fn signing_an_account_out_asks_the_node_to_remove_it_from_every_room() {
    let f = Fixture::new().await;
    let started = std::time::Instant::now();
    let before = chrono::Utc::now().timestamp();
    f.state.revoke_user(f.member as i64).await.unwrap();
    assert!(started.elapsed() < Duration::from_secs(1), "a sign-out waited for the Media Node");
    let job = f.only_removal().await;
    assert_eq!(named_rooms(&job), f.room_ids().await);
    for room in job["rooms"].as_array().unwrap() {
        let stored = f.state.media_registry.get_room(room["roomId"].as_str().unwrap()).await.unwrap();
        assert_eq!(
            *room,
            json!({"roomId": stored.room_id, "tenantNamespace": stored.tenant_namespace,
                "externalRoomName": stored.external_room_name})
        );
    }
    let cutoff = job["cutoffAt"].as_i64().unwrap();
    assert!((before..=before + 2).contains(&cutoff), "{cutoff} against {before}");
    // Exactly these fields: the node refuses a job with one it does not know.
    let mut rest = job.clone();
    for checked in ["rooms", "cutoffAt"] {
        rest.as_object_mut().unwrap().remove(checked);
    }
    assert_eq!(
        rest,
        json!({
            "operation": "remove_participants", "assignedNodeId": f.node_id, "signInTags": [],
            "accountPrefixes": [format!("user:{}:", f.member)], "everyone": false,
            "identities": [format!("user:{}", f.member)], "keepSignInTags": [],
        })
    );
}

#[tokio::test]
async fn ending_one_sign_in_names_that_sign_in_only() {
    let f = Fixture::new().await;
    let sign_in = new_sign_in();
    let (status, body) = request(
        &f.app, "POST", "/auth/logout", Some(&token(&f.state, f.member, &sign_in)), json!({}),
    ).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let job = f.only_removal().await;
    assert_eq!(job["signInTags"], json!([livekit_sign_in_tag(Some(&sign_in))]));
    assert_eq!(job["accountPrefixes"], json!([]));
    assert_eq!(job["identities"], json!([]));
    assert_eq!(job["everyone"], false);
}

#[tokio::test]
async fn the_owner_ending_a_session_by_its_id_names_that_sign_in() {
    let f = Fixture::new().await;
    let sign_in = new_sign_in();
    let member: JwtClaims = claims(&f.state, &token(&f.state, f.member, &sign_in));
    let bearer = token(&f.state, f.owner, &new_sign_in());
    let mut proof: JwtClaims = claims(&f.state, &bearer);
    proof.stepup = true;
    let key = jsonwebtoken::EncodingKey::from_secret(f.state.config.jwt_secret.as_bytes());
    let proof = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &proof, &key).unwrap();
    let sent = Request::builder()
        .method(Method::POST)
        .uri("/admin/revoke/token")
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {bearer}"))
        .header("x-stepup-token", proof)
        .body(Body::from(json!({"jti": member.jti}).to_string()))
        .unwrap();
    assert_eq!(f.app.clone().oneshot(sent).await.unwrap().status(), StatusCode::OK);
    let job = f.only_removal().await;
    assert_eq!(job["signInTags"], json!([livekit_sign_in_tag(Some(&sign_in))]));
    assert_eq!(job["accountPrefixes"], json!([]));
    assert_eq!(job["everyone"], false);
}

fn claims(state: &AppState, token: &str) -> JwtClaims {
    let key = jsonwebtoken::DecodingKey::from_secret(state.config.jwt_secret.as_bytes());
    jsonwebtoken::decode::<JwtClaims>(token, &key, &jsonwebtoken::Validation::default()).unwrap().claims
}

#[tokio::test]
async fn trading_a_refresh_token_removes_nobody_and_using_it_twice_ends_its_sign_in() {
    let f = Fixture::new().await;
    f.state.revoke_token_with_exp(uuid::Uuid::new_v4().to_string(), i64::MAX / 2).await.unwrap();
    let (status, login) = request(
        &f.app, "POST", "/auth/login", None, json!({"username": "member", "password": "old-password"}),
    ).await;
    assert_eq!(status, StatusCode::OK, "{login}");
    let refresh = json!({"refreshToken": login["refreshToken"]});
    let (status, body) = request(&f.app, "POST", "/auth/refresh", None, refresh.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(f.removals().await.is_empty(), "an ordinary refresh took somebody out of a call");
    // The new pair is in use. Until then the answer may have got lost, and asking again is no theft.
    let access = body["accessToken"].as_str().unwrap();
    wabi_server::auth_extractor::authenticate_access_token(&f.state, access).await.unwrap();
    let (status, _) = request(&f.app, "POST", "/auth/refresh", None, refresh).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let job = f.only_removal().await;
    assert_eq!(job["signInTags"].as_array().unwrap().len(), 1, "{job}");
    assert_eq!(job["accountPrefixes"], json!([]));
}

#[tokio::test]
async fn signing_everybody_out_names_everybody() {
    let f = Fixture::new().await;
    f.state.revoke_all_tokens().await.unwrap();
    let job = f.only_removal().await;
    assert_eq!(job["everyone"], true);
    assert_eq!(job["accountPrefixes"], json!([]));
}

/// Only what was signed in before a time ends, so whoever came into a call after it stays there.
#[tokio::test]
async fn a_sign_out_up_to_a_time_leaves_who_came_into_a_call_later() {
    let f = Fixture::new().await;
    let old = f.joined(f.member, &new_sign_in(), &f.channels[0], 1200).await;
    f.joined(f.owner, &new_sign_in(), &f.channels[0], 60).await;
    let before = chrono::Utc::now().timestamp() - 600;
    f.state.revoke_tokens_before(before as u64).await.unwrap();
    let job = f.only_removal().await;
    assert_eq!((&job["everyone"], &job["cutoffAt"], &job["identities"]), (&json!(true), &json!(before), &json!([old])), "{job}");
}

#[tokio::test]
async fn an_owner_who_recovers_the_server_names_everybody() {
    let f = Fixture::new().await;
    let codes = f.state.generate_recovery_codes(f.owner as i64, 1).await.unwrap();
    assert!(f.state.recover_owner_with_code(&codes[0], f.owner as i64).await.unwrap());
    assert_eq!(f.only_removal().await["everyone"], true);
}

#[tokio::test]
async fn a_changed_password_keeps_the_sign_in_that_changed_it() {
    let f = Fixture::new().await;
    let (status, login) = request(
        &f.app, "POST", "/auth/login", None, json!({"username": "member", "password": "old-password"}),
    ).await;
    assert_eq!(status, StatusCode::OK, "{login}");
    let access = login["accessToken"].as_str().unwrap();
    let (status, body) = request(
        &f.app, "POST", "/auth/change-password", Some(access),
        json!({"currentPassword": "old-password", "newPassword": "new-password"}),
    ).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let job = f.only_removal().await;
    let key = jsonwebtoken::DecodingKey::from_secret(f.state.config.jwt_secret.as_bytes());
    let claims = jsonwebtoken::decode::<JwtClaims>(access, &key, &Default::default()).unwrap().claims;
    let own = claims.jti.split_once('.').unwrap().0;
    assert_eq!(job["keepSignInTags"], json!([livekit_sign_in_tag(Some(own))]));
    assert_eq!(job["accountPrefixes"], json!([format!("user:{}:", f.member)]));
    // The bare name may be the kept device's own, from before the update.
    assert_eq!(job["identities"], json!([]));
}

#[tokio::test]
async fn a_server_ban_queues_one_job_from_the_member_list_and_from_a_report() {
    let f = Fixture::new().await;
    let staff = token(&f.state, f.owner, &new_sign_in());
    let mut client = SocketClient::connect(&f.app, &staff).await;
    client.emit("admin-ban-user", json!({"targetUserId": f.member})).await;
    client.event("admin-ban-success").await;
    assert_eq!(f.only_removal().await["accountPrefixes"], json!([format!("user:{}:", f.member)]));

    let other = account(&f.state, "other").await;
    f.state.wdb.add_channel_member(&f.channels[0], other, MemberRole::Member).await.unwrap();
    let action = report_action(&f, &f.channels[0], other).await;
    let (status, body) =
        request(&f.app, "POST", &action, Some(&staff), json!({"kind": "server_ban", "reason": "spam"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let jobs = f.removals().await;
    assert_eq!(jobs.len(), 2, "{jobs:#?}");
    assert_eq!(jobs[1]["accountPrefixes"], json!([format!("user:{other}:")]));
}

/// The ban is saved, but ending the sign-ins is not. The person is cut off all
/// the same, so they have to leave the call too.
#[tokio::test]
async fn a_ban_whose_sign_out_could_not_be_saved_still_queues_the_removal() {
    let f = Fixture::new().await;
    let staff = token(&f.state, f.owner, &new_sign_in());
    let mut client = SocketClient::connect(&f.app, &staff).await;
    let other = account(&f.state, "other").await;
    f.state.wdb.add_channel_member(&f.channels[0], other, MemberRole::Member).await.unwrap();
    let action = report_action(&f, &f.channels[0], other).await;
    for user in [f.member, other] {
        // Store the last cut-off there is, so that storing the next one is refused.
        f.state.revocations.write().await.user_iat_revoked.insert(user as i64, u64::MAX);
        f.state.revoke_user(user as i64).await.unwrap();
        assert!(f.state.revoke_user(user as i64).await.is_err());
    }
    let before = f.removals().await.len();
    client.emit("admin-ban-user", json!({"targetUserId": f.member})).await;
    client.event("admin-ban-error").await;
    let jobs = f.removals().await;
    assert_eq!(jobs.len(), before + 1, "{jobs:#?}");
    assert_eq!(jobs[before]["accountPrefixes"], json!([format!("user:{}:", f.member)]));
    let (status, _) =
        request(&f.app, "POST", &action, Some(&staff), json!({"kind": "server_ban", "reason": "spam"})).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let jobs = f.removals().await;
    assert_eq!(jobs.len(), before + 2, "{jobs:#?}");
    assert_eq!(jobs[before + 1]["accountPrefixes"], json!([format!("user:{other}:")]));
}

/// The action address of a report about a message `user` wrote in `channel`.
async fn report_action(f: &Fixture, channel: &str, user: u64) -> String {
    let message = f.state.wdb.send_message(channel, user, "reported", false, &[]).await.unwrap();
    let (status, report) = request(
        &f.app, "POST", "/server-center/reports", Some(&token(&f.state, f.owner, &new_sign_in())),
        json!({"channelId": channel, "messageId": message, "reason": "spam"}),
    ).await;
    assert_eq!(status, StatusCode::OK, "{report}");
    format!("/server-center/reports/{}/action", report["report"]["id"].as_str().unwrap())
}

#[tokio::test]
async fn closing_guest_access_puts_many_guests_in_few_jobs() {
    let f = Fixture::new().await;
    let guest_access = |mode: &str| {
        let policy = json!({"auth_policy": {"mode": mode, "allowGuest": true, "allowRegister": true}});
        std::fs::write(Path::new(&f.state.config.data_dir).join("admin_policies.json"), policy.to_string()).unwrap();
        wabi_server::guest_departure::enforce_guest_admission(&f.state)
    };
    guest_access("open").await;
    let mut guests = std::collections::BTreeSet::new();
    for number in 0..20 {
        let id = f.state.wdb.create_user(&format!("guest-{number}"), None, "").await.unwrap();
        guests.insert(format!("user:{id}:"));
    }
    guest_access("closed").await;
    let jobs = f.removals().await;
    let named: Vec<String> = jobs
        .iter()
        .flat_map(|job| job["accountPrefixes"].as_array().unwrap())
        .map(|prefix| prefix.as_str().unwrap().to_owned())
        .collect();
    assert_eq!(named.len(), 20, "each guest once");
    assert_eq!(named.into_iter().collect::<std::collections::BTreeSet<_>>(), guests);
    // Usually far fewer. How many guests fit in one job depends on how fast the machine is.
    assert!(jobs.len() < 20, "a job for every guest");
}

#[tokio::test]
async fn rooms_no_livekit_node_serves_are_left_out() {
    let f = Fixture::new().await;
    let kept = f.state.media_registry.find_by_channel(&f.channels[0]).await.unwrap();
    let closed = f.state.media_registry.find_by_channel(&f.channels[1]).await.unwrap();
    f.state.media_registry.close_room(&closed.room_id).await.unwrap();
    let elsewhere = f.state.media_registry.find_by_channel(&f.channels[2]).await.unwrap();
    f.state.media_registry.assign_room(&elsewhere.room_id, "not-a-livekit-node", None).await.unwrap();
    let waiting = f.voice_channel("waiting", None).await;
    f.state.media_registry.create_room(waiting, 10).await.unwrap();
    f.state.revoke_user(f.member as i64).await.unwrap();
    assert_eq!(named_rooms(&f.only_removal().await), [kept.room_id].into());
}

#[tokio::test]
async fn without_a_livekit_room_nothing_is_queued() {
    let f = Fixture::new().await;
    for room in f.state.media_registry.list_rooms().await {
        f.state.media_registry.close_room(&room.room_id).await.unwrap();
    }
    f.state.revoke_user(f.member as i64).await.unwrap();
    assert!(f.removals().await.is_empty());
}

#[tokio::test]
async fn more_rooms_than_one_job_may_name_are_spread_over_jobs() {
    let f = Fixture::new().await;
    for number in 0..62 {
        f.open_room(&format!("ch_extra_{number}")).await;
    }
    f.state.revoke_user(f.member as i64).await.unwrap();
    let jobs = f.removals().await;
    let sizes: Vec<_> = jobs.iter().map(|job| job["rooms"].as_array().unwrap().len()).collect();
    assert_eq!(sizes, [64, 1]);
    let named: std::collections::BTreeSet<_> = jobs.iter().flat_map(named_rooms).collect();
    assert_eq!(named, f.room_ids().await);
}

fn names(job: &Value) -> std::collections::BTreeSet<String> {
    job["identities"].as_array().unwrap().iter().map(|one| one.as_str().unwrap().into()).collect()
}

/// The node cannot see a device whose connection just dropped, so the job names it.
#[tokio::test]
async fn a_removal_names_the_devices_that_were_handed_a_join_token() {
    let f = Fixture::new().await;
    let (phone, laptop) = (new_sign_in(), new_sign_in());
    let on_phone = f.joined(f.member, &phone, &f.channels[0], 1).await;
    let hours_ago = f.joined(f.member, &phone, &f.channels[1], 5 * 3600).await;
    let on_laptop = f.joined(f.member, &laptop, &f.channels[0], 1).await;
    f.joined(f.member, &phone, &f.channels[2], 25 * 3600).await; // too long ago
    f.joined(f.owner, &new_sign_in(), &f.channels[0], 1).await; // somebody else
    f.state.end_sign_in(phone).await.unwrap();
    assert_eq!(names(&f.only_removal().await), [on_phone.clone(), hours_ago.clone()].into());

    f.state.revoke_user(f.member as i64).await.unwrap();
    let jobs = f.removals().await;
    assert_eq!(jobs.len(), 2, "{jobs:#?}");
    let account = format!("user:{}", f.member);
    assert_eq!(names(&jobs[1]), [account, on_phone, hours_ago, on_laptop].into());
}

#[tokio::test]
async fn signing_other_devices_out_never_names_the_kept_one() {
    let f = Fixture::new().await;
    let (kept, other) = (new_sign_in(), new_sign_in());
    f.joined(f.member, &kept, &f.channels[0], 1).await;
    let gone = f.joined(f.member, &other, &f.channels[0], 1).await;
    // A socket from before sign-in ids may belong to the kept sign-in.
    let room = f.state.media_registry.find_by_channel(&f.channels[0]).await.unwrap();
    let unknown = livekit_device_identity(f.member as i64, None, "old");
    remember_device_at(&f.state.config.data_dir, &unknown, &room, chrono::Utc::now().timestamp());
    f.state.revoke_user_other_sessions(f.member as i64, &format!("{kept}.token")).await.unwrap();
    let job = f.only_removal().await;
    assert_eq!(job["keepSignInTags"], json!([livekit_sign_in_tag(Some(&kept))]));
    assert_eq!(names(&job), [gone].into());
}

/// Closing a room in Wabi does not end the call that runs in LiveKit.
#[tokio::test]
async fn somebody_still_in_a_closed_rooms_call_is_removed_too() {
    let f = Fixture::new().await;
    let device = f.joined(f.member, &new_sign_in(), &f.channels[0], 60).await;
    let closed = f.state.media_registry.find_by_channel(&f.channels[0]).await.unwrap();
    f.state.media_registry.close_room(&closed.room_id).await.unwrap();
    f.state.revoke_user(f.member as i64).await.unwrap();
    let job = f.only_removal().await;
    assert!(named_rooms(&job).contains(&closed.room_id));
    assert!(names(&job).contains(&device));
    // Nobody else is known to be there, so nobody else's job names it.
    f.state.revoke_user(f.owner as i64).await.unwrap();
    assert!(!named_rooms(&f.removals().await[1]).contains(&closed.room_id));
}

#[tokio::test]
async fn a_job_never_names_more_devices_than_the_node_accepts() {
    let f = Fixture::new().await;
    for user in 1000..1300 {
        f.joined(user, &new_sign_in(), &f.channels[0], 1).await;
    }
    f.state.revoke_all_tokens().await.unwrap();
    assert_eq!(f.only_removal().await["identities"].as_array().unwrap().len(), 256);
}

/// A signed-in socket that `run` drives, and its account's rank.
async fn staff(f: &Fixture, name: &str, role: &str) -> (u64, SocketClient) {
    let user = account(&f.state, name).await;
    f.state.wdb.add_channel_member(&f.channels[0], user, MemberRole::Member).await.unwrap();
    let role = json!({"userId": user, "workspaceId": "default-workspace", "role": role, "assignedBy": f.owner});
    f.state.wdb.ingest_event("rbac", "assign_role", &role).await.unwrap();
    let client = SocketClient::connect(&f.app, &token(&f.state, user, &new_sign_in())).await;
    (user, client)
}

async fn kick(client: &SocketClient, channel: &str, user: u64) {
    client
        .emit("voice-channel-kick", json!({"channelId": channel, "targetUserId": format!("user-{user}")}))
        .await;
}

#[tokio::test]
async fn a_voice_kick_asks_for_that_one_room_only() {
    let f = Fixture::new().await;
    let (_, mut moderator) = staff(&f, "moderator", "Moderator").await;
    let sign_in = new_sign_in();
    let mut member = SocketClient::connect(&f.app, &token(&f.state, f.member, &sign_in)).await;
    member.emit("voice-channel-join", json!({"channelId": f.channels[0]})).await;
    member.event("voice-channel-admitted").await;
    let device = f.joined(f.member, &sign_in, &f.channels[0], 60).await;
    f.joined(f.member, &sign_in, &f.channels[1], 60).await;
    f.joined(f.owner, &new_sign_in(), &f.channels[0], 60).await;
    let before = chrono::Utc::now().timestamp_millis();
    kick(&moderator, &f.channels[0], f.member).await;
    let kicked = tokio::time::timeout(Duration::from_secs(1), member.event("voice-self-kicked"));
    kicked.await.expect("a kick waited for the Media Node");
    let job = f.only_removal().await;
    let room = f.state.media_registry.find_by_channel(&f.channels[0]).await.unwrap();
    let cutoff = job["cutoffAtMs"].as_i64().unwrap();
    assert!((before..before + 2000).contains(&cutoff), "{cutoff} against {before}");
    // Exactly these fields: the node refuses a job with one it does not know.
    assert_eq!(
        job,
        json!({
            "operation": "remove_room_participants", "assignedNodeId": f.node_id, "mode": "kick",
            "cutoffAtMs": cutoff, "accountPrefix": format!("user:{}:", f.member), "identities": [device],
            "rooms": [{"roomId": room.room_id, "tenantNamespace": room.tenant_namespace,
                "externalRoomName": room.external_room_name}],
        })
    );

    // They are no longer on Wabi's list, but may still be in LiveKit's.
    kick(&moderator, &f.channels[0], f.member).await;
    moderator.barrier().await;
    assert_eq!(f.removals().await.len(), 2);
}

#[tokio::test]
async fn a_refused_kick_and_a_room_without_livekit_queue_nothing() {
    let f = Fixture::new().await;
    let (_, mut moderator) = staff(&f, "moderator", "Moderator").await;
    let (first_admin, mut admin) = staff(&f, "admin", "Admin").await;
    let (second_admin, _) = staff(&f, "admin-2", "Admin").await;
    let mut member = SocketClient::connect(&f.app, &token(&f.state, f.member, &new_sign_in())).await;
    kick(&moderator, &f.channels[0], first_admin).await;
    kick(&admin, &f.channels[0], second_admin).await;
    kick(&member, &f.channels[0], first_admin).await;
    for client in [&mut moderator, &mut admin, &mut member] {
        client.event("voice-channel-kick-error").await;
    }
    assert!(f.removals().await.is_empty(), "a refused kick took somebody out of a call");

    // The owner lets admins act on admins.
    std::fs::write(
        Path::new(&f.state.config.data_dir).join("admin_policies.json"),
        json!({"staff_peer_actions": {"adminsOnAdmins": true}}).to_string(),
    )
    .unwrap();
    kick(&admin, &f.channels[0], second_admin).await;
    assert_eq!(f.only_removal().await["accountPrefix"], format!("user:{second_admin}:"));

    let room = f.state.media_registry.find_by_channel(&f.channels[0]).await.unwrap();
    f.state.media_registry.close_room(&room.room_id).await.unwrap();
    kick(&moderator, &f.channels[0], f.member).await;
    moderator.barrier().await;
    f.state.media_registry.create_room(f.channels[0].clone(), 10).await.unwrap();
    kick(&moderator, &f.channels[0], f.member).await;
    moderator.barrier().await;
    assert_eq!(f.removals().await.len(), 1);
}

/// The Media Node leaves a device alone that Wabi admitted after the kick.
#[tokio::test]
#[cfg(feature = "experimental-livekit-broker")]
async fn joining_again_after_a_kick_gives_a_later_admission_time() {
    let f = Fixture::new().await;
    let (_, moderator) = staff(&f, "moderator", "Moderator").await;
    let access = token(&f.state, f.member, &new_sign_in());
    let mut member = SocketClient::connect(&f.app, &access).await;
    let join = json!({"channelId": f.channels[0]});
    member.emit("voice-channel-join", join.clone()).await;
    member.event("voice-channel-admitted").await;
    kick(&moderator, &f.channels[0], f.member).await;
    member.event("voice-self-kicked").await;
    let kicked_at = f.only_removal().await["cutoffAtMs"].as_i64().unwrap();
    let body = json!({"channelId": f.channels[0], "socketId": member.socket_id});
    // Not without joining again.
    let (status, _) = request(&f.app, "POST", "/media/livekit/token", Some(&access), body.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    member.emit("voice-channel-join", join).await;
    member.event("voice-channel-admitted").await;
    let app = f.app.clone();
    let pending =
        tokio::spawn(async move { request(&app, "POST", "/media/livekit/token", Some(&access), body).await });
    let admitted_at = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let jobs = f.state.job_queue.list_jobs(None).await;
            if let Some(job) = jobs.iter().find(|job| job.payload["operation"] == "mint_token") {
                break job.payload["admittedAtMs"].as_i64().unwrap();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    });
    assert!(admitted_at.await.unwrap() > kicked_at);
    pending.abort();
}

/// Act on a report about `user` in `channel`, as `f.owner`.
async fn act(f: &Fixture, action: &str, kind: &str) {
    let staff = token(&f.state, f.owner, &new_sign_in());
    let started = std::time::Instant::now();
    let (status, body) =
        request(&f.app, "POST", action, Some(&staff), json!({"kind": kind, "reason": "spam"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(started.elapsed() < Duration::from_secs(1), "{kind} waited for the Media Node");
}

/// Two breakouts under the first voice room, one inside the other, with open rooms.
async fn breakouts(f: &Fixture) -> [String; 2] {
    let child = f.voice_channel("breakout", Some(&f.channels[0])).await;
    let grandchild = f.voice_channel("inner breakout", Some(&child)).await;
    for channel in [&child, &grandchild] {
        f.open_room(channel).await;
    }
    [child, grandchild]
}

async fn rooms_of(f: &Fixture, channels: &[&String]) -> std::collections::BTreeSet<String> {
    let mut ids = std::collections::BTreeSet::new();
    for channel in channels {
        ids.insert(f.state.media_registry.find_by_channel(channel).await.unwrap().room_id);
    }
    ids
}

async fn statuses(f: &Fixture) -> Vec<(String, wabi_server::jobs::JobStatus)> {
    f.removals().await;
    let jobs = f.state.job_queue.list_jobs(None).await;
    jobs.into_iter()
        .filter(|job| job.payload["operation"] == "remove_room_participants")
        .map(|job| (job.payload["mode"].as_str().unwrap().to_owned(), job.status))
        .collect()
}

#[tokio::test]
async fn a_channel_ban_covers_the_room_and_its_breakouts() {
    let f = Fixture::new().await;
    let [child, grandchild] = breakouts(&f).await;
    let sign_in = new_sign_in();
    let device = f.joined(f.member, &sign_in, &child, 5).await;
    f.joined(f.member, &sign_in, &f.channels[1], 5).await; // another room
    f.joined(f.owner, &new_sign_in(), &f.channels[0], 5).await; // somebody else
    let action = report_action(&f, &f.channels[0], f.member).await;
    let before = chrono::Utc::now().timestamp_millis();
    act(&f, &action, "channel_ban").await;
    let mut job = f.only_removal().await;
    assert_eq!(named_rooms(&job), rooms_of(&f, &[&f.channels[0], &child, &grandchild]).await);
    let cutoff = job["cutoffAtMs"].as_i64().unwrap();
    assert!((before..before + 2000).contains(&cutoff), "{cutoff} against {before}");
    for checked in ["rooms", "cutoffAtMs"] {
        job.as_object_mut().unwrap().remove(checked);
    }
    assert_eq!(
        job,
        json!({"operation": "remove_room_participants", "assignedNodeId": f.node_id, "mode": "ban",
            "accountPrefix": format!("user:{}:", f.member), "identities": [device]})
    );
}

#[tokio::test]
async fn a_refused_ban_and_a_ban_outside_voice_queue_nothing() {
    let f = Fixture::new().await;
    let (moderator, _) = staff(&f, "moderator", "Moderator").await;
    let (admin, _) = staff(&f, "admin", "Admin").await;
    let moderator = token(&f.state, moderator, &new_sign_in());
    let action = report_action(&f, &f.channels[0], admin).await;
    for kind in ["channel_ban", "lift_channel_ban"] {
        let (status, _) =
            request(&f.app, "POST", &action, Some(&moderator), json!({"kind": kind, "reason": "x"})).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    let text = f.state.wdb.create_channel("text", ChannelKind::Text, f.owner, false).await.unwrap();
    f.state.wdb.add_channel_member(&text, f.member, MemberRole::Member).await.unwrap();
    f.state.wdb.add_channel_member(&text, f.owner, MemberRole::Member).await.unwrap();
    let action = report_action(&f, &text, f.member).await;
    act(&f, &action, "channel_ban").await;
    act(&f, &action, "lift_channel_ban").await;
    assert!(f.removals().await.is_empty());
}

/// Without it the room stayed missing from the list of the person it was given back to until a reload.
#[tokio::test]
async fn a_lifted_room_ban_is_heard_by_the_person() {
    let f = Fixture::new().await;
    let mut member = SocketClient::connect(&f.app, &token(&f.state, f.member, &new_sign_in())).await;
    let mut other = SocketClient::connect(&f.app, &token(&f.state, f.owner, &new_sign_in())).await;
    let action = report_action(&f, &f.channels[0], f.member).await;
    act(&f, &action, "channel_ban").await;
    member.barrier().await;
    other.barrier().await;
    member.events.clear();
    other.events.clear();
    act(&f, &action, "lift_channel_ban").await;
    member.event("channel-access-policy-updated").await;
    other.barrier().await;
    assert!(!other.events.iter().any(|event| event[0] == "channel-access-policy-updated"), "{:?}", other.events);
}

#[tokio::test]
async fn a_word_filter_ban_in_a_voice_room_queues_the_removal_too() {
    let f = Fixture::new().await;
    let staff = token(&f.state, f.owner, &new_sign_in());
    let (status, body) = request(
        &f.app, "PUT", "/server-center/safety", Some(&staff),
        json!({"enabled": true, "rules": [{"id": "x", "enabled": true, "name": "ban", "pattern": "canary",
            "match": "contains", "caseSensitive": false, "action": "ban"}]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // Through the web address, then through the live connection in another room.
    let member = token(&f.state, f.member, &new_sign_in());
    let message = |channel: &str| json!({"channel_id": channel, "content": "canary", "text": "canary", "channelId": channel});
    let (status, body) =
        request(&f.app, "POST", "/messages", Some(&member), message(&f.channels[0])).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let first = f.only_removal().await;
    assert_eq!(first["mode"], "ban");
    assert_eq!(named_rooms(&first), rooms_of(&f, &[&f.channels[0]]).await);

    let mut client = SocketClient::connect(&f.app, &member).await;
    client.emit("message", message(&f.channels[1])).await;
    client.barrier().await;
    let jobs = f.removals().await;
    assert_eq!(jobs.len(), 2, "{jobs:#?} {:?}", client.events);
    assert_eq!(named_rooms(&jobs[1]), rooms_of(&f, &[&f.channels[1]]).await);
}

/// A timeout given anywhere in the community empties every voice room.
#[tokio::test]
async fn a_timeout_from_a_text_channel_asks_for_every_voice_room() {
    let f = Fixture::new().await;
    let text = f.state.wdb.create_channel("text", ChannelKind::Text, f.owner, false).await.unwrap();
    for user in [f.member, f.owner] {
        f.state.wdb.add_channel_member(&text, user, MemberRole::Member).await.unwrap();
    }
    let device = f.joined(f.member, &new_sign_in(), &f.channels[1], 5).await;
    f.joined(f.owner, &new_sign_in(), &f.channels[1], 5).await; // somebody else
    let action = report_action(&f, &text, f.member).await;
    act(&f, &action, "channel_timeout").await;
    let job = f.only_removal().await;
    assert_eq!(job["mode"], "kick", "a ban would need somebody to release it");
    assert_eq!(named_rooms(&job), f.room_ids().await);
    assert_eq!(job["accountPrefix"], format!("user:{}:", f.member));
    assert_eq!(job["identities"], json!([device]));

    // The node forgets a kick after an hour, so it is asked again while it lasts.
    let before = chrono::Utc::now().timestamp_millis();
    wabi_server::api::livekit_removal::repeat_for_timed_out(&f.state).await;
    let jobs = f.removals().await;
    assert_eq!(jobs.len(), 2, "{jobs:#?}");
    assert!(jobs.iter().any(|job| job["cutoffAtMs"].as_i64().unwrap() >= before));
    act(&f, &action, "lift_channel_timeout").await;
    wabi_server::api::livekit_removal::repeat_for_timed_out(&f.state).await;
    assert_eq!(f.removals().await.len(), 2, "asked for somebody who is no longer timed out");
}

#[tokio::test]
#[cfg(feature = "experimental-livekit-broker")]
async fn after_a_timeout_only_a_new_admission_lets_the_person_back_into_the_call() {
    let (f, livekit, node) = call_on_the_real_node().await;
    let access = token(&f.state, f.member, &new_sign_in());
    let mut member = SocketClient::connect(&f.app, &access).await;
    let (room, device) = join_call(&f, &mut member, &access, &livekit).await;
    let action = report_action(&f, &f.channels[0], f.member).await;
    act(&f, &action, "channel_timeout").await;
    livekit.gone(&room, &device, Duration::from_secs(10)).await;
    let body = json!({"channelId": f.channels[0], "socketId": member.socket_id});
    let (status, _) = request(&f.app, "POST", "/media/livekit/token", Some(&access), body).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    act(&f, &action, "lift_channel_timeout").await;
    join_call(&f, &mut member, &access, &livekit).await;
    tokio::time::sleep(NEXT_LOOK).await;
    assert!(livekit.has(&room, &device), "thrown out after the timeout ended: {}", node.log());
}

#[tokio::test]
async fn a_word_filter_ban_in_a_group_chat_queues_nothing() {
    let f = Fixture::new().await;
    let staff = token(&f.state, f.owner, &new_sign_in());
    for (path, body) in [
        ("/server-center/safety",
            json!({"enabled": true, "rules": [{"id": "x", "enabled": true, "name": "ban", "pattern": "canary",
                "match": "contains", "caseSensitive": false, "action": "ban"}]})),
        ("/server-center/privacy",
            json!({"defaultRetention": "forever", "privateContentAutomation": true, "analyticsMode": "off",
                "externalProcessing": "none", "reportEvidencePreservation": "explicit_report"})),
    ] {
        let (status, body) = request(&f.app, "PUT", path, Some(&staff), body).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
    }
    let group = "group-filtered";
    f.state.wdb.create_group(group, "friends", f.member, &[f.member, f.owner]).await.unwrap();
    // A room record on the LiveKit node, so only the kind of chat can stop a removal.
    f.open_room(group).await;
    let member = token(&f.state, f.member, &new_sign_in());
    let message = json!({"channel_id": group, "content": "canary"});
    let (status, body) = request(&f.app, "POST", "/messages", Some(&member), message).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(body.to_string().contains("Banned from this channel"), "the filter did not ban: {body}");
    assert!(f.removals().await.is_empty());
}

#[tokio::test]
async fn lifting_a_ban_releases_the_rooms_and_calls_the_removal_back() {
    use wabi_server::jobs::JobStatus::*;
    let f = Fixture::new().await;
    let [child, grandchild] = breakouts(&f).await;
    f.joined(f.member, &new_sign_in(), &child, 5).await;
    let action = report_action(&f, &f.channels[0], f.member).await;
    act(&f, &action, "channel_ban").await;
    f.removals().await;
    act(&f, &action, "lift_channel_ban").await;
    assert_eq!(statuses(&f).await, [("ban".into(), Cancelled), ("release".into(), Pending)]);
    let release = f.removals().await.remove(1);
    assert_eq!(named_rooms(&release), rooms_of(&f, &[&f.channels[0], &child, &grandchild]).await);
    // The node refuses a release that names a device.
    assert_eq!(release["identities"], json!([]));
    assert_eq!(release["accountPrefix"], format!("user:{}:", f.member));
}

#[tokio::test]
async fn lifting_one_ban_leaves_rooms_alone_where_another_still_holds() {
    use wabi_server::jobs::JobStatus::*;
    let f = Fixture::new().await;
    let [child, _] = breakouts(&f).await;
    let above = report_action(&f, &f.channels[0], f.member).await;
    let below = report_action(&f, &child, f.member).await;
    act(&f, &above, "channel_ban").await;
    act(&f, &below, "channel_ban").await;
    f.removals().await;
    // The ban above still covers the breakout.
    act(&f, &below, "lift_channel_ban").await;
    let two_bans = [("ban".to_string(), Pending), ("ban".to_string(), Pending)];
    assert_eq!(statuses(&f).await, two_bans);
    // Now the breakout has a ban of its own, and only the room above it is released.
    act(&f, &below, "channel_ban").await;
    act(&f, &above, "lift_channel_ban").await;
    let after = statuses(&f).await;
    assert_eq!(after.iter().filter(|(_, status)| *status == Cancelled).count(), 0, "{after:?}");
    let release = f.removals().await.pop().unwrap();
    assert_eq!(release["mode"], "release");
    assert_eq!(named_rooms(&release), rooms_of(&f, &[&f.channels[0]]).await);
}

async fn own_node(f: &Fixture) -> (String, String) {
    use wabi_server::nodes::{JoinNodeRequest, NodeCapability, NodeReachability};
    let pairing = f.state.node_registry
        .create_pairing_token("own".into(), vec![NodeCapability::MediaRelay], Duration::from_secs(60))
        .await.unwrap();
    let node = f.state.node_registry
        .join_with_token(JoinNodeRequest {
            token: pairing.token, display_name: "own".into(), public_key: "k".into(),
            reachability: NodeReachability::OutboundOnly, endpoint: None,
        })
        .await.unwrap();
    let advertisement = Request::builder()
        .method("POST")
        .uri(format!("/nodes/{}/media-advertisement", node.node.node_id))
        .header("x-wabi-node-secret", &node.node_secret)
        .header("content-type", "application/json")
        .body(Body::from(json!({"provider":"livekit", "sfuEndpoint":"wss://own.example", "acceptingNewRooms":true}).to_string()))
        .unwrap();
    assert_eq!(f.app.clone().oneshot(advertisement).await.unwrap().status(), StatusCode::OK);
    (node.node.node_id, node.node_secret)
}

async fn claim(f: &Fixture, node: &(String, String)) -> Option<wabi_server::jobs::Job> {
    f.state.job_queue.claim_next(&f.state.node_registry, wabi_server::jobs::ClaimJobRequest {
        node_id: node.0.clone(), node_secret: node.1.clone(), capabilities: vec![],
    }).await.ok()
}

async fn report(f: &Fixture, node: &(String, String), job: &str, success: bool) {
    f.state.job_queue.report_result(&f.state.node_registry, job, wabi_server::jobs::JobResultRequest {
        node_id: node.0.clone(), node_secret: node.1.clone(), success, result_payload: None,
        error_message: (!success).then(|| "the Media Node stopped before this removal ran".into()),
    }).await.unwrap();
}

/// A guest who was signed out and whose app closed its connection to Wabi but stayed in
/// the LiveKit call is deleted at once, and the device is asked to leave the call as well.
#[tokio::test]
async fn a_guest_whose_account_ended_leaves_the_call_too() {
    let f = Fixture::new().await;
    let policy = |mode: &str| {
        let policy = json!({"auth_policy": {"mode": mode, "allowGuest": true, "allowRegister": true}});
        std::fs::write(Path::new(&f.state.config.data_dir).join("admin_policies.json"), policy.to_string()).unwrap();
        wabi_server::guest_departure::enforce_guest_admission(&f.state)
    };
    policy("open").await;
    let guest = f.state.wdb.create_user("guest", None, "").await.unwrap();
    f.state.wdb.add_channel_member(&f.channels[0], guest, MemberRole::Member).await.unwrap();
    let sign_in = new_sign_in();
    let client = SocketClient::connect(&f.app, &token(&f.state, guest, &sign_in)).await;
    let device = f.joined(guest, &sign_in, &f.channels[0], 1).await;
    f.state.revoke_user(guest as i64).await.unwrap();
    SocketClient::transport(&f.app, Method::POST, &client.path(), "41".into()).await;
    let mut deleted = false;
    for _ in 0..100 {
        let users = f.state.wdb.list_users().await.unwrap();
        if !users.iter().any(|user| user.user_id == guest) { deleted = true; break; }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(deleted, "SETUP: the guest account was not deleted");
    let jobs = f.removals().await;
    assert!(jobs.iter().any(|job| names(job).contains(&device)), "no job names the guest's device: {jobs:#?}");
}

/// Somebody in the call of a closed room, who then takes 64 join tokens elsewhere.
#[tokio::test]
async fn many_later_tokens_do_not_hide_a_closed_rooms_call() {
    let f = Fixture::new().await;
    let sign_in = new_sign_in();
    f.joined(f.member, &sign_in, &f.channels[0], 1000).await;
    let closed = f.state.media_registry.find_by_channel(&f.channels[0]).await.unwrap();
    f.state.media_registry.close_room(&closed.room_id).await.unwrap();
    for number in 0..64 {
        f.joined(f.member, &sign_in, &f.channels[1], 900 - number).await;
    }
    f.state.revoke_user(f.member as i64).await.unwrap();
    let job = f.only_removal().await;
    assert!(named_rooms(&job).contains(&closed.room_id), "the closed room is in no job");
}

/// A restarted node has forgotten that the ban was lifted, and would carry it out.
#[tokio::test]
async fn a_lifted_ban_the_node_gives_back_is_not_handed_out_again() {
    let f = Fixture::new().await;
    let node = own_node(&f).await;
    let room = f.state.media_registry.find_by_channel(&f.channels[0]).await.unwrap();
    f.state.media_registry.assign_room(&room.room_id, &node.0, None).await.unwrap();
    let action = report_action(&f, &f.channels[0], f.member).await;
    act(&f, &action, "channel_ban").await;
    f.removals().await;
    let ban = claim(&f, &node).await.unwrap();
    assert_eq!(ban.payload["mode"], "ban");
    act(&f, &action, "lift_channel_ban").await;
    f.removals().await;
    let release = claim(&f, &node).await.unwrap();
    assert_eq!(release.payload["mode"], "release");
    report(&f, &node, &release.job_id, true).await;
    // The node is stopped and hands back what it had not run.
    report(&f, &node, &ban.job_id, false).await;
    let again = claim(&f, &node).await;
    assert!(again.is_none(), "handed out again: {}", again.unwrap().payload);
}

/// Who is in which room of a stand-in for LiveKit's room service, by room name.
/// It answers the three calls the Media Node makes, in the shapes that
/// scripts/tests/test_wabi_media_node.py wrote down from LiveKit's own code. It is
/// not LiveKit: it says who was asked to leave, not that a call really ended.
#[derive(Clone, Default)]
struct StandIn(Arc<std::sync::Mutex<std::collections::BTreeMap<String, Vec<String>>>>);

impl StandIn {
    fn enter(&self, room: &str, identity: &str) {
        self.0.lock().unwrap().entry(room.into()).or_default().push(identity.into());
    }

    fn has(&self, room: &str, identity: &str) -> bool {
        self.0.lock().unwrap().get(room).is_some_and(|people| people.iter().any(|one| one == identity))
    }

    async fn gone(&self, room: &str, identity: &str, within: Duration) {
        let left = async {
            while self.has(room, identity) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        if tokio::time::timeout(within, left).await.is_err() {
            panic!("{identity} is still in the call after {within:?}");
        }
    }

    async fn serve(&self) -> String {
        async fn answer(
            axum::extract::State(this): axum::extract::State<StandIn>,
            axum::extract::Path(method): axum::extract::Path<String>,
            axum::Json(body): axum::Json<Value>,
        ) -> (StatusCode, axum::Json<Value>) {
            let mut rooms = this.0.lock().unwrap();
            let room = body["room"].as_str().unwrap_or("");
            let answer = match method.as_str() {
                "ListRooms" => {
                    json!({"rooms": rooms.keys().map(|name| json!({"name": name})).collect::<Vec<_>>()})
                }
                // Everybody has joined just now, so the join time alone removes nobody.
                "ListParticipants" => json!({"participants": rooms.get(room).into_iter().flatten()
                    .map(|identity| json!({"identity": identity,
                        "joined_at": chrono::Utc::now().timestamp().to_string()}))
                    .collect::<Vec<_>>()}),
                "RemoveParticipant" => {
                    let people = rooms.entry(room.into()).or_default();
                    let before = people.len();
                    people.retain(|identity| *identity != body["identity"]);
                    if people.len() == before {
                        return (StatusCode::NOT_FOUND, axum::Json(json!({"code": "not_found"})));
                    }
                    json!({})
                }
                _ => return (StatusCode::NOT_FOUND, axum::Json(json!({"code": "bad_route"}))),
            };
            (StatusCode::OK, axum::Json(answer))
        }
        let routes = Router::new()
            .route("/twirp/livekit.RoomService/{method}", axum::routing::post(answer))
            .with_state(self.clone());
        serve(routes).await
    }
}

/// Serve on a free local port and return `127.0.0.1:<port>`.
async fn serve(routes: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let routes = routes.into_make_service_with_connect_info::<std::net::SocketAddr>();
        axum::serve(listener, routes).await.unwrap();
    });
    address
}

/// The real scripts/wabi-media-node.py as its own process, stopped when dropped.
struct MediaNode {
    process: std::process::Child,
    log: std::path::PathBuf,
}

impl MediaNode {
    /// Start it, pair it with this server, and wait until the server lists it.
    async fn start(f: &Fixture, livekit: &str) -> (Self, String) {
        use wabi_server::nodes::NodeCapability;
        let pairing = f
            .state
            .node_registry
            .create_pairing_token("real node".into(), vec![NodeCapability::MediaRelay], Duration::from_secs(60))
            .await
            .unwrap();
        let server = serve(Router::new().nest("/api", f.app.clone())).await;
        let dir = Path::new(&f.state.config.data_dir).join("media-node");
        std::fs::create_dir(&dir).unwrap();
        let config = dir.join("config.json");
        std::fs::write(
            &config,
            json!({
                "name": "test", "provider": "livekit", "sfuEndpoint": format!("ws://{livekit}"),
                "sharing": "private", "pollSeconds": 1, "heartbeatSeconds": 5,
                "authorities": [{"url": format!("http://{server}"), "name": "ours", "pairingToken": pairing.token}],
            })
            .to_string(),
        )
        .unwrap();
        let log = dir.join("log");
        let out = std::fs::File::create(&log).unwrap();
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../scripts/wabi-media-node.py");
        let process = std::process::Command::new("python3")
            .arg(script)
            .arg("--config")
            .arg(&config)
            .arg("--state-dir")
            .arg(dir.join("state"))
            .env("LIVEKIT_API_KEY", "test-key")
            .env("LIVEKIT_API_SECRET", "test-secret-of-at-least-32-characters")
            .env("NO_PROXY", "127.0.0.1")
            .stdout(out.try_clone().unwrap())
            .stderr(out)
            .spawn()
            .expect("this test runs scripts/wabi-media-node.py and needs python3");
        let this = Self { process, log };
        let owner = token(&f.state, f.owner, &new_sign_in());
        for _ in 0..200 {
            let (_, listed) = request(&f.app, "GET", "/nodes/media-advertisements", Some(&owner), Value::Null).await;
            let nodes = f.state.node_registry.list_nodes().await;
            let ours = nodes.iter().find(|node| node.display_name == "ours");
            if let Some(node) = ours.filter(|node| listed.to_string().contains(&node.node_id)) {
                return (this, node.node_id.clone());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the Media Node did not pair: {}", this.log());
    }

    fn log(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }
}

impl Drop for MediaNode {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// From a ban in the server to the request the Media Node makes, with both real
/// programs and only LiveKit played by a stand-in.
#[tokio::test]
async fn a_sign_out_reaches_the_room_service_through_the_real_media_node() {
    let f = Fixture::new().await;
    let livekit = StandIn::default();
    let (node, node_id) = MediaNode::start(&f, &livekit.serve().await).await;
    let mut rooms = Vec::new();
    for channel in &f.channels[..2] {
        let room = f.state.media_registry.find_by_channel(channel).await.unwrap();
        rooms.push(f.state.media_registry.assign_room(&room.room_id, &node_id, None).await.unwrap());
    }
    let (first, second) = (&rooms[0].external_room_name, &rooms[1].external_room_name);
    let foreign = "wabi-tenant-of-somebody-else-room-1";
    let (phone, laptop) = (new_sign_in(), new_sign_in());
    let on_phone = f.joined(f.member, &phone, &f.channels[0], 60).await;
    let on_laptop = f.joined(f.member, &laptop, &f.channels[1], 60).await;
    let owner = f.joined(f.owner, &new_sign_in(), &f.channels[0], 60).await;
    livekit.enter(first, &on_phone);
    livekit.enter(first, &owner);
    livekit.enter(second, &on_laptop);
    livekit.enter(foreign, &on_phone);

    // One device signs out: only that one leaves.
    f.state.end_sign_in(phone).await.unwrap();
    livekit.gone(first, &on_phone, Duration::from_secs(10)).await;
    assert!(livekit.has(second, &on_laptop));

    // A ban takes the rest. The stand-in says it joined "just now", so this also shows
    // that the exact name reaches a device that the join time would spare.
    f.state.revoke_user(f.member as i64).await.unwrap();
    livekit.gone(second, &on_laptop, Duration::from_secs(10)).await;
    assert!(livekit.has(first, &owner), "somebody who was not signed out was removed");
    assert!(livekit.has(foreign, &on_phone), "another community's room was touched");
    // The node reports a moment later. The third room is on another node, which
    // claims nothing here.
    let mut ours = Vec::new();
    for _ in 0..100 {
        ours = f.state.job_queue.list_jobs(None).await;
        ours.retain(|job| {
            job.payload["operation"] == "remove_participants" && job.payload["assignedNodeId"] == node_id
        });
        if ours.iter().all(|job| job.status == wabi_server::jobs::JobStatus::Completed) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(ours.len(), 2);
    for job in ours {
        assert_eq!(job.status, wabi_server::jobs::JobStatus::Completed, "{job:?}\n{}", node.log());
    }
}

/// The member's app: it joins through Wabi and gets a join token that the real
/// Media Node signed, then enters the stand-in under the name in that token.
#[cfg(feature = "experimental-livekit-broker")]
async fn join_call(f: &Fixture, client: &mut SocketClient, access: &str, livekit: &StandIn) -> (String, String) {
    client.emit("voice-channel-join", json!({"channelId": f.channels[0]})).await;
    client.event("voice-channel-admitted").await;
    let body = json!({"channelId": f.channels[0], "socketId": client.socket_id});
    let (status, token) = request(&f.app, "POST", "/media/livekit/token", Some(access), body).await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let (room, identity) = (token["roomName"].as_str().unwrap(), token["identity"].as_str().unwrap());
    livekit.enter(room, identity);
    (room.to_owned(), identity.to_owned())
}

/// The node looks for people who came back at random times, at most 30 seconds apart.
#[cfg(feature = "experimental-livekit-broker")]
const NEXT_LOOK: Duration = Duration::from_secs(33);

#[cfg(feature = "experimental-livekit-broker")]
async fn call_on_the_real_node() -> (Fixture, StandIn, MediaNode) {
    let f = Fixture::new().await;
    let livekit = StandIn::default();
    let (node, node_id) = MediaNode::start(&f, &livekit.serve().await).await;
    let room = f.state.media_registry.find_by_channel(&f.channels[0]).await.unwrap();
    f.state.media_registry.assign_room(&room.room_id, &node_id, None).await.unwrap();
    (f, livekit, node)
}

#[tokio::test]
#[cfg(feature = "experimental-livekit-broker")]
async fn after_a_kick_only_wabi_lets_the_person_back_into_the_call() {
    let (f, livekit, node) = call_on_the_real_node().await;
    let (_, moderator) = staff(&f, "moderator", "Moderator").await;
    let access = token(&f.state, f.member, &new_sign_in());
    let mut member = SocketClient::connect(&f.app, &access).await;
    let (room, device) = join_call(&f, &mut member, &access, &livekit).await;
    kick(&moderator, &f.channels[0], f.member).await;
    livekit.gone(&room, &device, Duration::from_secs(10)).await;
    // An altered app comes back with the token it still has.
    livekit.enter(&room, &device);
    livekit.gone(&room, &device, NEXT_LOOK).await;
    // The person joins again in Wabi and stays.
    join_call(&f, &mut member, &access, &livekit).await;
    tokio::time::sleep(NEXT_LOOK).await;
    assert!(livekit.has(&room, &device), "thrown out after joining again: {}", node.log());
}

#[tokio::test]
#[cfg(feature = "experimental-livekit-broker")]
async fn a_channel_ban_holds_in_the_call_until_it_is_lifted() {
    let (f, livekit, node) = call_on_the_real_node().await;
    let access = token(&f.state, f.member, &new_sign_in());
    let mut member = SocketClient::connect(&f.app, &access).await;
    let (room, device) = join_call(&f, &mut member, &access, &livekit).await;
    let action = report_action(&f, &f.channels[0], f.member).await;
    act(&f, &action, "channel_ban").await;
    livekit.gone(&room, &device, Duration::from_secs(10)).await;
    livekit.enter(&room, &device);
    livekit.gone(&room, &device, NEXT_LOOK).await;
    act(&f, &action, "lift_channel_ban").await;
    f.removals().await;
    join_call(&f, &mut member, &access, &livekit).await;
    tokio::time::sleep(NEXT_LOOK).await;
    assert!(livekit.has(&room, &device), "thrown out after the ban was lifted: {}", node.log());
}
