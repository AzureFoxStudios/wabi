//! Members' Project Assistant requests while bots are paused: they wait, they
//! can be cancelled, and everyone who can open the list is told why. All keys
//! are fixtures.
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
use wabi_server::auth_extractor::BOTS_PAUSED_MESSAGE;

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

async fn enroll(app: &Router, channel: &str, bot: &str, id: &str) -> Value {
    let (status, worker)=request(app,Method::POST,&format!("/projects/{channel}/workers"),bot,json!({"workerId":id,"name":"Test computer","harness":"api_worker","provider":"test","model":"test"})).await;
    assert_eq!(status, StatusCode::OK, "{worker}");
    worker
}


fn pause(dir: &tempfile::TempDir, paused: bool) {
    std::fs::write(
        dir.path().join("admin_policies.json"),
        json!({ "bots_paused": { "paused": paused } }).to_string(),
    )
    .unwrap();
}

async fn runs(app: &Router, channel: &str, who: &str) -> (StatusCode, Value) {
    request(app, Method::GET, &format!("/projects/{channel}/runs"), who, Value::Null).await
}

async fn act(app: &Router, channel: &str, run: &Value, verb: &str, who: &str, body: Value) -> (StatusCode, Value) {
    let path = format!("/projects/{channel}/runs/{}/{verb}", run["runId"].as_str().unwrap());
    request(app, Method::POST, &path, who, body).await
}

#[tokio::test]
async fn the_list_says_bots_are_paused_and_requests_wait_and_can_be_cancelled() {
    let (dir, state, app, member, bot_key, _, bot, channel) = fixture().await;
    let (status, list) = runs(&app, &channel, &member).await;
    assert_eq!((status, &list["botsPaused"]), (StatusCode::OK, &json!(false)), "{list}");
    let before = start(&app, &channel, &member, bot, "chat").await;

    pause(&dir, true);
    let (status, list) = runs(&app, &channel, &member).await;
    assert_eq!((status, &list["botsPaused"]), (StatusCode::OK, &json!(true)), "{list}");
    let waiting = start(&app, &channel, &member, bot, "chat").await;
    assert_eq!(waiting["status"], "queued");
    assert_eq!(waiting["checkpoint"], before["checkpoint"], "the stored text does not change");
    let (status, cancelled) = act(&app, &channel, &waiting, "control", &member,
        json!({ "expectedRevision": waiting["revision"], "action": "cancel" })).await;
    assert_eq!((status, &cancelled["status"]), (StatusCode::OK, &json!("cancelled")), "{cancelled}");

    // Any registered member who takes part may still cancel, as at any time.
    let other = state.wdb.create_user("colleague", None, "hash").await.unwrap();
    state.wdb.add_channel_member(&channel, other, MemberRole::Member).await.unwrap();
    let theirs = start(&app, &channel, &jwt(&state, other), bot, "chat").await;
    let (status, reply) = act(&app, &channel, &theirs, "control", &member,
        json!({ "expectedRevision": theirs["revision"], "action": "cancel" })).await;
    assert_eq!(status, StatusCode::OK, "{reply}");

    let (status, reply) = runs(&app, &channel, &bot_key).await;
    assert_eq!((status, &reply["error"]), (StatusCode::FORBIDDEN, &json!(BOTS_PAUSED_MESSAGE)));

    std::fs::remove_file(dir.path().join("admin_policies.json")).unwrap();
    std::fs::create_dir(dir.path().join("admin_policies.json")).unwrap();
    let (status, list) = runs(&app, &channel, &member).await;
    assert_eq!((status, &list["botsPaused"]), (StatusCode::OK, &json!(true)), "unreadable: {list}");
}

/// A computer cannot report while bots are paused. A request for it waits like
/// any other; it is not refused because the computer has gone quiet.
#[tokio::test]
async fn a_request_for_one_computer_waits_too_though_no_computer_can_report() {
    let (dir, state, app, member, bot_key, _, bot, channel) = fixture().await;
    let id = uuid::Uuid::new_v4().to_string();
    enroll(&app, &channel, &bot_key, &id).await;
    let mut quiet = state.wdb.project_worker(&channel, &id).unwrap().unwrap();
    quiet.last_seen_micros -= 3_600_000_000;
    state.wdb.save_project_worker(&quiet, bot).await.unwrap();
    let body = || json!({ "operationId": uuid::Uuid::new_v4(), "botUserId": bot, "mode": "chat", "prompt": "For that computer", "providerConsent": true, "workerId": id });
    let path = format!("/projects/{channel}/runs");
    let (status, reply) = request(&app, Method::POST, &path, &member, body()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "running, a quiet computer is refused as before: {reply}");

    pause(&dir, true);
    let (status, run) = request(&app, Method::POST, &path, &member, body()).await;
    assert_eq!((status, &run["status"]), (StatusCode::OK, &json!("queued")), "{run}");
    let mut unknown = body();
    unknown["workerId"] = json!(uuid::Uuid::new_v4());
    assert_eq!(request(&app, Method::POST, &path, &member, unknown).await.0, StatusCode::BAD_REQUEST);

    pause(&dir, false);
    let (status, reply) = request(&app, Method::POST, &format!("/projects/{channel}/workers/{id}/heartbeat"), &bot_key, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let (status, reply) = act(&app, &channel, &run, "claim", &bot_key,
        json!({ "expectedRevision": run["revision"], "workerId": id, "provider": "test", "model": "test" })).await;
    assert_eq!((status, &reply["status"]), (StatusCode::OK, &json!("running")), "{reply}");
}

/// The rule the screens and documents rest on: a run left running across a
/// pause keeps its Project's queue waiting until a member acts.
#[tokio::test]
async fn a_run_left_running_blocks_its_project_until_a_member_acts() {
    let (dir, _state, app, member, bot_key, _, bot, channel) = fixture().await;
    let claim = |run: &Value| json!({ "expectedRevision": run["revision"], "provider": "test", "model": "test" });
    let first = start(&app, &channel, &member, bot, "chat").await;
    let (status, first) = act(&app, &channel, &first, "claim", &bot_key, claim(&first)).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    pause(&dir, true);
    let second = start(&app, &channel, &member, bot, "chat").await;
    pause(&dir, false);
    assert_eq!(act(&app, &channel, &second, "claim", &bot_key, claim(&second)).await.0, StatusCode::CONFLICT);
    let (status, reply) = act(&app, &channel, &first, "control", &member,
        json!({ "expectedRevision": first["revision"], "action": "cancel" })).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let (status, reply) = act(&app, &channel, &second, "claim", &bot_key, claim(&second)).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
}
