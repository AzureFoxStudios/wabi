//! Owner decision, question 8: helper machines and their addresses are shown
//! to registered members only, not to guests or bots. The agent's choice for 8
//! lets guests keep what they need to join a voice channel. An anonymous
//! caller is covered by neither, and a bot has no media use for a helper
//! address (it gets no relay password and no LiveKit token).
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use std::{path::Path, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    nodes::{JoinNodeRequest, NodeCapability, NodeHeartbeatRequest, NodeReachability},
    state::AppState,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

const LAN_ADDRESS: &str = "192.0.2.77";
const SFU_ADDRESS: &str = "sfu-helper-contract.example";

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "media-helper-address-contract-only".into(),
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

fn account_token(state: &AppState, user_id: u64, is_guest: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: user_id.to_string(),
            username: format!("user-{user_id}"),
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

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    authorization: Option<&str>,
    body: Option<serde_json::Value>,
) -> (StatusCode, String) {
    let mut request = Request::builder().method(method).uri(path);
    if let Some(authorization) = authorization {
        request = request.header("authorization", authorization);
    }
    let request = match body {
        Some(body) => request
            .header("content-type", "application/json")
            .body(Body::from(body.to_string())),
        None => request.body(Body::empty()),
    }
    .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

/// An online media helper. With `advertise`, it also advertises a LiveKit
/// SFU endpoint through the node API.
async fn online_media_helper(state: &Arc<AppState>, app: &Router, advertise: bool) -> String {
    let pairing = state
        .node_registry
        .create_pairing_token(
            "media helper".into(),
            vec![NodeCapability::MediaRelay],
            std::time::Duration::from_secs(60),
        )
        .await
        .unwrap();
    let node = state
        .node_registry
        .join_with_token(JoinNodeRequest {
            token: pairing.token,
            display_name: "media helper".into(),
            public_key: "fixture-key".into(),
            reachability: NodeReachability::OutboundOnly,
            endpoint: None,
        })
        .await
        .unwrap();
    state
        .node_registry
        .record_heartbeat(
            &node.node.node_id,
            &node.node_secret,
            NodeHeartbeatRequest {
                lan_reachable_at: Some(format!("http://{LAN_ADDRESS}:7880")),
                ..NodeHeartbeatRequest::default()
            },
        )
        .await
        .unwrap();
    if advertise {
        let request = Request::post(format!("/nodes/{}/media-advertisement", node.node.node_id))
            .header("x-wabi-node-secret", &node.node_secret)
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({"provider": "livekit",
                    "sfuEndpoint": format!("wss://{SFU_ADDRESS}"),
                    "acceptingNewRooms": true})
                .to_string(),
            ))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(request).await.unwrap().status(),
            StatusCode::OK
        );
    }
    node.node.node_id
}

#[tokio::test]
async fn media_runtime_names_the_livekit_helper_only_to_signed_in_people() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let member = state
        .wdb
        .create_user("member", None, "registered-hash")
        .await
        .unwrap();
    let guest = state.wdb.create_user("guest", None, "").await.unwrap();
    let bot = state
        .wdb
        .create_user("runtime_bot", None, "dummy-bot-hash")
        .await
        .unwrap();
    let (bot_opaque, _) = state.bot_registry.create(bot).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let helper_id = online_media_helper(&state, &app, true).await;

    let bot_credential = format!("Bot {bot_opaque}");
    for (who, credential) in [("anonymous", None), ("bot", Some(bot_credential.as_str()))] {
        let (status, body) = call(&app, "GET", "/media/runtime", credential, None).await;
        assert_eq!(status, StatusCode::OK, "{who}: {body}");
        let runtime: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(runtime["media"]["livekit"]["configured"], true, "{who}: {body}");
        assert!(runtime["media"]["livekit"]["url"].is_null(), "{who}: {body}");
        assert!(!body.contains(SFU_ADDRESS), "{who} leaked helper: {body}");
        assert!(!body.contains(&helper_id), "{who} leaked helper: {body}");
    }

    // Twins: a registered member and a guest still get the helper URL.
    for (who, uid, is_guest) in [("member", member, false), ("guest", guest, true)] {
        let credential = format!("Bearer {}", account_token(&state, uid, is_guest));
        let (status, body) = call(&app, "GET", "/media/runtime", Some(&credential), None).await;
        assert_eq!(status, StatusCode::OK, "{who}: {body}");
        let runtime: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            runtime["media"]["livekit"]["url"],
            format!("wss://{SFU_ADDRESS}"),
            "{who}: {body}"
        );
    }
}

