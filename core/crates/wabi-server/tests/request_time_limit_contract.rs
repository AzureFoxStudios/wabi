//! In a file of its own, because it shortens the time limit for the whole process.
use axum::{body::Body, http::Request};
use futures::StreamExt;
use std::time::Duration;
use tower::ServiceExt;
use wabi_server::app_router::build_app_router;

#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

/// The time limit on the answer does not reach the task that works on it: a body
/// that never ends has to end by itself, or it stays for as long as its sender likes.
/// A live backup waits for every request that is still there.
#[tokio::test(flavor = "multi_thread")]
async fn an_unfinished_sign_in_request_does_not_stay_for_ever() {
    std::env::set_var("WABI_HTTP_TIMEOUT_SECS", "1");
    let dir = tempfile::tempdir().unwrap();
    let state = private_chat_server::open_state(dir.path()).await;
    let app = build_app_router(state.clone());
    let body = Body::from_stream(futures::stream::once(async { Ok::<_, std::io::Error>("{") }).chain(futures::stream::pending()));
    let mut request = Request::post("/api/auth/login").header("content-type", "application/json").body(body).unwrap();
    request.extensions_mut().insert(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 3001))));
    let slow = tokio::spawn(app.oneshot(request));
    tokio::time::sleep(Duration::from_millis(200)).await;
    let quiet = tokio::time::timeout(Duration::from_secs(5), state.instance_operations.quiesce()).await;
    assert!(quiet.is_ok(), "the request is still there");
    drop(quiet);
    let _ = slow.await;
}
