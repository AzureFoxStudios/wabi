//! The owner's count of waiting Project Assistant work: totals only, for the
//! owner only. All keys are fixtures.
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

fn jwt(state: &AppState, uid: u64) -> String {
    token(state, uid, false)
}

fn token(state: &AppState, uid: u64, is_guest: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    let token = jsonwebtoken::encode(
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
    .unwrap();
    format!("Bearer {token}")
}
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
            jwt_secret: "bots-paused-queue-test-only".into(),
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

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    credential: &str,
    body: Value,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", credential)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))),
    )
}

async fn fixture() -> (
    tempfile::TempDir,
    Arc<AppState>,
    Router,
    String,
    String,
    u64,
    u64,
    String,
) {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    state
        .set_addon_enabled("project-workers", true)
        .await
        .unwrap();
    let human = state.wdb.create_user("human", None, "hash").await.unwrap();
    let bot = state.wdb.create_user("worker", None, "hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let channel = state
        .wdb
        .create_channel("Project", ChannelKind::Planning, human, false)
        .await
        .unwrap();
    for uid in [human, bot] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let h = jwt(&state, human);
    (
        dir,
        state,
        app,
        h,
        format!("Bot {token}"),
        human,
        bot,
        channel,
    )
}
async fn start(app: &Router, channel: &str, human: &str, bot: u64, mode: &str) -> Value {
    let (s,r) = request(app, Method::POST, &format!("/projects/{channel}/runs"), human, json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":mode,"prompt":"A bounded test","providerConsent":true})).await;
    assert_eq!(s, StatusCode::OK, "{r}");
    r
}



const PATH: &str = "/admin/bots-paused/waiting";

#[tokio::test]
async fn the_owner_alone_counts_waiting_work_and_sees_totals_only() {
    let (_dir, state, app, member, key_a, member_id, bot_a, first) = fixture().await;
    let owner = state.wdb.create_user("owner", None, "hash").await.unwrap();
    let admin = state.wdb.create_user("admin", None, "hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    state.wdb.ingest_event("rbac", "assign_role", &json!({
        "userId": admin, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": owner,
    })).await.unwrap();
    let bot_b = state.wdb.create_user("worker-b", None, "hash").await.unwrap();
    let (key_b, _) = state.bot_registry.create(bot_b).await.unwrap();
    let key_b = format!("Bot {key_b}");
    let mut projects = vec![first];
    for name in ["Second", "Third"] {
        let channel = state.wdb.create_channel(name, ChannelKind::Planning, member_id, false).await.unwrap();
        for uid in [member_id, bot_a, bot_b] {
            state.wdb.add_channel_member(&channel, uid, MemberRole::Member).await.unwrap();
        }
        projects.push(channel);
    }
    let owner_key = jwt(&state, owner);
    let count = || request(&app, Method::GET, PATH, &owner_key, Value::Null);
    let (status, empty) = count().await;
    assert_eq!(status, StatusCode::OK, "{empty}");
    assert_eq!((&empty["queued"], &empty["oldestQueuedAtMicros"]), (&json!(0), &Value::Null));

    let control = |channel: String, run: Value, action: &'static str| {
        let (app, member) = (app.clone(), member.clone());
        async move {
            let (status, reply) = request(&app, Method::POST,
                &format!("/projects/{channel}/runs/{}/control", run["runId"].as_str().unwrap()), &member,
                json!({ "expectedRevision": run["revision"], "action": action })).await;
            assert_eq!(status, StatusCode::OK, "{action}: {reply}");
        }
    };
    let busy = start(&app, &projects[1], &member, bot_b, "chat").await;
    let (status, reply) = request(&app, Method::POST,
        &format!("/projects/{}/runs/{}/claim", projects[1], busy["runId"].as_str().unwrap()), &key_b,
        json!({ "expectedRevision": busy["revision"], "provider": "test", "model": "test" })).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let oldest = start(&app, &projects[0], &member, bot_a, "chat").await;
    let cancelled_later = start(&app, &projects[0], &member, bot_a, "chat").await;
    start(&app, &projects[1], &member, bot_b, "chat").await;
    let held = start(&app, &projects[0], &member, bot_a, "chat").await;
    control(projects[0].clone(), held, "pause").await;
    start(&app, &projects[2], &member, bot_a, "chat").await;

    let (status, waiting) = count().await;
    assert_eq!(status, StatusCode::OK, "{waiting}");
    assert_eq!(waiting, json!({
        "queued": 4, "projects": 3, "blockedQueued": 1, "blockedProjects": 1, "running": 1,
        "cannotStart": 0, "oldestQueuedAtMicros": oldest["createdAtMicros"], "botsPaused": false,
    }));

    for who in [jwt(&state, admin), member.clone(), key_a.clone()] {
        let (status, reply) = request(&app, Method::GET, PATH, &who, Value::Null).await;
        assert!(matches!(status, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED), "{status} {reply}");
        assert!(reply.get("queued").is_none());
    }

    control(projects[0].clone(), cancelled_later, "cancel").await;
    assert_eq!(count().await.1["queued"], 3);

    let (status, reply) = request(&app, Method::DELETE, &format!("/channels/{}", projects[2]), &owner_key, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let (_, waiting) = count().await;
    assert_eq!((&waiting["queued"], &waiting["projects"]), (&json!(2), &json!(2)), "{waiting}");

    // A bot whose key the owner switched off cannot start what waits for it,
    // and neither can one that was taken out of the Project.
    state.bot_registry.disable(bot_a).await.unwrap();
    let (_, waiting) = count().await;
    assert_eq!((&waiting["queued"], &waiting["cannotStart"]), (&json!(1), &json!(1)), "{waiting}");
    state.wdb.remove_channel_member(&projects[1], bot_b).await.unwrap();
    let (_, waiting) = count().await;
    assert_eq!((&waiting["queued"], &waiting["cannotStart"], &waiting["running"]), (&json!(0), &json!(2), &json!(1)), "{waiting}");

    // Nor one that the owner lets only read there.
    state.wdb.add_channel_member(&projects[1], bot_b, MemberRole::Member).await.unwrap();
    assert_eq!(count().await.1["queued"], 1);
    state.wdb.mute_user(&projects[1], owner, bot_b, i64::MAX).await.unwrap();
    assert_eq!(count().await.1["queued"], 0);
    state.wdb.unmute_user(&projects[1], owner, bot_b).await.unwrap();

    // Nor can a request for a computer that was removed, or one whose member left.
    let other = state.wdb.create_user("leaver", None, "hash").await.unwrap();
    state.wdb.add_channel_member(&projects[1], other, MemberRole::Member).await.unwrap();
    let computer = uuid::Uuid::new_v4().to_string();
    let (status, reply) = request(&app, Method::POST, &format!("/projects/{}/workers", projects[1]), &key_b,
        json!({ "workerId": computer, "name": "Computer", "harness": "api_worker", "provider": "test", "model": "test" })).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let (status, reply) = request(&app, Method::POST, &format!("/projects/{}/runs", projects[1]), &member,
        json!({ "operationId": uuid::Uuid::new_v4(), "botUserId": bot_b, "mode": "chat", "prompt": "There", "providerConsent": true, "workerId": computer })).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    start(&app, &projects[1], &jwt(&state, other), bot_b, "chat").await;
    let (_, waiting) = count().await;
    assert_eq!((&waiting["queued"], &waiting["cannotStart"]), (&json!(3), &json!(1)), "{waiting}");
    let (status, reply) = request(&app, Method::DELETE, &format!("/projects/{}/workers/{computer}", projects[1]), &key_b, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    state.wdb.remove_channel_member(&projects[1], other).await.unwrap();
    let (_, waiting) = count().await;
    assert_eq!((&waiting["queued"], &waiting["cannotStart"]), (&json!(1), &json!(3)), "{waiting}");
}