#[tokio::test]
async fn media_room_routes_refuse_bots_and_keep_members_and_guests() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state
        .wdb
        .create_user("owner", None, "registered-hash")
        .await
        .unwrap();
    let member = state
        .wdb
        .create_user("member", None, "registered-hash")
        .await
        .unwrap();
    let guest = state.wdb.create_user("guest", None, "").await.unwrap();
    let bot = state
        .wdb
        .create_user("room_bot", None, "dummy-bot-hash")
        .await
        .unwrap();
    let (bot_opaque, _) = state.bot_registry.create(bot).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let helper_id = online_media_helper(&state, &app, false).await;

    let voice = state
        .wdb
        .create_channel("voice", ChannelKind::Voice, owner, false)
        .await
        .unwrap();
    for uid in [member, guest, bot] {
        // For the bot this is what the owner's channel grant does.
        state
            .wdb
            .add_channel_member(&voice, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let group = "group-media-helper";
    state
        .wdb
        .create_group(group, "bot group", member, &[member, bot])
        .await
        .unwrap();

    let member_credential = format!("Bearer {}", account_token(&state, member, false));
    let guest_credential = format!("Bearer {}", account_token(&state, guest, true));
    let bot_credential = format!("Bot {bot_opaque}");

    // A member opens both rooms, so the bot's reads find a real, assigned room.
    let mut rooms = Vec::new();
    for channel in [voice.as_str(), group] {
        let (status, body) = call(
            &app,
            "POST",
            "/media/rooms",
            Some(&member_credential),
            Some(serde_json::json!({"channelId": channel, "maxParticipants": 4})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "member create {channel}: {body}");
        assert!(body.contains(LAN_ADDRESS), "member create {channel}: {body}");
        let room: serde_json::Value = serde_json::from_str(&body).unwrap();
        rooms.push((
            channel.to_string(),
            room["room"]["roomId"].as_str().unwrap().to_string(),
        ));
    }

    for (channel, room_id) in &rooms {
        let reads = [
            ("POST", "/media/rooms".to_string(), Some(serde_json::json!({"channelId": channel, "maxParticipants": 4}))),
            ("GET", format!("/media/rooms/{room_id}"), None),
            ("GET", format!("/media/rooms/by-channel/{channel}"), None),
            ("GET", format!("/media/rooms/{room_id}/endpoint"), None),
        ];
        for (method, path, body) in reads.iter().cloned() {
            let (status, text) = call(&app, method, &path, Some(&bot_credential), body).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "bot {method} {path}: {text}");
            assert!(!text.contains(LAN_ADDRESS), "bot {method} {path} leaked: {text}");
            assert!(!text.contains(&helper_id), "bot {method} {path} leaked: {text}");
        }
    }

    // Twins: a registered member, and a guest in the voice channel, still
    // reach the room on all four routes.
    for (who, credential, allowed) in [
        ("member", &member_credential, &rooms[..]),
        ("guest", &guest_credential, &rooms[..1]),
    ] {
        for (channel, room_id) in allowed {
            let reads = [
                ("POST", "/media/rooms".to_string(), Some(serde_json::json!({"channelId": channel, "maxParticipants": 4}))),
                ("GET", format!("/media/rooms/{room_id}"), None),
                ("GET", format!("/media/rooms/by-channel/{channel}"), None),
                ("GET", format!("/media/rooms/{room_id}/endpoint"), None),
            ];
            for (method, path, body) in reads.iter().cloned() {
                let (status, text) = call(&app, method, &path, Some(credential), body).await;
                assert_eq!(status, StatusCode::OK, "{who} {method} {path}: {text}");
            }
        }
    }
}

/// Question 16 (agent's choice, reversible): a guest gets a media room, and
/// its helper's address, for a text, Forum or Announcement channel exactly as
/// for a voice channel: only while that guest can open the channel. A guest
/// gets none for a channel they are not in, a channel whose role gate they
/// fail, a channel they are banned from while still a member, a group they
/// are not in, or a channel they were removed from.
#[tokio::test]
async fn guest_media_rooms_follow_channel_access_for_every_channel_kind() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state
        .wdb
        .create_user("owner", None, "registered-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state
        .wdb
        .create_user("member", None, "registered-hash")
        .await
        .unwrap();
    // A plain guest account: empty password hash, guest token.
    let guest = state.wdb.create_user("guest", None, "").await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let helper_id = online_media_helper(&state, &app, false).await;

    let owner_credential = format!("Bearer {}", account_token(&state, owner, false));
    let member_credential = format!("Bearer {}", account_token(&state, member, false));
    let guest_credential = format!("Bearer {}", account_token(&state, guest, true));

    let mut channels = Vec::new();
    for (name, kind, with_guest) in [
        ("text-in", ChannelKind::Text, true),
        ("forum-in", ChannelKind::Forum, true),
        ("announce-in", ChannelKind::Announcement, true),
        ("text-out", ChannelKind::Text, false),
        ("text-gated", ChannelKind::Text, true),
        ("text-banned", ChannelKind::Text, true),
    ] {
        let channel = state
            .wdb
            .create_channel(name, kind, owner, false)
            .await
            .unwrap();
        let mut uids = vec![member];
        if with_guest {
            uids.push(guest);
        }
        for uid in uids {
            state
                .wdb
                .add_channel_member(&channel, uid, MemberRole::Member)
                .await
                .unwrap();
        }
        channels.push(channel);
    }
    let [text_in, forum_in, announce_in, text_out, text_gated, text_banned] = &channels[..] else {
        unreachable!()
    };
    let (status, body) = call(
        &app,
        "PUT",
        &format!("/server-center/channel-gates/{text_gated}"),
        Some(&owner_credential),
        Some(serde_json::json!({"minRole": "member"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "gate: {body}");
    let group = "group-g16";
    state
        .wdb
        .create_group(group, "guest-free group", member, &[member, owner])
        .await
        .unwrap();

    // The member opens a room in every channel and the group.
    let mut rooms = std::collections::HashMap::new();
    for channel in channels.iter().map(String::as_str).chain([group]) {
        let (status, body) = call(
            &app,
            "POST",
            "/media/rooms",
            Some(&member_credential),
            Some(serde_json::json!({"channelId": channel, "maxParticipants": 4})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "member create {channel}: {body}");
        let room: serde_json::Value = serde_json::from_str(&body).unwrap();
        rooms.insert(
            channel.to_string(),
            room["room"]["roomId"].as_str().unwrap().to_string(),
        );
    }
    let routes = |channel: &str| {
        let room_id = &rooms[channel];
        [
            (
                "POST",
                "/media/rooms".to_string(),
                Some(serde_json::json!({"channelId": channel, "maxParticipants": 4})),
            ),
            ("GET", format!("/media/rooms/{room_id}"), None),
            ("GET", format!("/media/rooms/by-channel/{channel}"), None),
            ("GET", format!("/media/rooms/{room_id}/endpoint"), None),
        ]
    };
    let no_leak = |who: &str, method: &str, path: &str, text: &str| {
        assert!(!text.contains(LAN_ADDRESS), "{who} {method} {path} leaked: {text}");
        assert!(!text.contains(&helper_id), "{who} {method} {path} leaked: {text}");
    };

    // (1) Twins: a guest in a text, Forum or Announcement channel reaches the
    // room on all four routes, as in a voice channel.
    for channel in [text_in, forum_in, announce_in] {
        for (method, path, body) in routes(channel) {
            let (status, text) = call(&app, method, &path, Some(&guest_credential), body).await;
            assert_eq!(status, StatusCode::OK, "guest {method} {path}: {text}");
            if method == "POST" {
                assert!(text.contains(LAN_ADDRESS), "guest create {channel}: {text}");
            }
        }
    }

    // (2) A channel the guest is not in, and (3) one whose role gate the
    // guest fails: refused on every route, with no helper address.
    for channel in [text_out, text_gated] {
        for (method, path, body) in routes(channel) {
            let (status, text) = call(&app, method, &path, Some(&guest_credential), body).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "guest {method} {path}: {text}");
            no_leak("guest", method, &path, &text);
        }
    }
    let gated_room = format!("/media/rooms/{}", rooms[text_gated.as_str()]);
    let (status, text) = call(&app, "GET", &gated_room, Some(&member_credential), None).await;
    assert_eq!(status, StatusCode::OK, "the gate keeps members: {text}");

    // (3b) A channel the guest is banned from but still a member of: refused
    // on every route, with no helper address. text_in is the twin without a
    // ban and answers 200 above.
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(text_banned, guest as i64, "safety ban", None)
        .await
        .unwrap();
    assert!(
        wabi_server::channel_access::is_member(&state, guest as i64, text_banned)
            .await
            .unwrap(),
        "the ban leaves the guest a member"
    );
    for (method, path, body) in routes(text_banned) {
        let (status, text) = call(&app, method, &path, Some(&guest_credential), body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "banned guest {method} {path}: {text}");
        no_leak("banned guest", method, &path, &text);
    }
    let banned_room = format!("/media/rooms/{}", rooms[text_banned.as_str()]);
    let (status, text) = call(&app, "GET", &banned_room, Some(&member_credential), None).await;
    assert_eq!(status, StatusCode::OK, "the ban keeps the member: {text}");

    // (4) A group the guest is not in: its room reads like an unknown id; the
    // channel-addressed routes refuse.
    let unknown = call(&app, "GET", "/media/rooms/no-such-room", Some(&guest_credential), None).await;
    assert_eq!(unknown.0, StatusCode::NOT_FOUND, "{}", unknown.1);
    for (method, path, body) in routes(group) {
        let (status, text) = call(&app, method, &path, Some(&guest_credential), body).await;
        if path.contains(&rooms[group]) {
            assert_eq!((status, text.clone()), unknown, "guest {method} {path}");
        } else {
            assert_eq!(status, StatusCode::FORBIDDEN, "guest {method} {path}: {text}");
        }
        no_leak("guest", method, &path, &text);
    }

    // (5) Removed from text_in, the guest loses its room at once.
    state
        .wdb
        .remove_channel_member(text_in, guest)
        .await
        .unwrap();
    let text_in_room = &rooms[text_in.as_str()];
    for (method, path, body) in routes(text_in) {
        if !path.contains(text_in_room) {
            continue; // GET room and GET endpoint, the routes addressed by room id
        }
        let (status, text) = call(&app, method, &path, Some(&guest_credential), body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "removed guest {method} {path}: {text}");
        no_leak("removed guest", method, &path, &text);
    }

    // (6) The member still reaches the room the guest is not in.
    for (method, path, body) in routes(text_out) {
        let (status, text) = call(&app, method, &path, Some(&member_credential), body).await;
        assert_eq!(status, StatusCode::OK, "member {method} {path}: {text}");
    }
}
