//! The owner's `bots_paused` switch ("Pause all bots"): admins read it, only
//! the owner changes it, pausing needs no password, resuming needs a password
//! step-up minted in the last 120 seconds. Nothing saved means bots run; a
//! settings file that cannot be read, or a malformed value, means they are
//! paused. All accounts, tokens and files are fixtures.
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

const PATH: &str = "/admin/policies/bots_paused";

fn config(path: &Path) -> ServerConfig {
    ServerConfig {
    host: "127.0.0.1".into(),
    port: 0,
    data_dir: path.to_string_lossy().into_owned(),
    uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
    jwt_secret: "bots-paused-policy-contract-only".into(),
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
}
}

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(AppState::new(config(path)).await.unwrap())
}

/// Owner, two RBAC admins and a member.
async fn seed(state: &AppState) -> (u64, u64, u64, u64) {
    let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
    let admin_a = state.wdb.create_user("admin-a", None, "registered-test-hash").await.unwrap();
    let admin_b = state.wdb.create_user("admin-b", None, "registered-test-hash").await.unwrap();
    let member = state.wdb.create_user("member", None, "registered-test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    for admin in [admin_a, admin_b] {
        state
            .wdb
            .ingest_event(
                "rbac",
                "assign_role",
                &json!({
                    "userId": admin, "workspaceId": "default-workspace",
                    "role": "Admin", "assignedBy": owner,
                }),
            )
            .await
            .unwrap();
    }
    (owner, admin_a, admin_b, member)
}

fn app(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone()).with_state(state.clone())
}

