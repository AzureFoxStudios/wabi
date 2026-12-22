//! Question 6 (owner, 2026-12-10): guests cannot vote on forum posts. A
//! guest's vote is refused with 403 and not counted; members still vote.
use std::{path::Path, sync::Arc};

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

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "forum-guest-vote-test-only".into(),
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

fn jwt(state: &AppState, uid: u64, is_guest: bool) -> String {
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

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Value) {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = res.status();
    let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn guest_forum_vote_is_refused_and_not_counted() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let member = state
        .wdb
        .create_user("member", None, "registered-test-hash")
        .await
        .unwrap();
    let guest = state
        .wdb
        .create_user("guest", None, "guest-test-hash")
        .await
        .unwrap();
    let ch = state
        .wdb
        .create_channel("forum", ChannelKind::Forum, member, false)
        .await
        .unwrap();
    for uid in [member, guest] {
        state
            .wdb
            .add_channel_member(&ch, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let thread = state
        .wdb
        .create_forum_thread(&ch, "body", member, Some("title"), None, Some("General"))
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/forum/{ch}/threads/{thread}/posts/{thread}/vote");
    let seq = state.wdb.engine().projection_state().applied_commit_seq();

    let (status, value) = request(
        &app,
        Method::POST,
        &path,
        &jwt(&state, guest, true),
        json!({"direction": "up"}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a guest voted: {value}");
    assert_eq!(value["error"], "Guests cannot vote on forum posts", "{value}");
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused guest vote must write nothing"
    );
    let post = state
        .wdb
        .get_forum_post(&ch, &thread, &thread)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(post.votes_up, 0);

    // Twin: the registered member's vote counts.
    let (status, value) = request(
        &app,
        Method::POST,
        &path,
        &jwt(&state, member, false),
        json!({"direction": "up"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let post = state
        .wdb
        .get_forum_post(&ch, &thread, &thread)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(post.votes_up, 1);
}
