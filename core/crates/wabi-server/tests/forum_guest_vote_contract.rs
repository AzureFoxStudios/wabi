//! Question 6 (owner, 2026-12-10): guests cannot vote on forum posts. A
//! guest's vote is refused with 403 and not counted; members still vote.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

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

/// Owner's answer K4: the vote of an AI account waits until one vote per account
/// exists. The bot still reads the votes of people.
#[tokio::test]
async fn a_bot_vote_is_refused_and_not_counted() {
    let w = guardrail_world::world().await;
    let forum = w.room("Forum", ChannelKind::Forum, &[w.owner, w.milo]).await;
    let bot = w.bot("ai", &[&forum]).await;
    let thread = w.state.wdb.create_forum_thread(&forum, "Words", w.milo, Some("T"), None, None).await.unwrap();
    let posts = format!("/forum/{forum}/threads/{thread}/posts");
    let vote = format!("{posts}/{thread}/vote");
    for direction in ["up", "down"] {
        let (status, why) = w.call(Method::POST, &vote, &bot.key, json!({"direction": direction})).await;
        assert!(status == 403 && why.to_string().contains("AI accounts cannot vote"), "{status} {why}");
    }
    let counted = |answer: Value| (answer["posts"][0]["votes_up"].clone(), answer["posts"][0]["votes_down"].clone());
    let (status, seen) = w.call(Method::GET, &posts, &bot.key, json!({})).await;
    assert_eq!((status, counted(seen)), (200, (json!(0), json!(0))));
    assert_eq!(w.call(Method::POST, &vote, &w.person(w.milo), json!({"direction": "up"})).await.1["votes_up"], 1);
    // A path the bot made up leaves nothing in the owner's log.
    assert_eq!(w.call(Method::POST, "/forum/ANYTEXT/threads/X/posts/Y/vote", &bot.key, json!({"direction": "up"})).await.0, 404);
    assert!(w.log(bot.id).await.is_empty());
}
