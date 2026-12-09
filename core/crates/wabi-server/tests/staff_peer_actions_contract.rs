//! The owner's `staff_peer_actions` switch ("Admins can act on other
//! admins"): any admin reads it, only the owner changes it, turning it on
//! needs a password step-up minted in the last 120 seconds, the stored value
//! is built by the server, and a missing, unreadable or malformed value reads
//! as off. All accounts, tokens and files are fixtures.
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

const PATH: &str = "/admin/policies/staff_peer_actions";

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "staff-peer-actions-contract-only".into(),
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
    serde_json::from_slice::<Value>(&bytes).unwrap()["staff_peer_actions"].clone()
}

#[tokio::test]
async fn reader_reads_off_for_missing_corrupt_and_malformed_files() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    assert!(!state.admin_peer_actions_granted().await, "missing file is off");
    let path = tmp.path().join("admin_policies.json");
    for body in [
        "not-json".to_string(),
        "[]".to_string(),
        json!({"staff_peer_actions": {"adminsOnAdmins": "true"}}).to_string(),
        json!({"staff_peer_actions": {"adminsOnAdmins": 1}}).to_string(),
        json!({"staff_peer_actions": true}).to_string(),
        json!({"staff_peer_actions": {}}).to_string(),
        json!({"other": 1}).to_string(),
    ] {
        std::fs::write(&path, &body).unwrap();
        assert!(!state.admin_peer_actions_granted().await, "{body} must read as off");
    }
    std::fs::write(&path, json!({"staff_peer_actions": {"adminsOnAdmins": false}}).to_string())
        .unwrap();
    assert!(!state.admin_peer_actions_granted().await);
    std::fs::write(&path, json!({"staff_peer_actions": {"adminsOnAdmins": true}}).to_string())
        .unwrap();
    assert!(state.admin_peer_actions_granted().await);
}

#[tokio::test]
async fn get_returns_off_default_to_any_admin() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (_owner, _admin_a, admin_b, member) = seed(&state).await;
    let (status, body) =
        request(&app, "GET", PATH, &token(&state, admin_b, "b-get", false), None, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["config"]["adminsOnAdmins"], json!(false));
    let (status, _) =
        request(&app, "GET", PATH, &token(&state, member, "m-get", false), None, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(policy_bytes(tmp.path()).is_none(), "a read writes nothing");
}