/// A signed token with a known `jti` and an explicit `iat`.
fn token_at(state: &AppState, uid: u64, jti: &str, stepup: bool, iat: i64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: false,
            exp: now + 3600,
            iat,
            jti: jti.to_string(),
            stepup,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

/// A signed token issued a little in the past.
fn token(state: &AppState, uid: u64, jti: &str, stepup: bool) -> String {
    token_at(state, uid, jti, stepup, chrono::Utc::now().timestamp() - 10)
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    bearer: &str,
    stepup: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {bearer}"));
    if let Some(stepup) = stepup {
        req = req.header("x-stepup-token", stepup);
    }
    let response = app
        .clone()
        .oneshot(
            req.body(Body::from(body.map(|v| v.to_string()).unwrap_or_default()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({"body": String::from_utf8_lossy(&bytes)}));
    (status, value)
}

fn policy_bytes(dir: &Path) -> Option<Vec<u8>> {
    std::fs::read(dir.join("admin_policies.json")).ok()
}

fn stored(dir: &Path) -> Value {
    let bytes = policy_bytes(dir).expect("policy file exists");
    serde_json::from_slice::<Value>(&bytes).unwrap()["bots_paused"].clone()
}

fn paused(value: bool) -> Option<Value> {
    Some(json!({ "paused": value }))
}

#[tokio::test]
async fn bots_run_until_the_owner_pauses_and_an_unreadable_file_pauses_them() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let path = tmp.path().join("admin_policies.json");
    assert!(!state.bots_paused().await, "no file: bots run");
    for (body, expected) in [
        ("{}", false),
        (r#"{"other": 1}"#, false),
        (r#"{"bots_paused": {"paused": false}}"#, false),
        (r#"{"bots_paused": {"paused": true}}"#, true),
        (r#"{"bots_paused": {"paused": "no"}}"#, true),
        (r#"{"bots_paused": {}}"#, true),
        (r#"{"bots_paused": null}"#, true),
        (r#"{"bots_paused": 5}"#, true),
        ("[]", true),
        ("not json", true),
        ("", true),
    ] {
        std::fs::write(&path, body).unwrap();
        assert_eq!(state.bots_paused().await, expected, "{body:?}");
    }
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(state.bots_paused().await, "a file that cannot be read pauses bots");
    std::fs::remove_dir(&path).unwrap();
    assert!(!state.bots_paused().await, "repaired: bots run again");
}

#[tokio::test]
async fn admins_read_the_switch_and_only_the_owner_presses_it() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (_owner, admin, _other, member) = seed(&state).await;
    let bearer = token(&state, admin, "a-access", false);
    let stepup = token(&state, admin, "a-stepup", true);

    let (status, body) = request(&app, "GET", PATH, &bearer, None, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["config"], json!({ "paused": false }));

    for body in [paused(true), paused(false), Some(json!("garbage"))] {
        let (status, reply) = request(&app, "POST", PATH, &bearer, Some(&stepup), body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{reply}");
        assert_eq!(reply["error"], "Only the server owner can change this setting");
    }
    let (status, _) =
        request(&app, "POST", PATH, &token(&state, member, "m", false), None, paused(true)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(policy_bytes(tmp.path()).is_none(), "nothing is stored");
    assert!(!state.bots_paused().await);
}

#[tokio::test]
async fn an_admin_cannot_resume_what_the_owner_paused() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, admin, _other, _member) = seed(&state).await;
    let (status, _) =
        request(&app, "POST", PATH, &token(&state, owner, "o", false), None, paused(true)).await;
    assert_eq!(status, StatusCode::OK);
    let before = policy_bytes(tmp.path());
    let (status, _) = request(
        &app, "POST", PATH, &token(&state, admin, "a", false),
        Some(&token(&state, admin, "a-stepup", true)), paused(false),
    ).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(policy_bytes(tmp.path()), before);
    assert!(state.bots_paused().await);
}

#[tokio::test]
async fn pausing_needs_no_password_and_resuming_needs_a_fresh_one() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, admin, _other, _member) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);

    let (status, reply) = request(&app, "POST", PATH, &bearer, None, paused(true)).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let value = stored(tmp.path());
    assert_eq!(value["paused"], json!(true));
    assert_eq!(value["changedBy"], json!(owner));
    chrono::DateTime::parse_from_rfc3339(value["changedAt"].as_str().unwrap()).unwrap();
    assert!(state.bots_paused().await);

    let stale = token_at(&state, owner, "o-stale", true, chrono::Utc::now().timestamp() - 200);
    let other = token(&state, admin, "a-fresh", true);
    for stepup in [None, Some(&bearer), Some(&stale), Some(&other)] {
        let (status, reply) =
            request(&app, "POST", PATH, &bearer, stepup.map(String::as_str), paused(false)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{reply}");
        assert_eq!(reply["error"], "Confirm your password again to resume bots");
        assert!(state.bots_paused().await);
        assert_eq!(stored(tmp.path()), value, "a refused resume writes nothing");
    }

    let fresh = token(&state, owner, "o-fresh", true);
    let (status, reply) = request(&app, "POST", PATH, &bearer, Some(&fresh), paused(false)).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert!(!state.bots_paused().await);
}

#[tokio::test]
async fn a_malformed_stored_value_counts_as_paused_for_the_password_too() {
    let tmp = tempfile::TempDir::new().unwrap();
    std::fs::write(tmp.path().join("admin_policies.json"), r#"{"bots_paused": {"paused": "no"}}"#).unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, ..) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    let (status, _) = request(&app, "POST", PATH, &bearer, None, paused(false)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let fresh = token(&state, owner, "o-fresh", true);
    let (status, _) = request(&app, "POST", PATH, &bearer, Some(&fresh), paused(false)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!state.bots_paused().await);
}

#[tokio::test]
async fn only_an_exact_body_is_accepted() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, ..) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    for body in [json!({"paused": "yes"}), json!({"paused": true, "x": 1}), json!({})] {
        let (status, reply) = request(&app, "POST", PATH, &bearer, None, Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body} -> {reply}");
        assert!(policy_bytes(tmp.path()).is_none(), "{body} wrote the file");
    }
}

#[tokio::test]
async fn the_owner_cannot_resume_over_a_file_that_cannot_be_read() {
    let tmp = tempfile::TempDir::new().unwrap();
    std::fs::create_dir(tmp.path().join("admin_policies.json")).unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, ..) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    let fresh = token(&state, owner, "o-fresh", true);
    let (status, reply) = request(&app, "POST", PATH, &bearer, Some(&fresh), paused(false)).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{reply}");
    assert!(state.bots_paused().await);
}

#[tokio::test]
async fn a_pause_survives_a_restart() {
    let tmp = tempfile::TempDir::new().unwrap();
    {
        let state = server(tmp.path()).await;
        let (owner, ..) = seed(&state).await;
        let (status, _) =
            request(&app(&state), "POST", PATH, &token(&state, owner, "o", false), None, paused(true)).await;
        assert_eq!(status, StatusCode::OK);
        drop(state);
    }
    // The engine lets go of its directory a moment after the last owner drops.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let state = loop {
        match AppState::new(config(tmp.path())).await {
            Ok(state) => break state,
            Err(error) if std::time::Instant::now() >= deadline => panic!("reopen: {error:#}"),
            Err(_) => tokio::time::sleep(std::time::Duration::from_millis(20)).await,
        }
    };
    assert!(state.bots_paused().await);
}

/// Ownership is asked again once the body is there, so an owner who hands the
/// server over in the meantime no longer presses this switch.
#[tokio::test]
async fn a_former_owner_cannot_pause_with_a_request_opened_earlier() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, admin, ..) = seed(&state).await;
    let (sender, receiver) = tokio::sync::mpsc::channel::<Result<Vec<u8>, std::io::Error>>(2);
    let body = Body::from_stream(futures::stream::unfold(receiver, |mut receiver| async move {
        receiver.recv().await.map(|item| (item, receiver))
    }));
    let request = Request::post(PATH)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {}", token(&state, owner, "o", false)))
        .body(body)
        .unwrap();
    let press = tokio::spawn(app.oneshot(request));
    sender.send(Ok(br#"{"paused":"#.to_vec())).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    *state.owner_user_id.write().await = Some(admin as i64);
    sender.send(Ok(b"true}".to_vec())).await.unwrap();
    drop(sender);
    assert_eq!(press.await.unwrap().unwrap().status(), StatusCode::FORBIDDEN);
    assert!(!state.bots_paused().await);
}
