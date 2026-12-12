//! The operator door's request timeout is fixed in code (owner's answer 44:
//! the build must not leave the owner without a working recovery path). It is
//! 30 seconds whatever `WABI_HTTP_TIMEOUT_SECS` says, so that setting, which
//! still governs the main listener's `/api`, cannot make status, reset-owner
//! or revoke-all fail on the door. A command cut off at 30 seconds answers 408
//! in plain words.
//!
//! This file runs in its own process: the environment it sets cannot leak
//! into other tests.
use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Request, StatusCode},
    routing::get,
    Router,
};
use serde_json::Value;
use std::{
    net::SocketAddr,
    path::Path,
    sync::{Arc, Once},
    time::Duration,
};
use tower::ServiceExt;
use wabi_server::{
    app_router::{build_operator_router, operator_door_timeout, operator_door_timeout_middleware},
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

/// 38 characters, so the weak-secret warning is not what this file tests.
const SECRET: &str = "isolated-operator-door-timeout-secret!";
const TIMEOUT_TEXT: &str = "The operator command did not finish within 30 seconds. Check the server log before trying again; part of it may already have been done.";

/// Before any AppState is built: the main listener's timeout set to 0, and an
/// operator secret, as an install that tried to shorten its timeouts would.
fn environment() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        assert_eq!(SECRET.len(), 38);
        std::env::set_var("WABI_HTTP_TIMEOUT_SECS", "0");
        std::env::set_var("WABI_OPERATOR_SECRET", SECRET);
    });
}

fn config(root: &Path) -> ServerConfig {
    assert!(std::env::var_os("WABIDB_ROOT_KEY").is_none());
    environment();
    std::fs::create_dir_all(root.join("uploads")).unwrap();
    let data = root.join("data");
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: data.to_string_lossy().into(),
        uploads_dir: root.join("uploads").to_string_lossy().into(),
        jwt_secret: "isolated-operator-door-timeout-key".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "operator-door-timeout-fixture".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: data.join("blacklist.txt").to_string_lossy().into(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig::default(),
    }
}

async fn call(app: &Router, method: &str, path: &str, body: &str) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json")
        .header("x-operator-secret", SECRET)
        .body(Body::from(body.to_string()))
        .unwrap();
    request
        .extensions_mut()
        .insert(ConnectInfo("127.0.0.1:33001".parse::<SocketAddr>().unwrap()));
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[test]
fn operator_door_timeout_is_thirty_seconds_whatever_the_http_timeout_setting() {
    environment();
    assert_eq!(std::env::var("WABI_HTTP_TIMEOUT_SECS").as_deref(), Ok("0"));
    assert_eq!(operator_door_timeout(), Duration::from_secs(30));
}

#[tokio::test(start_paused = true)]
async fn door_middleware_cuts_off_at_thirty_seconds_in_plain_words() {
    environment();
    let app = Router::new()
        .route("/slow", get(|| async {
            tokio::time::sleep(Duration::from_secs(31)).await;
            "done"
        }))
        .route("/quick", get(|| async {
            tokio::time::sleep(Duration::from_secs(29)).await;
            "done"
        }))
        .layer(axum::middleware::from_fn(operator_door_timeout_middleware));

    let (status, body) = call(&app, "GET", "/slow", "").await;
    assert_eq!(status, StatusCode::REQUEST_TIMEOUT, "{body}");
    assert_eq!(body["error"], TIMEOUT_TEXT);

    let request = Request::get("/quick").body(Body::empty()).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(&bytes[..], b"done");
}

/// With `WABI_HTTP_TIMEOUT_SECS=0` the documented commands still work on the
/// door: status, reset-owner and revoke-all answer 200 and the owner changes.
#[tokio::test]
async fn door_commands_work_with_http_timeout_zero() {
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(root.path())).await.unwrap());
    let owner = state.wdb.create_user("timeout_owner", None, "generated-fixture-hash").await.unwrap();
    let other = state.wdb.create_user("timeout_other", None, "generated-fixture-hash").await.unwrap();
    state.claim_ownership(owner as i64, "timeout_owner").await.unwrap();
    let door = build_operator_router(state.clone());

    let (status, answer) = call(&door, "GET", "/api/operator/status", "").await;
    assert_eq!(status, StatusCode::OK, "status on the door: {answer}");
    let reset = format!(r#"{{"userId":{other}}}"#);
    let (status, answer) = call(&door, "POST", "/api/operator/reset-owner", &reset).await;
    assert_eq!(status, StatusCode::OK, "reset-owner on the door: {answer}");
    assert_eq!(*state.owner_user_id.read().await, Some(other as i64), "the owner changed");
    let (status, answer) = call(&door, "POST", "/api/operator/revoke-all", "").await;
    assert_eq!(status, StatusCode::OK, "revoke-all on the door: {answer}");
}
