//! Ten sign-ups and five guests an hour from one address: the address is the
//! visitor's, also behind the operator's own proxy, and nobody can choose it.
use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{net::SocketAddr, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

/// The proxy on the same machine is trusted, as docs/NETWORKING.md says to set it.
const PROXY: &str = "127.0.0.1:4000";
/// Somebody who reaches the server directly.
const DIRECT: &str = "192.0.2.77:4000";

async fn server() -> (tempfile::TempDir, Arc<AppState>, Router) {
    static PROXIES: std::sync::Once = std::sync::Once::new();
    PROXIES.call_once(|| std::env::set_var("WABI_TRUSTED_PROXIES", "127.0.0.1/32"));
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let state = Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "joining-limits-fixture".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "fixture".into(),
            is_primary: true,
            server_role: ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: path.join("blacklist.txt").to_string_lossy().into_owned(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: LoreAddonConfig::default(),
        })
        .await
        .unwrap(),
    );
    let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap() as i64;
    state.claim_ownership(owner, "owner").await.unwrap();
    std::fs::write(path.join("admin_policies.json"), r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#).unwrap();
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    (dir, state, app)
}

async fn post(app: &Router, peer: &str, forwarded_for: Option<&str>, path: &str, body: Value) -> (StatusCode, String) {
    let mut request = Request::post(path)
        .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
        .header("content-type", "application/json");
    if let Some(value) = forwarded_for {
        request = request.header("x-forwarded-for", value);
    }
    let answer = app.clone().oneshot(request.body(Body::from(body.to_string())).unwrap()).await.unwrap();
    let status = answer.status();
    let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

async fn guest(app: &Router, peer: &str, forwarded_for: Option<&str>, name: &str) -> StatusCode {
    post(app, peer, forwarded_for, "/auth/guest", json!({"username": name})).await.0
}

#[tokio::test]
async fn guests_of_one_home_do_not_use_up_the_places_of_everybody_behind_the_proxy() {
    let (_dir, _state, app) = server().await;
    for n in 0..5 {
        assert_eq!(guest(&app, PROXY, Some("198.51.100.1"), &format!("first-{n}")).await, StatusCode::OK);
    }
    assert_eq!(guest(&app, PROXY, Some("198.51.100.1"), "first-6").await, StatusCode::FORBIDDEN);
    assert_eq!(guest(&app, PROXY, Some("198.51.100.2"), "second").await, StatusCode::OK, "another home");
    // What a visitor writes in front of the proxy's own entry buys nothing.
    assert_eq!(guest(&app, PROXY, Some("203.0.113.9, 198.51.100.1"), "first-7").await, StatusCode::FORBIDDEN);
    // One home has a whole /64 of IPv6 addresses.
    for n in 1..=5 {
        assert_eq!(guest(&app, PROXY, Some(&format!("2001:db8:1:1::{n}")), &format!("six-{n}")).await, StatusCode::OK);
    }
    assert_eq!(guest(&app, PROXY, Some("2001:db8:1:1:ffff::1"), "six-6").await, StatusCode::FORBIDDEN);
    assert_eq!(guest(&app, PROXY, Some("2001:db8:1:2::1"), "six-other").await, StatusCode::OK);
}

#[tokio::test]
async fn somebody_without_a_proxy_cannot_choose_an_address() {
    let (_dir, _state, app) = server().await;
    for n in 0..5 {
        assert_eq!(guest(&app, DIRECT, Some(&format!("198.51.100.{n}")), &format!("direct-{n}")).await, StatusCode::OK);
    }
    assert_eq!(guest(&app, DIRECT, Some("198.51.100.99"), "direct-6").await, StatusCode::FORBIDDEN);
    assert_eq!(guest(&app, PROXY, Some("198.51.100.1"), "behind-the-proxy").await, StatusCode::OK);
}

#[tokio::test]
async fn sign_ups_are_counted_for_each_home_behind_the_proxy() {
    let (_dir, state, app) = server().await;
    let sign_up = |peer: &'static str, from: &'static str, name: &'static str| {
        let app = app.clone();
        async move { post(&app, peer, Some(from), "/auth/register", json!({"username": name, "password": "a-long-made-up-password"})).await }
    };
    // Nine sign-ups of this home are taken as done: each one costs a slow password hash.
    let now = chrono::Utc::now().timestamp();
    assert_eq!(sign_up(PROXY, "198.51.100.1", "home-one").await.0, StatusCode::OK);
    {
        let mut counted = state.registration_rate_limiter.write().await;
        assert_eq!(counted.len(), 1);
        for (count, _) in counted.values_mut() {
            assert_eq!(*count, 1);
            *count = 10;
        }
    }
    let (status, told) = sign_up(PROXY, "198.51.100.1", "home-one-again").await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(told.contains("Too many registration attempts"), "{told}");
    let (status, told) = sign_up(PROXY, "198.51.100.2", "home-two").await;
    assert_eq!(status, StatusCode::OK, "{told}");
    // Directly, the address that counts is the one of the connection.
    assert_eq!(sign_up(DIRECT, "198.51.100.3", "direct").await.0, StatusCode::OK);
    let counted = state.registration_rate_limiter.read().await;
    let mut homes: Vec<_> = counted.iter().map(|(home, (count, since))| (home.clone(), *count, *since >= now)).collect();
    homes.sort();
    assert_eq!(homes, [("192.0.2.77".into(), 1, true), ("198.51.100.1".into(), 11, true), ("198.51.100.2".into(), 1, true)]);
}
