//! Owner decision, question 8: helper machines and their LAN addresses are
//! shown to registered members only, not to guests or bots.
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
use wabidb::engine::wabi_store::WabiStore;

const LAN_ADDRESS: &str = "192.0.2.5";

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "lan-access-contract-only".into(),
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

async fn get(app: &Router, path: &str, authorization: &str) -> (StatusCode, String) {
    let response = app
        .clone()
        .oneshot(
            Request::get(path)
                .header("authorization", authorization)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

async fn online_lan_helper(state: &AppState) -> String {
    let pairing = state
        .node_registry
        .create_pairing_token(
            "lan helper".into(),
            vec![NodeCapability::MediaRelay],
            std::time::Duration::from_secs(60),
        )
        .await
        .unwrap();
    let node = state
        .node_registry
        .join_with_token(JoinNodeRequest {
            token: pairing.token,
            display_name: "lan helper".into(),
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
                lan_reachable_at: Some(format!("http://{LAN_ADDRESS}:8080")),
                ..NodeHeartbeatRequest::default()
            },
        )
        .await
        .unwrap();
    node.node.node_id
}

#[tokio::test]
async fn lan_helper_list_and_route_are_for_registered_members_only() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let member = state
        .wdb
        .create_user("member", None, "registered-hash")
        .await
        .unwrap();
    let guest = state
        .wdb
        .create_user("guest", None, "guest-hash")
        .await
        .unwrap();
    let bot = state
        .wdb
        .create_user("lan_bot", None, "dummy-bot-hash")
        .await
        .unwrap();
    let (bot_opaque, _) = state.bot_registry.create(bot).await.unwrap();
    let helper_id = online_lan_helper(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());

    let discover = "/lan/discover";
    let route = "/lan/route?capability=blob_download&resource_id=blob-1";

    let refused = [
        ("guest", format!("Bearer {}", account_token(&state, guest, true))),
        ("bot", format!("Bot {bot_opaque}")),
    ];
    for (who, credential) in &refused {
        let (status, body) = get(&app, discover, credential).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who} discover: {body}");
        assert!(!body.contains(LAN_ADDRESS), "{who} discover leaked: {body}");
        assert!(!body.contains(&helper_id), "{who} discover leaked: {body}");
        let (status, body) = get(&app, route, credential).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who} route: {body}");
        assert!(!body.contains(LAN_ADDRESS), "{who} route leaked: {body}");
    }

    // Twin: a registered member still sees the helper and gets a route token.
    let member_credential = format!("Bearer {}", account_token(&state, member, false));
    let (status, body) = get(&app, discover, &member_credential).await;
    assert_eq!(status, StatusCode::OK, "member discover: {body}");
    assert!(body.contains(LAN_ADDRESS), "member discover: {body}");
    let (status, body) = get(&app, route, &member_credential).await;
    assert_eq!(status, StatusCode::OK, "member route: {body}");
    assert!(body.contains(LAN_ADDRESS), "member route: {body}");
}

/// Like `online_lan_helper`, but paired with the given powers and name.
async fn online_lan_helper_with(
    state: &AppState,
    name: &str,
    capabilities: Vec<NodeCapability>,
    lan_address: &str,
) -> String {
    let pairing = state
        .node_registry
        .create_pairing_token(name.into(), capabilities, std::time::Duration::from_secs(60))
        .await
        .unwrap();
    let node = state
        .node_registry
        .join_with_token(JoinNodeRequest {
            token: pairing.token,
            display_name: name.into(),
            public_key: format!("fixture-key-{name}"),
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
                lan_reachable_at: Some(format!("http://{lan_address}:8080")),
                ..NodeHeartbeatRequest::default()
            },
        )
        .await
        .unwrap();
    node.node.node_id
}

/// Review of the plan for question 12: a same-network route for a media room
/// is only given to a helper that has the call (media relay) power, so a
/// worker-only helper cannot be named for calls. Other kinds are unchanged.
#[tokio::test]
async fn a_media_room_route_is_only_given_to_a_call_helper() {
    const WORKER_ADDRESS: &str = "192.0.2.7";
    const CALL_ADDRESS: &str = "192.0.2.9";
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let member = state
        .wdb
        .create_user("member", None, "registered-hash")
        .await
        .unwrap();
    let worker_id = online_lan_helper_with(
        &state,
        "worker helper",
        vec![NodeCapability::CpuWorker],
        WORKER_ADDRESS,
    )
    .await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let credential = format!("Bearer {}", account_token(&state, member, false));
    let media = "/lan/route?capability=media_room&resource_id=room-1";
    let blob = "/lan/route?capability=blob_download&resource_id=blob-1";

    let (status, body) = get(&app, media, &credential).await;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "worker-only helper named for a media room: {body}"
    );
    assert!(!body.contains(&worker_id), "media room named worker: {body}");
    assert!(!body.contains(WORKER_ADDRESS), "media room named worker: {body}");

    // Pins today: other kinds still pick the worker-only helper.
    let (status, body) = get(&app, blob, &credential).await;
    assert_eq!(status, StatusCode::OK, "blob route: {body}");
    assert!(body.contains(&worker_id), "blob route: {body}");

    let call_id = online_lan_helper_with(
        &state,
        "call helper",
        vec![NodeCapability::MediaRelay],
        CALL_ADDRESS,
    )
    .await;
    let (status, body) = get(&app, media, &credential).await;
    assert_eq!(status, StatusCode::OK, "media room with call helper: {body}");
    assert!(body.contains(&call_id), "media room route: {body}");
    assert!(body.contains(CALL_ADDRESS), "media room route: {body}");
    assert!(!body.contains(&worker_id), "media room named worker: {body}");
}