#[tokio::test]
async fn non_owner_admin_cannot_change_switch_and_file_is_byte_identical() {
    for preexisting in [false, true] {
        let tmp = tempfile::TempDir::new().unwrap();
        if preexisting {
            std::fs::write(
                tmp.path().join("admin_policies.json"),
                json!({"translator_assist": {"communityTranslatorUrl": "", "label": ""}}).to_string(),
            )
            .unwrap();
        }
        let state = server(tmp.path()).await;
        let app = app(&state);
        let (_owner, admin_a, _admin_b, _member) = seed(&state).await;
        let bearer = token(&state, admin_a, "a-access", false);
        let stepup = token(&state, admin_a, "a-stepup", true);
        let before = policy_bytes(tmp.path());
        for (body, with_stepup) in [
            (json!({}), false),
            (json!({"adminsOnAdmins": true}), true),
            (json!({"adminsOnAdmins": false}), false),
        ] {
            let (status, reply) = request(
                &app,
                "POST",
                PATH,
                &bearer,
                with_stepup.then_some(stepup.as_str()),
                Some(body.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{body} -> {reply}");
            assert_eq!(policy_bytes(tmp.path()), before, "{body} wrote the file");
        }
        let (status, _) =
            request(&app, "POST", PATH, &bearer, Some(&stepup), Some(json!("garbage"))).await;
        assert!(status.is_client_error(), "garbage body -> {status}");
        assert_eq!(policy_bytes(tmp.path()), before);
        assert!(!state.admin_peer_actions_granted().await);
    }
}

#[tokio::test]
async fn owner_turning_on_needs_fresh_stepup() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, _admin_a, _admin_b, _member) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    let on = json!({"adminsOnAdmins": true});

    let (status, _) = request(&app, "POST", PATH, &bearer, None, Some(on.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "no step-up header");
    assert!(policy_bytes(tmp.path()).is_none());

    let (status, _) = request(&app, "POST", PATH, &bearer, Some(&bearer), Some(on.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "access token is not a step-up");
    assert!(policy_bytes(tmp.path()).is_none());

    let stale = token_at(&state, owner, "o-stale", true, chrono::Utc::now().timestamp() - 300);
    let (status, reply) = request(&app, "POST", PATH, &bearer, Some(&stale), Some(on.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "stale step-up: {reply}");
    assert!(policy_bytes(tmp.path()).is_none());
    assert!(!state.admin_peer_actions_granted().await);

    let fresh = token(&state, owner, "o-fresh", true);
    let (status, reply) = request(&app, "POST", PATH, &bearer, Some(&fresh), Some(on)).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(reply["config"]["adminsOnAdmins"], json!(true));
    assert!(state.admin_peer_actions_granted().await);
}

#[tokio::test]
async fn owner_turning_off_needs_no_stepup() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, _admin_a, admin_b, _member) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    let fresh = token(&state, owner, "o-fresh", true);
    let (status, _) =
        request(&app, "POST", PATH, &bearer, Some(&fresh), Some(json!({"adminsOnAdmins": true})))
            .await;
    assert_eq!(status, StatusCode::OK);
    assert!(state.admin_peer_actions_granted().await);

    let (status, reply) =
        request(&app, "POST", PATH, &bearer, None, Some(json!({"adminsOnAdmins": true}))).await;
    assert_eq!(status, StatusCode::OK, "saving ON while ON needs no step-up: {reply}");
    assert!(state.admin_peer_actions_granted().await);

    let (status, reply) =
        request(&app, "POST", PATH, &bearer, None, Some(json!({"adminsOnAdmins": false}))).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert!(!state.admin_peer_actions_granted().await);
    let (status, body) =
        request(&app, "GET", PATH, &token(&state, admin_b, "b-get", false), None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["config"]["adminsOnAdmins"], json!(false));
}

#[tokio::test]
async fn stored_value_is_built_by_the_server() {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, _admin_a, _admin_b, _member) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    let fresh = token(&state, owner, "o-fresh", true);
    for body in [
        json!({"adminsOnAdmins": true, "changedBy": 999}),
        json!({}),
        json!({"adminsOnAdmins": "true"}),
    ] {
        let (status, _) = request(&app, "POST", PATH, &bearer, Some(&fresh), Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(policy_bytes(tmp.path()).is_none(), "{body} wrote the file");
    }
    let (status, _) =
        request(&app, "POST", PATH, &bearer, Some(&fresh), Some(json!({"adminsOnAdmins": true})))
            .await;
    assert_eq!(status, StatusCode::OK);
    let value = stored(tmp.path());
    assert_eq!(value["adminsOnAdmins"], json!(true));
    assert_eq!(value["changedBy"], json!(owner));
    chrono::DateTime::parse_from_rfc3339(value["changedAt"].as_str().unwrap()).unwrap();
}

#[tokio::test]
async fn corrupt_file_save_is_503_and_unchanged() {
    let tmp = tempfile::TempDir::new().unwrap();
    std::fs::write(tmp.path().join("admin_policies.json"), "not-json").unwrap();
    let state = server(tmp.path()).await;
    let app = app(&state);
    let (owner, _admin_a, _admin_b, _member) = seed(&state).await;
    let bearer = token(&state, owner, "o-access", false);
    let (status, _) =
        request(&app, "POST", PATH, &bearer, None, Some(json!({"adminsOnAdmins": false}))).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(policy_bytes(tmp.path()).as_deref(), Some(&b"not-json"[..]));
    assert!(!state.admin_peer_actions_granted().await);
}
