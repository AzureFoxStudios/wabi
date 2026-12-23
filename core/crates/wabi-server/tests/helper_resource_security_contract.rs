//! Helper jobs and media metadata retain the Authority's account/resource boundary.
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
            jwt_secret: "helper-resource-contract-secret".into(),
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

fn token(state: &AppState, id: u64, kind: &str, stepup: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: id.to_string(),
            username: format!("user-{id}"),
            is_guest: false,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup,
            token_type: kind.into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

#[cfg(feature = "experimental-livekit-broker")]
fn sign_in_token(state: &AppState, id: u64, sign_in: &str) -> String {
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

async fn owner_voice_channel(state: &AppState) -> (u64, String) {
    let owner = state
        .wdb
        .create_user("owner", None, "registered-test-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let channel = state
        .wdb
        .create_channel("voice", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&channel, owner, MemberRole::Member)
        .await
        .unwrap();
    (owner, channel)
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

#[tokio::test]
async fn every_server_keeps_its_own_list_of_media_nodes() {
    let (one, two) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let first = server(one.path()).await;
    let node = advertised_livekit_node(&first, &create_api_router(first.clone()).with_state(first.clone())).await;
    assert!(std::fs::read_to_string(one.path().join("media_nodes.json")).unwrap().contains(&node));

    let second = server(two.path()).await;
    let app = create_api_router(second.clone()).with_state(second.clone());
    let (owner, _) = owner_voice_channel(&second).await;
    let bearer = token(&second, owner, "access", false);
    let (status, body) = request(&app, "GET", "/nodes/media-advertisements", Some(&bearer), json!({})).await;
    assert_eq!((status, &body["mediaNodes"]), (StatusCode::OK, &json!([])));

    // The first server's folder goes away; the second one saves in its own.
    drop(first);
    drop(one);
    let node = advertised_livekit_node(&second, &app).await;
    assert!(std::fs::read_to_string(two.path().join("media_nodes.json")).unwrap().contains(&node));
}

async fn media_snapshot(state: &AppState) -> Value {
    let mut rooms = state.media_registry.list_rooms().await;
    rooms.sort_by(|a, b| a.room_id.cmp(&b.room_id));
    let mut jobs = state.job_queue.list_jobs(None).await;
    jobs.sort_by(|a, b| a.job_id.cmp(&b.job_id));
    let root = Path::new(&state.config.data_dir);
    json!({
        "rooms": rooms,
        "jobs": jobs,
        "roomFile": std::fs::read(root.join("media_rooms.json")).ok(),
        "jobFile": std::fs::read(root.join("job_queue.json")).ok(),
    })
}

#[tokio::test]
async fn job_administration_rejects_anonymous_member_wrong_purpose_and_revoked_tokens() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state
        .wdb
        .create_user("owner", None, "registered-test-hash")
        .await
        .unwrap();
    let member = state
        .wdb
        .create_user("member", None, "registered-test-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let app = create_api_router(state.clone()).with_state(state.clone());
    let owner_token = token(&state, owner, "access", false);
    let member_token = token(&state, member, "access", false);
    let refresh = token(&state, owner, "refresh", false);
    let stepup = token(&state, owner, "access", true);
    let job = json!({"kind":"thumbnail", "payload":{"fileId":"fixture"}});
    for denied in [
        None,
        Some(member_token.as_str()),
        Some(refresh.as_str()),
        Some(stepup.as_str()),
    ] {
        for (method, path, body) in [
            ("POST", "/jobs", job.clone()),
            ("GET", "/jobs", Value::Null),
            ("POST", "/jobs/unknown/cancel", Value::Null),
        ] {
            let (status, _) = request(&app, method, path, denied, body).await;
            assert!(
                matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN),
                "{method} {path}: {status}"
            );
        }
    }
    assert!(state.job_queue.list_jobs(None).await.is_empty());
    assert_eq!(
        request(
            &app,
            "POST",
            "/jobs",
            Some(&owner_token),
            json!({"kind":"media_relay", "payload":{"operation":"mint_token",
                "externalRoomName":"foreign-room", "identity":"user:999"}})
        )
        .await
        .0,
        StatusCode::FORBIDDEN,
        "raw admin jobs must not bypass current media policy or the broker fence"
    );
    assert!(state.job_queue.list_jobs(None).await.is_empty());
    let (status, created) = request(&app, "POST", "/jobs", Some(&owner_token), job).await;
    assert_eq!(status, StatusCode::OK);
    let job_id = created["jobId"].as_str().unwrap();
    assert_eq!(
        request(&app, "GET", "/jobs", Some(&owner_token), Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    let cancelled = request(
        &app,
        "POST",
        &format!("/jobs/{job_id}/cancel"),
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(cancelled.0, StatusCode::OK);
    assert_eq!(cancelled.1["status"], "cancelled");
    state.revoke_user(owner as i64).await.unwrap();
    assert_eq!(
        request(&app, "GET", "/jobs", Some(&owner_token), Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn media_room_and_endpoint_reads_require_current_channel_membership() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let member = state
        .wdb
        .create_user("member", None, "registered-test-hash")
        .await
        .unwrap();
    let outsider = state
        .wdb
        .create_user("outsider", None, "registered-test-hash")
        .await
        .unwrap();
    let owner = state
        .wdb
        .create_user("owner", None, "registered-test-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let channel = state
        .wdb
        .create_channel("private room", ChannelKind::GroupDm, member, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&channel, member, MemberRole::Member)
        .await
        .unwrap();
    let room = state
        .media_registry
        .create_room(channel.clone(), 10)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let member_token = token(&state, member, "access", false);
    // Owner's Answer 28 (2026-12-10): a DM or group call is hidden from
    // everyone outside the chat, the owner included. Its room answers them
    // exactly like an unknown id (404), not 403, so an outsider holding the
    // id cannot tell that the call exists.
    for (path, unknown_path) in [
        (
            format!("/media/rooms/{}", room.room_id),
            "/media/rooms/no-such-room".to_string(),
        ),
        (
            format!("/media/rooms/{}/endpoint", room.room_id),
            "/media/rooms/no-such-room/endpoint".to_string(),
        ),
    ] {
        for uid in [outsider, owner] {
            let outsider_token = token(&state, uid, "access", false);
            let hidden = request(&app, "GET", &path, Some(&outsider_token), Value::Null).await;
            let unknown =
                request(&app, "GET", &unknown_path, Some(&outsider_token), Value::Null).await;
            assert_eq!(hidden.0, StatusCode::NOT_FOUND);
            assert_eq!(hidden, unknown);
        }
        assert_eq!(
            request(&app, "GET", &path, Some(&member_token), Value::Null)
                .await
                .0,
            StatusCode::OK
        );
        state
            .wdb
            .remove_channel_member(&channel, member)
            .await
            .unwrap();
        assert_eq!(
            request(&app, "GET", &path, Some(&member_token), Value::Null)
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        state
            .wdb
            .add_channel_member(&channel, member, MemberRole::Member)
            .await
            .unwrap();
    }
}

#[tokio::test]
#[cfg(feature = "experimental-livekit-broker")]
async fn delayed_media_credentials_recheck_revocation_and_moderation() {
    use wabi_server::{
        jobs::{ClaimJobRequest, JobKind, JobResultRequest},
        nodes::{JoinNodeRequest, NodeCapability, NodeReachability},
    };
    for change in [
        "none",
        "revoke",
        "mute",
        "deafen",
        "timeout",
        "timeout_before_mint",
        "corrupt",
        "wrong_identity",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        let user = state
            .wdb
            .create_user("caller", None, "registered-test-hash")
            .await
            .unwrap();
        let channel = state
            .wdb
            .create_channel("voice", ChannelKind::Voice, user, false)
            .await
            .unwrap();
        state
            .wdb
            .add_channel_member(&channel, user, MemberRole::Member)
            .await
            .unwrap();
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
        let app = create_api_router(state.clone())
            .with_state(state.clone())
            .layer(wabi_server::socketio::create_socket_layer(state.clone()));
        let advertisement = Request::builder()
            .method("POST")
            .uri(format!("/nodes/{}/media-advertisement", node.node.node_id))
            .header("x-wabi-node-secret", &node.node_secret)
            .header("content-type", "application/json")
            .body(Body::from(
                json!({"provider":"livekit","sfuEndpoint":"wss://media.example",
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
        let access = token(&state, user, "access", false);
        let mut client = SocketClient::connect(&app, &access).await;
        client
            .emit("voice-channel-join", json!({"channelId": channel}))
            .await;
        client.event("voice-channel-admitted").await;
        if change == "timeout_before_mint" {
            // Admitted, then timed out before asking for a token: no token at
            // all, and the media node is not even asked for one (V1).
            state
                .get_blacklist()
                .await
                .unwrap()
                .restrict_channel(
                    &room.channel_id,
                    user as i64,
                    "timeout",
                    Some(chrono::Utc::now().timestamp() as u64 + 3600),
                )
                .await
                .unwrap();
            let (status, body) = request(
                &app,
                "POST",
                "/media/livekit/token",
                Some(&access),
                json!({"channelId": room.channel_id, "socketId": client.socket_id}),
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
            let jobs = state.job_queue.list_jobs(None).await;
            assert!(!jobs.iter().any(|job| job.payload["operation"] == "mint_token"));
            continue;
        }
        let socket_id = client.socket_id.clone();
        let pending = tokio::spawn(async move {
            request(
                &app,
                "POST",
                "/media/livekit/token",
                Some(&access),
                json!({"channelId":channel, "socketId":socket_id}),
            )
            .await
        });
        let job = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if let Some(job) = state
                    .job_queue
                    .list_jobs(None)
                    .await
                    .into_iter()
                    .find(|job| {
                        job.kind == JobKind::MediaRelay && job.payload["operation"] == "mint_token"
                    })
                {
                    break job;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let expected_identity = job.payload["identity"]
            .as_str()
            .expect("broker request has an exact device identity")
            .to_owned();
        // This fixture's token is older than sign-in ids.
        assert!(expected_identity.starts_with(&format!("user:{user}:signin:none:device:")));
        assert_ne!(expected_identity, format!("user:{user}"));
        assert_eq!(job.payload["grants"]["canPublish"], true);
        assert_eq!(job.payload["grants"]["canSubscribe"], true);
        match change {
            "revoke" => state.revoke_user(user as i64).await.unwrap(),
            "mute" => state
                .wdb
                .mute_user(&room.channel_id, user, user, i64::MAX)
                .await
                .unwrap(),
            "deafen" => state
                .wdb
                .deafen_user(&room.channel_id, user, user)
                .await
                .unwrap(),
            "timeout" => state
                .get_blacklist()
                .await
                .unwrap()
                .restrict_channel(
                    &room.channel_id,
                    user as i64,
                    "timeout",
                    Some(chrono::Utc::now().timestamp() as u64 + 3600),
                )
                .await
                .unwrap(),
            "corrupt" => {
                state
                    .wdb
                    .mute_user(&room.channel_id, user, user, i64::MAX)
                    .await
                    .unwrap();
                let projection = state.wdb.engine().projection_state();
                let mut key = None;
                projection.for_each("mutes", |stored, _| key = Some(stored.to_vec()));
                projection.insert(
                    "mutes",
                    key.expect("real mute command created a row"),
                    b"corrupt".to_vec(),
                    projection.applied_commit_seq(),
                );
            }
            _ => {}
        }
        let claimed = state
            .job_queue
            .claim_next(
                &state.node_registry,
                ClaimJobRequest {
                    node_id: node.node.node_id.clone(),
                    node_secret: node.node_secret.clone(),
                    capabilities: vec![NodeCapability::MediaRelay],
                },
            )
            .await
            .unwrap();
        assert_eq!(claimed.job_id, job.job_id);
        assert_eq!(claimed.payload["identity"], expected_identity);
        let result_identity = if change == "wrong_identity" {
            format!("user:{user}")
        } else {
            expected_identity.clone()
        };
        state
            .job_queue
            .report_result(
                &state.node_registry,
                &job.job_id,
                JobResultRequest {
                    node_id: node.node.node_id,
                    node_secret: node.node_secret,
                    success: true,
                    error_message: None,
                    result_payload: Some(
                        json!({"token":"fixture-media-token", "url":"wss://media.example",
                "roomName":room.external_room_name,"identity":result_identity}),
                    ),
                },
            )
            .await
            .unwrap();
        let (status, body) = pending.await.unwrap();
        if change == "none" {
            assert_eq!(status, StatusCode::OK);
            assert_eq!(body["token"], "fixture-media-token");
            assert_eq!(body["identity"], expected_identity);
            assert_eq!(body["stableUserId"], format!("user-{user}"));
            assert_eq!(body["canPublish"], true);
            assert_eq!(body["canPublishMicrophone"], true);
            assert_eq!(body["canSubscribe"], true);
            // The device is remembered, so a later sign-out names it.
            state.revoke_user(user as i64).await.unwrap();
            let named = tokio::time::timeout(std::time::Duration::from_secs(2), async {
                loop {
                    let jobs = state.job_queue.list_jobs(None).await;
                    if let Some(job) = jobs.iter().find(|job| job.payload["operation"] == "remove_participants") {
                        break job.payload["identities"].clone();
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("a sign-out queued no removal");
            assert_eq!(named, json!([format!("user:{user}"), expected_identity]));
        } else {
            let expected = if matches!(change, "corrupt" | "wrong_identity") {
                StatusCode::INTERNAL_SERVER_ERROR
            } else {
                StatusCode::FORBIDDEN
            };
            assert_eq!(status, expected, "change={change}");
            assert!(body.get("token").is_none());
        }
    }
}

#[tokio::test]
#[cfg(feature = "experimental-livekit-broker")]
async fn livekit_token_name_is_the_callers_username_not_the_body() {
    use wabi_server::jobs::JobKind;
    for body_name in [Some("owner"), None] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        let user = state
            .wdb
            .create_user("caller", None, "registered-test-hash")
            .await
            .unwrap();
        let channel = state
            .wdb
            .create_channel("voice", ChannelKind::Voice, user, false)
            .await
            .unwrap();
        state
            .wdb
            .add_channel_member(&channel, user, MemberRole::Member)
            .await
            .unwrap();
        let app = create_api_router(state.clone())
            .with_state(state.clone())
            .layer(wabi_server::socketio::create_socket_layer(state.clone()));
        let node_id = advertised_livekit_node(&state, &app).await;
        let room = state
            .media_registry
            .create_room(channel.clone(), 10)
            .await
            .unwrap();
        state
            .media_registry
            .assign_room(&room.room_id, &node_id, Some("wss://media.example".into()))
            .await
            .unwrap();
        state
            .media_registry
            .mark_active(&room.room_id, &node_id, "wss://media.example".into())
            .await
            .unwrap();
        let sign_in = uuid::Uuid::new_v4().to_string();
        let access = sign_in_token(&state, user, &sign_in);
        let mut client = SocketClient::connect(&app, &access).await;
        client
            .emit("voice-channel-join", json!({"channelId": channel}))
            .await;
        client.event("voice-channel-admitted").await;
        // Another sign-in of this account cannot ask for this device's token: the
        // name in it would tell a later sign-out about the wrong sign-in.
        let other = sign_in_token(&state, user, &uuid::Uuid::new_v4().to_string());
        let (status, _) = request(
            &app,
            "POST",
            "/media/livekit/token",
            Some(&other),
            json!({"channelId": channel, "socketId": client.socket_id.clone()}),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let mut body = json!({"channelId": channel, "socketId": client.socket_id.clone()});
        if let Some(name) = body_name {
            body["displayName"] = json!(name);
        }
        let asked_at = chrono::Utc::now().timestamp_millis();
        let pending = tokio::spawn(async move {
            request(&app, "POST", "/media/livekit/token", Some(&access), body).await
        });
        let job = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if let Some(job) = state
                    .job_queue
                    .list_jobs(None)
                    .await
                    .into_iter()
                    .find(|job| {
                        job.kind == JobKind::MediaRelay && job.payload["operation"] == "mint_token"
                    })
                {
                    break job;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        // When Wabi let the device in. Without it the Media Node cannot tell somebody
        // who came back through Wabi from somebody who came back on their own.
        let admitted_at = job.payload["admittedAtMs"].as_i64().expect("an admission time");
        assert!((asked_at..=chrono::Utc::now().timestamp_millis()).contains(&admitted_at));
        // The name other callers see comes from the caller's own account,
        // never from the request body.
        assert_eq!(
            job.payload["displayName"],
            format!("user-{user}"),
            "body displayName={body_name:?}"
        );
        assert!(job.payload["identity"]
            .as_str()
            .unwrap()
            .starts_with(&wabi_server::api::media_permissions::livekit_sign_in_prefix(
                user as i64,
                Some(&sign_in)
            )));
        pending.abort();
    }
}

#[tokio::test]
async fn job_submission_rejects_a_token_revoked_while_its_body_is_pending() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state
        .wdb
        .create_user("owner", None, "registered-test-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (body_tx, body_rx) = tokio::sync::oneshot::channel::<Value>();
    let stream = futures::stream::once(async move {
        let _ = started_tx.send(());
        Ok::<axum::body::Bytes, std::io::Error>(axum::body::Bytes::from(
            body_rx.await.unwrap().to_string(),
        ))
    });
    let req = Request::builder()
        .method("POST")
        .uri("/jobs")
        .header(
            "authorization",
            format!("Bearer {}", token(&state, owner, "access", false)),
        )
        .header("content-type", "application/json")
        .body(Body::from_stream(stream))
        .unwrap();
    let pending = tokio::spawn(async move { app.oneshot(req).await.unwrap().status() });
    tokio::time::timeout(std::time::Duration::from_secs(5), started_rx)
        .await
        .unwrap()
        .unwrap();
    state.revoke_user(owner as i64).await.unwrap();
    body_tx
        .send(json!({"kind":"thumbnail","payload":{}}))
        .unwrap();
    assert_eq!(pending.await.unwrap(), StatusCode::UNAUTHORIZED);
    assert!(state.job_queue.list_jobs(None).await.is_empty());
}

#[tokio::test]
async fn media_create_and_assign_recheck_original_credential_after_body_wait() {
    for assigning in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        let (owner, channel) = owner_voice_channel(&state).await;
        let app = create_api_router(state.clone()).with_state(state.clone());
        let node_id = advertised_livekit_node(&state, &app).await;
        let (path, body) = if assigning {
            let room = state
                .media_registry
                .create_room(channel.clone(), 10)
                .await
                .unwrap();
            (
                format!("/media/rooms/{}/assign", room.room_id),
                json!({"nodeId":node_id, "sfuEndpoint":"wss://media.example"}),
            )
        } else {
            (
                "/media/rooms".into(),
                json!({"channelId":channel, "maxParticipants":10}),
            )
        };
        let before = media_snapshot(&state).await;
        let access = token(&state, owner, "access", false);
        let claims = wabi_server::auth_extractor::decode_token(&access, &state.config.jwt_secret)
            .await
            .unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (body_tx, body_rx) = tokio::sync::oneshot::channel::<Value>();
        let stream = futures::stream::once(async move {
            let _ = started_tx.send(());
            Ok::<axum::body::Bytes, std::io::Error>(axum::body::Bytes::from(
                body_rx.await.unwrap().to_string(),
            ))
        });
        let req = Request::builder()
            .method("POST")
            .uri(&path)
            .header("authorization", format!("Bearer {access}"))
            .header("content-type", "application/json")
            .body(Body::from_stream(stream))
            .unwrap();
        let pending_app = app.clone();
        let pending = tokio::spawn(async move { pending_app.oneshot(req).await.unwrap() });
        tokio::time::timeout(std::time::Duration::from_secs(5), started_rx)
            .await
            .unwrap()
            .unwrap();
        // Deny exactly the credential extracted before Json began buffering;
        // the account and a different valid owner credential remain usable.
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            state.revoke_token_with_exp(claims.jti, claims.exp),
        )
        .await
        .unwrap()
        .unwrap();
        let denied_seq = state.wdb.engine().projection_state().applied_commit_seq();
        body_tx.send(body.clone()).unwrap();
        let response = tokio::time::timeout(std::time::Duration::from_secs(5), pending)
            .await
            .unwrap()
            .unwrap();
        // Refused where the body ends, before the handler gets it.
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(media_snapshot(&state).await, before, "{path} side effects");
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            denied_seq,
            "{path} added a durable write after credential denial"
        );

        let healthy = token(&state, owner, "access", false);
        let (status, accepted) = request(&app, "POST", &path, Some(&healthy), body).await;
        assert_eq!(status, StatusCode::OK, "healthy owner {path}: {accepted}");
        let room = state
            .media_registry
            .find_by_channel(&channel)
            .await
            .unwrap();
        assert_eq!(accepted["room"]["roomId"], room.room_id);
        assert_eq!(room.assigned_node_id.as_deref(), Some(node_id.as_str()));
        assert_eq!(room.status, wabi_server::media::MediaRoomStatus::Assigned);
        let jobs = state.job_queue.list_jobs(None).await;
        assert_eq!(jobs.len(), 1, "healthy owner must queue room activation");
        assert_eq!(jobs[0].kind, wabi_server::jobs::JobKind::MediaRelay);
        assert_eq!(jobs[0].payload["operation"], "activate_room");
        assert_eq!(jobs[0].payload["assignedNodeId"], node_id);
        assert_eq!(jobs[0].payload["roomId"], room.room_id);
    }
}

#[tokio::test]
async fn waiting_media_reads_and_bodyless_close_recheck_original_credential() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, channel) = owner_voice_channel(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let node_id = advertised_livekit_node(&state, &app).await;
    let room = state
        .media_registry
        .create_room(channel.clone(), 10)
        .await
        .unwrap();
    state
        .media_registry
        .assign_room(&room.room_id, &node_id, Some("wss://media.example".into()))
        .await
        .unwrap();
    state
        .media_registry
        .mark_active(&room.room_id, &node_id, "wss://media.example".into())
        .await
        .unwrap();
    let healthy = token(&state, owner, "access", false);
    let before = media_snapshot(&state).await;
    for (method, path) in [
        ("GET", "/media/rooms".into()),
        ("GET", format!("/media/rooms/{}", room.room_id)),
        ("GET", format!("/media/rooms/by-channel/{channel}")),
        ("GET", format!("/media/rooms/{}/endpoint", room.room_id)),
        ("POST", format!("/media/rooms/{}/close", room.room_id)),
    ] {
        if method == "GET" {
            assert_eq!(
                request(&app, method, &path, Some(&healthy), Value::Null)
                    .await
                    .0,
                StatusCode::OK,
                "healthy owner {path}"
            );
        }
        let access = token(&state, owner, "access", false);
        let claims = wabi_server::auth_extractor::decode_token(&access, &state.config.jwt_secret)
            .await
            .unwrap();
        let membership = state.membership_gate.write().await;
        let mut pending = Box::pin(
            app.clone().oneshot(
                Request::builder()
                    .method(method)
                    .uri(&path)
                    .header("authorization", format!("Bearer {access}"))
                    .body(Body::empty())
                    .unwrap(),
            ),
        );
        assert!(
            futures::poll!(pending.as_mut()).is_pending(),
            "{path} did not wait for membership admission"
        );
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            state.revoke_token_with_exp(claims.jti, claims.exp),
        )
        .await
        .unwrap()
        .unwrap();
        let denied_seq = state.wdb.engine().projection_state().applied_commit_seq();
        drop(membership);
        let response = tokio::time::timeout(std::time::Duration::from_secs(5), pending)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{method} {path}");
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        assert_eq!(
            bytes.as_ref(),
            b"not authorized for media action",
            "{path} disclosed media metadata instead of the generic denial"
        );
        assert_eq!(media_snapshot(&state).await, before, "{path} side effects");
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            denied_seq
        );
    }
    let (status, closed) = request(
        &app,
        "POST",
        &format!("/media/rooms/{}/close", room.room_id),
        Some(&healthy),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "healthy owner close: {closed}");
    assert_eq!(
        state
            .media_registry
            .get_room(&room.room_id)
            .await
            .unwrap()
            .status,
        wabi_server::media::MediaRoomStatus::Closed
    );
    assert!(state.job_queue.list_jobs(None).await.is_empty());
}

/// Rank rule 5 (role-plumbing#21): a media room has no participant list to
/// compare against, so closing one by server rank is for the owner only. A
/// non-owner admin is refused for a community call's room and for a group
/// call it is part of; the owner still closes both.
#[tokio::test]
async fn closing_a_media_room_is_for_the_owner_only() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, voice) = owner_voice_channel(&state).await;
    let admin = state
        .wdb
        .create_user("admin", None, "registered-test-hash")
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId":admin, "workspaceId":"default-workspace",
                    "role":"Admin", "assignedBy":owner}),
        )
        .await
        .unwrap();
    assert!(state.is_admin(admin as i64).await);
    assert!(!state.is_owner(admin as i64).await);
    state
        .wdb
        .add_channel_member(&voice, admin, MemberRole::Member)
        .await
        .unwrap();
    let group = state
        .wdb
        .create_channel("group call", ChannelKind::GroupDm, owner, false)
        .await
        .unwrap();
    for uid in [owner, admin] {
        state
            .wdb
            .add_channel_member(&group, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let voice_room = state
        .media_registry
        .create_room(voice.clone(), 10)
        .await
        .unwrap();
    let group_room = state
        .media_registry
        .create_room(group.clone(), 10)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let admin_token = token(&state, admin, "access", false);
    let owner_token = token(&state, owner, "access", false);

    let before = media_snapshot(&state).await;
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for room in [&voice_room, &group_room] {
        let (status, body) = request(
            &app,
            "POST",
            &format!("/media/rooms/{}/close", room.room_id),
            Some(&admin_token),
            Value::Null,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "a non-owner admin closed the media room of {}: {body}",
            room.channel_id
        );
        assert_ne!(
            state
                .media_registry
                .get_room(&room.room_id)
                .await
                .unwrap()
                .status,
            wabi_server::media::MediaRoomStatus::Closed
        );
    }
    assert_eq!(media_snapshot(&state).await, before, "refused close side effects");
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );
    let (status, listed) = request(
        &app,
        "GET",
        "/media/rooms",
        Some(&admin_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(listed
        .as_array()
        .unwrap()
        .iter()
        .any(|room| room["roomId"] == voice_room.room_id.as_str()));

    for room in [&voice_room, &group_room] {
        let (status, body) = request(
            &app,
            "POST",
            &format!("/media/rooms/{}/close", room.room_id),
            Some(&owner_token),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "owner close {}: {body}", room.channel_id);
        assert_eq!(
            state
                .media_registry
                .get_room(&room.room_id)
                .await
                .unwrap()
                .status,
            wabi_server::media::MediaRoomStatus::Closed
        );
    }
}

/// Rank rule 5 follow-up: repointing a media room that is already placed on a
/// node moves a live call the owner may be in, so like close it is for the
/// owner only. A non-owner admin may still place a Pending room, but only on a
/// registered media-relay node; an unknown node id is refused for everyone.
#[tokio::test]
async fn repointing_a_placed_media_room_is_for_the_owner_only() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, voice) = owner_voice_channel(&state).await;
    let admin = state
        .wdb
        .create_user("admin", None, "registered-test-hash")
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId":admin, "workspaceId":"default-workspace",
                    "role":"Admin", "assignedBy":owner}),
        )
        .await
        .unwrap();
    assert!(state.is_admin(admin as i64).await);
    assert!(!state.is_owner(admin as i64).await);
    state
        .wdb
        .add_channel_member(&voice, admin, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let node = advertised_livekit_node(&state, &app).await;
    let admin_token = token(&state, admin, "access", false);
    let owner_token = token(&state, owner, "access", false);
    let room = state
        .media_registry
        .create_room(voice.clone(), 10)
        .await
        .unwrap();
    state
        .media_registry
        .assign_room(&room.room_id, &node, Some("wss://media.example".into()))
        .await
        .unwrap();
    let assign_path = format!("/media/rooms/{}/assign", room.room_id);

    for active in [false, true] {
        if active {
            state
                .media_registry
                .mark_active(&room.room_id, &node, "wss://media.example".into())
                .await
                .unwrap();
        }
        let before = media_snapshot(&state).await;
        for node_id in ["bogus-node", node.as_str()] {
            let (status, body) = request(
                &app,
                "POST",
                &assign_path,
                Some(&admin_token),
                json!({"nodeId":node_id}),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "admin repointed a placed room (active={active}) to {node_id}: {body}"
            );
        }
        let after = state.media_registry.get_room(&room.room_id).await.unwrap();
        assert_eq!(after.assigned_node_id.as_deref(), Some(node.as_str()));
        assert_eq!(after.sfu_endpoint.as_deref(), Some("wss://media.example"));
        assert_eq!(media_snapshot(&state).await, before, "refused assign side effects");
    }

    // The owner cannot repoint onto a node that is not a registered relay.
    let before = media_snapshot(&state).await;
    let (status, body) = request(
        &app,
        "POST",
        &assign_path,
        Some(&owner_token),
        json!({"nodeId":"bogus-node"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "owner assigned a bogus node: {body}");
    assert_eq!(media_snapshot(&state).await, before, "refused assign side effects");

    let (status, body) = request(
        &app,
        "POST",
        &assign_path,
        Some(&owner_token),
        json!({"nodeId":node, "sfuEndpoint":"wss://media.example"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "owner repoint: {body}");

    // Placing a Pending room stays admin hosting work, on a real relay node.
    let other = state
        .wdb
        .create_channel("voice two", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    let pending = state
        .media_registry
        .create_room(other.clone(), 10)
        .await
        .unwrap();
    let pending_path = format!("/media/rooms/{}/assign", pending.room_id);
    let (status, body) = request(
        &app,
        "POST",
        &pending_path,
        Some(&admin_token),
        json!({"nodeId":"bogus-node"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "admin placed on a bogus node: {body}");
    assert_eq!(
        state
            .media_registry
            .get_room(&pending.room_id)
            .await
            .unwrap()
            .status,
        wabi_server::media::MediaRoomStatus::Pending
    );
    let (status, body) = request(
        &app,
        "POST",
        &pending_path,
        Some(&admin_token),
        json!({"nodeId":node, "sfuEndpoint":"wss://media.example"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "admin placing a pending room: {body}");
    assert_eq!(
        state
            .media_registry
            .get_room(&pending.room_id)
            .await
            .unwrap()
            .assigned_node_id
            .as_deref(),
        Some(node.as_str())
    );
}

/// Everybody in the room is told the address, so it has to be one the helper machine
/// itself reported, not whatever an admin types.
#[tokio::test]
async fn a_room_is_only_placed_at_an_address_of_that_helper() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, channel) = owner_voice_channel(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let node = advertised_livekit_node(&state, &app).await;
    let owner_token = token(&state, owner, "access", false);
    let room = state.media_registry.create_room(channel, 10).await.unwrap();
    let path = format!("/media/rooms/{}/assign", room.room_id);
    let before = media_snapshot(&state).await;
    for wrong in ["wss://evil.example", "javascript:alert(1)", "", "wss://media.example.evil.example", "wss://user:word@media.example", "wss://media.example/other", "http://127.0.0.1:3001"] {
        let (status, answer) = request(&app, "POST", &path, Some(&owner_token), json!({"nodeId": node, "sfuEndpoint": wrong})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{wrong:?}: {answer}");
    }
    assert_eq!(media_snapshot(&state).await, before, "refused assign side effects");
    for right in [json!("wss://media.example"), json!("wss://media.example/"), json!(null)] {
        let (status, answer) = request(&app, "POST", &path, Some(&owner_token), json!({"nodeId": node, "sfuEndpoint": right})).await;
        assert_eq!(status, StatusCode::OK, "{right}: {answer}");
    }
}

/// media#2: an ordinary member of the call's channel cannot place, close or
/// enumerate media rooms; those are admin hosting work.
#[tokio::test]
async fn ordinary_member_cannot_assign_close_or_list_media_rooms() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, channel) = owner_voice_channel(&state).await;
    let member = state
        .wdb
        .create_user("member", None, "registered-test-hash")
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&channel, member, MemberRole::Member)
        .await
        .unwrap();
    let room = state
        .media_registry
        .create_room(channel.clone(), 10)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let member_token = token(&state, member, "access", false);
    let owner_token = token(&state, owner, "access", false);

    let before = media_snapshot(&state).await;
    for (method, path, body) in [
        (
            "POST",
            format!("/media/rooms/{}/assign", room.room_id),
            json!({"nodeId":"attacker", "sfuEndpoint":"wss://evil.example"}),
        ),
        ("POST", format!("/media/rooms/{}/close", room.room_id), json!({})),
        ("GET", "/media/rooms".into(), Value::Null),
    ] {
        let (status, response) = request(&app, method, &path, Some(&member_token), body).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "member {method} {path}: {response}"
        );
    }
    assert_eq!(media_snapshot(&state).await, before, "refused member side effects");

    let (status, listed) = request(&app, "GET", "/media/rooms", Some(&owner_token), Value::Null).await;
    assert_eq!(status, StatusCode::OK, "owner list: {listed}");
    assert!(listed
        .as_array()
        .unwrap()
        .iter()
        .any(|listed| listed["roomId"] == room.room_id.as_str()));
    let (status, closed) = request(
        &app,
        "POST",
        &format!("/media/rooms/{}/close", room.room_id),
        Some(&owner_token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "owner close: {closed}");
    assert_eq!(
        state
            .media_registry
            .get_room(&room.room_id)
            .await
            .unwrap()
            .status,
        wabi_server::media::MediaRoomStatus::Closed
    );
}

/// nodes#2: only a paired, unrevoked media-relay node presenting its own
/// secret can put itself in the media advertisement catalog.
#[tokio::test]
async fn media_advertisement_refuses_another_nodes_secret_a_revoked_node_and_a_node_without_media_relay(
) {
    use wabi_server::nodes::{JoinNodeRequest, NodeCapability, NodeReachability};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, _) = owner_voice_channel(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let owner_token = token(&state, owner, "access", false);
    let pair = |capability: NodeCapability| {
        let state = state.clone();
        async move {
            let pairing = state
                .node_registry
                .create_pairing_token(
                    "advertising node".into(),
                    vec![capability],
                    std::time::Duration::from_secs(60),
                )
                .await
                .unwrap();
            let joined = state
                .node_registry
                .join_with_token(JoinNodeRequest {
                    token: pairing.token,
                    display_name: "advertising node".into(),
                    public_key: "fixture-key".into(),
                    reachability: NodeReachability::OutboundOnly,
                    endpoint: Some("https://media.example".into()),
                })
                .await
                .unwrap();
            (joined.node.node_id, joined.node_secret)
        }
    };
    let advertise = |node_id: String, secret: String| {
        let app = app.clone();
        async move {
            let response = app
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(format!("/nodes/{node_id}/media-advertisement"))
                        .header("x-wabi-node-secret", secret)
                        .header("content-type", "application/json")
                        .body(Body::from(
                            json!({"provider":"livekit", "sfuEndpoint":"wss://media.example",
                                "acceptingNewRooms":true})
                            .to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
            (status, String::from_utf8_lossy(&bytes).into_owned())
        }
    };
    let advertised = |node_id: String| {
        let app = app.clone();
        let owner_token = owner_token.clone();
        async move {
            let (status, listed) = request(
                &app,
                "GET",
                "/nodes/media-advertisements",
                Some(&owner_token),
                Value::Null,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "owner advertisement listing: {listed}");
            listed["mediaNodes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|record| record["nodeId"] == node_id.as_str())
        }
    };

    let (node_a, secret_a) = pair(NodeCapability::MediaRelay).await;
    let (node_b, secret_b) = pair(NodeCapability::MediaRelay).await;

    // Node A cannot be advertised with node B's secret.
    let (status, body) = advertise(node_a.clone(), secret_b.clone()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "A with B's secret: {body}");
    assert!(!advertised(node_a.clone()).await, "A advertised with B's secret");
    let (status, body) = advertise(node_a.clone(), secret_a.clone()).await;
    assert_eq!(status, StatusCode::OK, "A with its own secret: {body}");
    assert!(advertised(node_a.clone()).await);

    // A revoked node cannot put itself back in the catalog.
    let (status, body) = advertise(node_b.clone(), secret_b.clone()).await;
    assert_eq!(status, StatusCode::OK, "B before revocation: {body}");
    assert!(advertised(node_b.clone()).await);
    let (status, body) = request(
        &app,
        "POST",
        &format!("/nodes/{node_b}/revoke"),
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "owner revoke: {body}");
    assert!(!advertised(node_b.clone()).await, "revocation left B advertised");
    let (status, body) = advertise(node_b.clone(), secret_b.clone()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "revoked B: {body}");
    assert!(!advertised(node_b.clone()).await, "revoked B advertised itself");

    // A paired node without the media-relay capability is not a media node.
    let (node_t, secret_t) = pair(NodeCapability::CpuWorker).await;
    let (status, body) = advertise(node_t.clone(), secret_t).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "non-relay node: {body}");
    assert!(
        body.contains("node does not advertise media_relay capability"),
        "{body}"
    );
    assert!(!advertised(node_t).await, "non-relay node advertised itself");
    assert!(advertised(node_a).await, "refusals disturbed A's advertisement");
}

#[tokio::test]
async fn corrupt_durable_mute_queues_deny_all_for_an_active_livekit_participant() {
    use wabi_server::api::media_permissions::refresh_participant_permissions;
    use wabidb::projections::voice_restrictions;

    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (user, channel) = owner_voice_channel(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let node_id = advertised_livekit_node(&state, &app).await;
    let room = state
        .media_registry
        .create_room(channel.clone(), 10)
        .await
        .unwrap();
    state
        .media_registry
        .assign_room(&room.room_id, &node_id, Some("wss://media.example".into()))
        .await
        .unwrap();
    state
        .media_registry
        .mark_active(&room.room_id, &node_id, "wss://media.example".into())
        .await
        .unwrap();
    let identity = format!("user:{user}");

    for restriction in ["healthy", "muted", "deafened", "corrupt"] {
        if restriction == "muted" {
            state
                .wdb
                .mute_user(&channel, user, user, i64::MAX)
                .await
                .unwrap();
            assert!(state.wdb.is_user_muted(&channel, user).await.unwrap());
        } else if restriction == "deafened" {
            state.wdb.deafen_user(&channel, user, user).await.unwrap();
            assert!(state.wdb.is_user_deafened(&channel, user).await.unwrap());
        } else if restriction == "corrupt" {
            // Corrupt only the real durable command's exact (channel, user) row.
            let projection = state.wdb.engine().projection_state();
            let key = voice_restrictions::encode_key(&channel, user);
            let bytes = projection
                .get(voice_restrictions::MUTES, &key)
                .expect("durable mute projection row");
            let row = voice_restrictions::decode_mute(&bytes).unwrap();
            assert_eq!(row.channel_id, channel);
            assert_eq!(row.user_id, user);
            assert_eq!(row.until_micros, i64::MAX);
            projection.insert(
                voice_restrictions::MUTES,
                key,
                b"corrupt".to_vec(),
                projection.applied_commit_seq(),
            );
            assert!(state.wdb.is_user_muted(&channel, user).await.is_err());
        }
        let before = state.job_queue.list_jobs(None).await;
        let seq = state.wdb.engine().projection_state().applied_commit_seq();
        let result = refresh_participant_permissions(&state, &channel, user as i64).await;
        if restriction == "corrupt" {
            assert!(result
                .unwrap_err()
                .contains("deny-all permission update was queued"));
        } else {
            result.unwrap();
        }
        let jobs = state.job_queue.list_jobs(None).await;
        assert_eq!(
            jobs.len(),
            before.len() + 1,
            "{restriction} must queue one update"
        );
        let new: Vec<_> = jobs
            .iter()
            .filter(|job| !before.iter().any(|old| old.job_id == job.job_id))
            .collect();
        assert_eq!(new.len(), 1);
        let job = new[0];
        assert_eq!(job.kind, wabi_server::jobs::JobKind::MediaRelay);
        assert_eq!(job.payload["operation"], "update_participant_permissions");
        assert_eq!(job.payload["roomId"], room.room_id);
        assert_eq!(job.payload["externalRoomName"], room.external_room_name);
        assert_eq!(job.payload["tenantNamespace"], room.tenant_namespace);
        assert_eq!(job.payload["channelId"], channel);
        assert_eq!(job.payload["assignedNodeId"], node_id);
        assert_eq!(job.payload["identity"], identity);
        assert_eq!(
            job.payload["grants"]["canPublish"],
            restriction == "healthy"
        );
        assert_eq!(
            job.payload["grants"]["canSubscribe"],
            matches!(restriction, "healthy" | "muted")
        );
        assert_eq!(
            job.payload["grants"]["canPublishData"],
            restriction != "corrupt"
        );
        let sources = match restriction {
            "healthy" => json!(["microphone", "camera", "screen_share", "screen_share_audio"]),
            _ => json!([]),
        };
        assert_eq!(job.payload["grants"]["canPublishSources"], sources);
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            seq
        );
    }
}

/// Queue one participant-permission refresh and return its job payload.
async fn queued_refresh(state: &Arc<AppState>, run: impl std::future::Future<Output = ()>) -> Vec<Value> {
    let before = state.job_queue.list_jobs(None).await;
    run.await;
    state
        .job_queue
        .list_jobs(None)
        .await
        .into_iter()
        .filter(|job| !before.iter().any(|old| old.job_id == job.job_id))
        .filter(|job| job.payload["operation"] == "update_participant_permissions")
        .map(|job| job.payload)
        .collect()
}

#[tokio::test]
async fn livekit_refresh_lets_a_timed_out_participant_neither_publish_nor_hear() {
    use wabi_server::api::media_permissions::refresh_participant_permissions;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, channel) = owner_voice_channel(&state).await;
    // The owner cannot be timed out.
    let user = state.wdb.create_user("member", None, "registered-test-hash").await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let node_id = advertised_livekit_node(&state, &app).await;
    let room = state.media_registry.create_room(channel.clone(), 10).await.unwrap();
    state
        .media_registry
        .assign_room(&room.room_id, &node_id, Some("wss://media.example".into()))
        .await
        .unwrap();
    state
        .media_registry
        .mark_active(&room.room_id, &node_id, "wss://media.example".into())
        .await
        .unwrap();
    // A timeout lands mid-call, then a moderator mutes and unmutes.
    let expiry = chrono::Utc::now().timestamp() as u64 + 3600;
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&channel, user as i64, "timeout", Some(expiry))
        .await
        .unwrap();
    state.wdb.mute_user(&channel, user, user, i64::MAX).await.unwrap();
    state.wdb.unmute_user(&channel, user, user).await.unwrap();
    let jobs = queued_refresh(&state, async {
        refresh_participant_permissions(&state, &channel, user as i64).await.unwrap();
    })
    .await;
    assert_eq!(jobs.len(), 1, "{jobs:?}");
    assert_eq!(jobs[0]["identity"], format!("user:{user}"));
    assert_eq!(jobs[0]["grants"]["canPublish"], false, "{jobs:?}");
    assert_eq!(jobs[0]["grants"]["canPublishSources"], json!([]));
    assert_eq!(jobs[0]["grants"]["canSubscribe"], false);

    // Once lifted, a fresh evaluation gives publishing back.
    state
        .get_blacklist()
        .await
        .unwrap()
        .remove_channel_restriction(&channel, user as i64, true)
        .await
        .unwrap();
    let jobs = queued_refresh(&state, async {
        refresh_participant_permissions(&state, &channel, user as i64).await.unwrap();
    })
    .await;
    assert_eq!(jobs.len(), 1, "{jobs:?}");
    assert_eq!(jobs[0]["grants"]["canPublish"], true, "{jobs:?}");
}

#[tokio::test]
async fn a_case_action_timeout_asks_to_remove_the_member_from_the_livekit_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, channel) = owner_voice_channel(&state).await;
    let member = state
        .wdb
        .create_user("member", None, "registered-test-hash")
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&channel, member, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let node_id = advertised_livekit_node(&state, &app).await;
    let room = state.media_registry.create_room(channel.clone(), 10).await.unwrap();
    state
        .media_registry
        .assign_room(&room.room_id, &node_id, Some("wss://media.example".into()))
        .await
        .unwrap();
    state
        .media_registry
        .mark_active(&room.room_id, &node_id, "wss://media.example".into())
        .await
        .unwrap();
    let message = state
        .wdb
        .send_message(&channel, member, "reported", false, &[])
        .await
        .unwrap();
    let staff = token(&state, owner, "access", false);
    let (status, report) = request(
        &app,
        "POST",
        "/server-center/reports",
        Some(&staff),
        json!({"channelId": channel, "messageId": message, "reason": "spam"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{report}");
    let action = format!("/server-center/reports/{}/action", report["report"]["id"].as_str().unwrap());

    let act = |body: Value| {
        let (app, action, staff) = (app.clone(), action.clone(), staff.clone());
        async move {
            let (status, reply) = request(&app, "POST", &action, Some(&staff), body).await;
            assert_eq!(status, StatusCode::OK, "{reply}");
        }
    };
    act(json!({"kind": "channel_timeout", "reason": "cool off", "minutes": 10})).await;
    let removals = || async {
        let jobs = state.job_queue.list_jobs(None).await;
        jobs.into_iter().map(|job| job.payload).filter(|job| job["operation"] == "remove_room_participants").collect::<Vec<_>>()
    };
    let jobs = removals().await;
    assert_eq!(jobs.len(), 1, "{jobs:?}");
    assert_eq!(jobs[0]["mode"], "kick");
    assert_eq!(jobs[0]["accountPrefix"], format!("user:{member}:"));
    assert_eq!(jobs[0]["rooms"][0]["roomId"], room.room_id);

    // A lift puts nobody back: they join again themselves.
    let refreshed = queued_refresh(&state, act(json!({"kind": "lift_channel_timeout", "reason": "lifted"}))).await;
    assert!(refreshed.is_empty(), "{refreshed:?}");
    assert_eq!(removals().await.len(), 1);
}

#[tokio::test]
#[cfg(not(feature = "experimental-livekit-broker"))]
async fn livekit_token_broker_is_off_by_default_even_for_a_valid_owner_and_media_node() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, channel) = owner_voice_channel(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    advertised_livekit_node(&state, &app).await;
    let before = media_snapshot(&state).await;
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let access = token(&state, owner, "access", false);
    let (status, _) = request(
        &app,
        "POST",
        "/media/livekit/token",
        Some(&access),
        json!({"channelId":channel}),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(media_snapshot(&state).await, before);
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );
    // Ordinary authorized media metadata remains available in a default build.
    assert_eq!(
        request(&app, "GET", "/media/rooms", Some(&access), Value::Null)
            .await
            .0,
        StatusCode::OK
    );
}

/// Question 28: a DM or group call is private. The media room list shows it
/// only to members of that chat; server rank, the owner's included, adds none.
async fn private_media_room_fixture() -> (
    tempfile::TempDir,
    Arc<AppState>,
    u64,
    u64,
    Vec<(&'static str, String)>,
) {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, voice) = owner_voice_channel(&state).await;
    let admin = state
        .wdb
        .create_user("admin", None, "registered-test-hash")
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId":admin, "workspaceId":"default-workspace",
                    "role":"Admin", "assignedBy":owner}),
        )
        .await
        .unwrap();
    assert!(state.is_admin(admin as i64).await);
    state
        .wdb
        .add_channel_member(&voice, admin, MemberRole::Member)
        .await
        .unwrap();
    let x = state
        .wdb
        .create_user("x", None, "registered-test-hash")
        .await
        .unwrap();
    let y = state
        .wdb
        .create_user("y", None, "registered-test-hash")
        .await
        .unwrap();
    let mut chats = Vec::new();
    for (label, kind, members) in [
        ("G", ChannelKind::GroupDm, [x, y]),
        ("D", ChannelKind::Dm, [x, y]),
        ("H", ChannelKind::GroupDm, [owner, x]),
    ] {
        let channel = state
            .wdb
            .create_channel(label, kind, members[0], false)
            .await
            .unwrap();
        for uid in members {
            state
                .wdb
                .add_channel_member(&channel, uid, MemberRole::Member)
                .await
                .unwrap();
        }
        chats.push((label, channel));
    }
    let mut rooms = vec![("voice", voice)];
    rooms.extend(chats);
    rooms.push(("group-gone", "group-gone".to_string()));
    let mut room_ids = Vec::new();
    for (label, channel) in rooms {
        let room = state
            .media_registry
            .create_room(channel.clone(), 10)
            .await
            .unwrap();
        room_ids.push((label, room.room_id));
    }
    (dir, state, owner, admin, room_ids)
}

fn listed_labels(listed: &Value, rooms: &[(&'static str, String)]) -> Vec<&'static str> {
    let mut labels: Vec<&'static str> = listed
        .as_array()
        .expect("room list is an array")
        .iter()
        .map(|row| {
            rooms
                .iter()
                .find(|(_, id)| row["roomId"] == id.as_str())
                .map(|(label, _)| *label)
                .expect("every listed room is one the test created")
        })
        .collect();
    labels.sort();
    labels
}

#[tokio::test]
async fn private_chat_media_rooms_are_left_out_of_the_room_list() {
    let (_dir, state, owner, admin, rooms) = private_media_room_fixture().await;
    let app = create_api_router(state.clone()).with_state(state.clone());

    let (status, listed) = request(
        &app,
        "GET",
        "/media/rooms",
        Some(&token(&state, admin, "access", false)),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "admin list: {listed}");
    assert_eq!(listed_labels(&listed, &rooms), vec!["voice"], "admin list: {listed}");

    let (status, listed) = request(
        &app,
        "GET",
        "/media/rooms",
        Some(&token(&state, owner, "access", false)),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "owner list: {listed}");
    assert_eq!(listed_labels(&listed, &rooms), vec!["H", "voice"], "owner list: {listed}");
}

#[tokio::test]
async fn private_chat_media_room_list_fails_closed() {
    let (dir, state, _owner, admin, rooms) = private_media_room_fixture().await;
    let group_room = &rooms.iter().find(|(label, _)| *label == "G").unwrap().1;
    let group = state
        .media_registry
        .get_room(group_room)
        .await
        .unwrap()
        .channel_id;
    // Channel rows live in the SQLite read model, not the key-value
    // projection. Test-only corruption of G's row in place.
    let read_model = wabidb::engine::locks::ProjectionState::read_model_path(
        &dir.path().join("wabidb"),
    );
    let changed = rusqlite::Connection::open(read_model)
        .unwrap()
        .execute(
            "UPDATE channels SET record = ?1 WHERE key = ?2",
            rusqlite::params![b"corrupt".to_vec(), group.as_bytes()],
        )
        .unwrap();
    assert_eq!(changed, 1, "group G has a channels row");
    assert!(state.wdb.get_channel(&group).await.is_err(), "row now unreadable");

    let app = create_api_router(state.clone()).with_state(state.clone());
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/media/rooms")
                .header(
                    "authorization",
                    format!("Bearer {}", token(&state, admin, "access", false)),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{}", String::from_utf8_lossy(&body));
    assert_eq!(&body[..], b"media rooms could not be checked");
}

/// Question 28: a DM or group media room is closed only from inside the chat,
/// by either person in a DM or by the group's owner in a group. Server rank,
/// the owner's included, adds nothing there; anyone outside gets 404.
#[tokio::test]
async fn private_chat_media_rooms_are_closed_from_inside_the_chat_only() {
    let (_dir, state, owner, admin, mut rooms) = private_media_room_fixture().await;
    let room_of = |rooms: &[(&'static str, String)], label: &str| {
        rooms.iter().find(|(l, _)| *l == label).unwrap().1.clone()
    };
    let group = state
        .media_registry
        .get_room(&room_of(&rooms, "G"))
        .await
        .unwrap()
        .channel_id;
    let group_channel = state.wdb.get_channel(&group).await.unwrap().unwrap();
    let x = group_channel.owner_user_id;
    let y = state
        .wdb
        .list_channel_members(&group)
        .await
        .unwrap()
        .into_iter()
        .map(|m| m.user_id)
        .find(|uid| *uid != x)
        .unwrap();
    // K: a group x owns where the server owner is a plain member.
    let k = state
        .wdb
        .create_channel("K", ChannelKind::GroupDm, x, false)
        .await
        .unwrap();
    for uid in [x, owner] {
        state
            .wdb
            .add_channel_member(&k, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let k_room = state.media_registry.create_room(k, 10).await.unwrap();
    rooms.push(("K", k_room.room_id));

    let app = create_api_router(state.clone()).with_state(state.clone());
    let close = |who: u64, label: &'static str| {
        let app = app.clone();
        let state = state.clone();
        let room = room_of(&rooms, label);
        async move {
            let response = app
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(format!("/media/rooms/{room}/close"))
                        .header(
                            "authorization",
                            format!("Bearer {}", token(&state, who, "access", false)),
                        )
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
            (status, String::from_utf8_lossy(&body).into_owned(), room)
        }
    };
    let closed = |room: String| {
        let state = state.clone();
        async move {
            state.media_registry.get_room(&room).await.unwrap().status
                == wabi_server::media::MediaRoomStatus::Closed
        }
    };

    let before = media_snapshot(&state).await;
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for label in ["G", "D"] {
        let (status, body, room) = close(owner, label).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "owner closed {label}: {body}");
        assert_eq!(body, "room not found");
        assert!(!closed(room).await, "{label} closed");
    }
    for (who, label, name) in [
        (y, "G", "y, not the group owner"),
        (owner, "K", "the owner, a plain member of K"),
        (admin, "voice", "a non-owner admin"),
    ] {
        let (status, body, room) = close(who, label).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{name} closed {label}: {body}");
        assert!(!closed(room).await, "{label} closed");
    }
    assert_eq!(media_snapshot(&state).await, before, "refused close side effects");
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );

    for (who, label, name) in [
        (y, "D", "y, a person in the DM"),
        (x, "G", "x, the group owner"),
        (owner, "H", "the owner, who created H"),
        (owner, "voice", "the owner"),
    ] {
        let (status, body, room) = close(who, label).await;
        assert_eq!(status, StatusCode::OK, "{name} could not close {label}: {body}");
        assert!(closed(room).await, "{label} not closed");
    }
}

/// Question 28: a DM or group call is private, so staff outside it, the owner
/// included, can neither place nor move its media room. To them the room
/// answers 404 exactly like an unknown room id.
#[tokio::test]
async fn private_chat_media_rooms_cannot_be_placed_or_moved_by_staff_outside_them() {
    let (dir, state, owner, admin, rooms) = private_media_room_fixture().await;
    let room_of = |label: &str| rooms.iter().find(|(l, _)| *l == label).unwrap().1.clone();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let node = advertised_livekit_node(&state, &app).await;
    let assign = |who: u64, room: String| {
        let app = app.clone();
        let state = state.clone();
        let node = node.clone();
        async move {
            let response = app
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(format!("/media/rooms/{room}/assign"))
                        .header("content-type", "application/json")
                        .header(
                            "authorization",
                            format!("Bearer {}", token(&state, who, "access", false)),
                        )
                        .body(Body::from(
                            json!({"nodeId":node, "sfuEndpoint":"wss://media.example"})
                                .to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
            (status, String::from_utf8_lossy(&body).into_owned())
        }
    };

    let before = media_snapshot(&state).await;
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, unknown) = assign(owner, "no-such-room".into()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "unknown room: {unknown}");
    for (who, name, label) in [
        (admin, "a non-owner admin", "G"),
        (owner, "the owner", "G"),
        (owner, "the owner", "D"),
        (owner, "the owner", "group-gone"),
    ] {
        let (status, body) = assign(who, room_of(label)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{name} placed {label}: {body}");
        assert_eq!(body, unknown, "{name} on {label} differs from an unknown id");
    }
    assert_eq!(media_snapshot(&state).await, before, "refused assign side effects");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq);

    // Twins: hosting work outside private chats, and inside the owner's own
    // group, is unchanged.
    let (status, body) = assign(admin, room_of("voice")).await;
    assert_eq!(status, StatusCode::OK, "admin placing the voice room: {body}");
    for step in ["place", "repoint"] {
        let (status, body) = assign(owner, room_of("H")).await;
        assert_eq!(status, StatusCode::OK, "owner {step} H's room: {body}");
    }

    // Fail closed: an unreadable chat answers 503 and changes nothing.
    let group = state
        .media_registry
        .get_room(&room_of("G"))
        .await
        .unwrap()
        .channel_id;
    let read_model = wabidb::engine::locks::ProjectionState::read_model_path(
        &dir.path().join("wabidb"),
    );
    let changed = rusqlite::Connection::open(read_model)
        .unwrap()
        .execute(
            "UPDATE channels SET record = ?1 WHERE key = ?2",
            rusqlite::params![b"corrupt".to_vec(), group.as_bytes()],
        )
        .unwrap();
    assert_eq!(changed, 1, "group G has a channels row");
    let before = media_snapshot(&state).await;
    let (status, body) = assign(owner, room_of("G")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(body, "media rooms could not be checked");
    assert_eq!(media_snapshot(&state).await, before, "failed check side effects");
}

/// Question 28: the helper jobs of a DM or group call carry that chat's id.
/// Staff outside the chat, the owner included, neither see those jobs nor
/// cancel or requeue them; an outsider gets the same 404 as for an unknown id.
#[tokio::test]
async fn media_jobs_of_private_chats_are_hidden_from_staff_outside_them() {
    use wabi_server::jobs::{
        ClaimJobRequest, JobKind, JobResultRequest, JobStatus, SubmitJobRequest,
    };
    use wabi_server::nodes::{JoinNodeRequest, NodeCapability, NodeReachability};
    let (_dir, state, owner, admin, rooms) = private_media_room_fixture().await;
    let channel_of = |label: &str| {
        let state = state.clone();
        let room = rooms.iter().find(|(l, _)| *l == label).unwrap().1.clone();
        async move { state.media_registry.get_room(&room).await.unwrap().channel_id }
    };
    let group = channel_of("G").await;
    let voice = channel_of("voice").await;

    let pairing = state
        .node_registry
        .create_pairing_token(
            "job media".into(),
            vec![NodeCapability::MediaRelay],
            std::time::Duration::from_secs(60),
        )
        .await
        .unwrap();
    let node = state
        .node_registry
        .join_with_token(JoinNodeRequest {
            token: pairing.token,
            display_name: "job media".into(),
            public_key: "fixture-key".into(),
            reachability: NodeReachability::OutboundOnly,
            endpoint: Some("https://media.example".into()),
        })
        .await
        .unwrap();
    let node_id = node.node.node_id.clone();
    let media_job = |channel: &str, max_retries: u32| SubmitJobRequest {
        kind: JobKind::MediaRelay,
        payload: json!({"operation":"activate_room", "channelId":channel,
            "assignedNodeId":node_id}),
        max_retries,
    };

    // Dead-letter a G job first, so the claim takes it and nothing else.
    let dead = state.job_queue.submit(media_job(&group, 0)).await;
    let claimed = state
        .job_queue
        .claim_next(
            &state.node_registry,
            ClaimJobRequest {
                node_id: node_id.clone(),
                node_secret: node.node_secret.clone(),
                capabilities: vec![NodeCapability::MediaRelay],
            },
        )
        .await
        .unwrap();
    assert_eq!(claimed.job_id, dead.job_id);
    assert_eq!(claimed.payload["channelId"], group.as_str(), "the helper gets the chat id");
    let failed = state
        .job_queue
        .report_result(
            &state.node_registry,
            &dead.job_id,
            JobResultRequest {
                node_id: node_id.clone(),
                node_secret: node.node_secret.clone(),
                success: false,
                result_payload: None,
                error_message: Some("relay down".into()),
            },
        )
        .await
        .unwrap();
    assert_eq!(failed.status, JobStatus::DeadLettered);
    let pending = state.job_queue.submit(media_job(&group, 3)).await;
    let voice_job = state.job_queue.submit(media_job(&voice, 3)).await;

    let status_of = |job_id: String| {
        let state = state.clone();
        async move {
            state
                .job_queue
                .list_jobs(None)
                .await
                .into_iter()
                .find(|j| j.job_id == job_id)
                .unwrap()
                .status
        }
    };
    let app = create_api_router(state.clone()).with_state(state.clone());
    let listed_ids = |listed: &Value| -> Vec<String> {
        listed
            .as_array()
            .expect("job list is an array")
            .iter()
            .map(|j| j["jobId"].as_str().unwrap().to_string())
            .collect()
    };

    for (who, name) in [(admin, "admin"), (owner, "owner")] {
        let bearer = token(&state, who, "access", false);
        let (status, listed) = request(&app, "GET", "/jobs", Some(&bearer), Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{name} list: {listed}");
        let ids = listed_ids(&listed);
        assert!(!ids.contains(&pending.job_id), "{name} sees a G job: {listed}");
        assert!(!ids.contains(&dead.job_id), "{name} sees a G job: {listed}");
        assert!(ids.contains(&voice_job.job_id), "{name} list: {listed}");

        let (status, body) = request(
            &app,
            "POST",
            &format!("/jobs/{}/cancel", pending.job_id),
            Some(&bearer),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{name} cancelled a G job: {body}");
        assert_eq!(status_of(pending.job_id.clone()).await, JobStatus::Pending);

        let (status, dlq) = request(
            &app,
            "GET",
            "/admin/jobs/dead-lettered",
            Some(&bearer),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{name} dead-letter list: {dlq}");
        assert!(
            !dlq.to_string().contains(group.as_str()),
            "{name} sees G's id in the dead-letter list: {dlq}"
        );
        assert!(!dlq.to_string().contains(&dead.job_id), "{name}: {dlq}");

        let (status, body) = request(
            &app,
            "POST",
            &format!("/admin/jobs/{}/requeue", dead.job_id),
            Some(&bearer),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{name} requeued a G job: {body}");
        assert_eq!(body["error"], "job not found", "{name}: {body}");
        assert_eq!(status_of(dead.job_id.clone()).await, JobStatus::DeadLettered);
    }

    // Twin: the voice channel's job stays visible and cancellable.
    let admin_token = token(&state, admin, "access", false);
    let (status, body) = request(
        &app,
        "POST",
        &format!("/jobs/{}/cancel", voice_job.job_id),
        Some(&admin_token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "admin cancel voice job: {body}");
    assert_eq!(status_of(voice_job.job_id.clone()).await, JobStatus::Cancelled);

    // Twin: once the admin is in G, G's jobs are theirs to see again.
    state
        .wdb
        .add_channel_member(&group, admin, MemberRole::Member)
        .await
        .unwrap();
    let (_, listed) = request(&app, "GET", "/jobs", Some(&admin_token), Value::Null).await;
    let ids = listed_ids(&listed);
    assert!(ids.contains(&pending.job_id) && ids.contains(&dead.job_id), "{listed}");
    let (_, dlq) = request(
        &app,
        "GET",
        "/admin/jobs/dead-lettered",
        Some(&admin_token),
        Value::Null,
    )
    .await;
    assert!(dlq.to_string().contains(group.as_str()), "{dlq}");
}
