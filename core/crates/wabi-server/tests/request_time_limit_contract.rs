//! In a file of its own, because it shortens the time limit for the whole process.
use axum::{
    body::{to_bytes, Body, Bytes},
    http::{Request, StatusCode},
    Router,
};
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

/// An upload that brings `part` every `pause`, for ever.
fn arriving(part: usize, pause: Duration) -> impl futures::Stream<Item = std::io::Result<Bytes>> {
    futures::stream::unfold((), move |()| async move {
        tokio::time::sleep(pause).await;
        Some((Ok(Bytes::from(vec![7u8; part])), ()))
    })
}

async fn send(app: &Router, token: &str, path: &str, kind: &str, body: Body) -> (StatusCode, String) {
    let mut request = Request::post(path)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", kind)
        .body(body)
        .unwrap();
    request.extensions_mut().insert(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 3001))));
    let answer = tokio::time::timeout(Duration::from_secs(20), app.clone().oneshot(request)).await.expect("no answer in 20 seconds").unwrap();
    let status = answer.status();
    (status, String::from_utf8_lossy(&to_bytes(answer.into_body(), 65536).await.unwrap()).into_owned())
}

const STORE: &str = "/api/blobs/upload?originalName=film.bin";

/// A large file on a slow line is no request that hangs: the limit is on how little
/// arrives, not on how long the whole takes.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_may_take_longer_than_the_time_limit_while_it_arrives() {
    std::env::set_var("WABI_HTTP_TIMEOUT_SECS", "1");
    let w = private_chat_server::Server::start().await;
    let app = build_app_router(w.state.clone());
    let slow = || arriving(128 * 1024, Duration::from_millis(200)).take(15);

    let (status, answer) = send(&app, &w.token(w.anna), STORE, "application/octet-stream", Body::from_stream(slow())).await;
    assert_eq!(status, StatusCode::OK, "{answer}");

    let picture = b"--edge\r\ncontent-disposition: form-data; name=\"file\"; filename=\"a.png\"\r\ncontent-type: image/png\r\n\r\n\x89PNG\r\n\x1a\n";
    let once = |bytes: &'static [u8]| futures::stream::once(async move { Ok(Bytes::from_static(bytes)) });
    let form = once(picture).chain(slow()).chain(once(b"\r\n--edge--\r\n"));
    let (status, answer) = send(&app, &w.token(w.owner), "/api/upload", "multipart/form-data; boundary=edge", Body::from_stream(form)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
}

// GOOD TEST. Caught: an upload that ran out of time was sometimes answered 400 instead of 408.
//   Fixed in e803f56ed.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_stops_or_only_trickles_does_not_stay() {
    std::env::set_var("WABI_HTTP_TIMEOUT_SECS", "1");
    let w = private_chat_server::Server::start().await;
    let app = build_app_router(w.state.clone());
    let stops = arriving(400 * 1024, Duration::from_millis(100)).take(4).chain(futures::stream::pending());
    let trickles = arriving(1024, Duration::from_millis(50));
    for body in [Body::from_stream(stops), Body::from_stream(trickles)] {
        let began = std::time::Instant::now();
        let (status, answer) = send(&app, &w.token(w.anna), STORE, "application/octet-stream", body).await;
        assert_eq!(status, StatusCode::REQUEST_TIMEOUT, "{answer}");
        assert!(began.elapsed() < Duration::from_secs(4), "it stayed for {:?}", began.elapsed());
    }
    // The time ends for the answer and for the file in the same moment. Whoever is first, it is the same answer.
    for _ in 0..4 {
        let token = w.token(w.anna);
        let stopped = (0..12).map(|_| send(&app, &token, STORE, "application/octet-stream", Body::from_stream(arriving(1024, Duration::from_millis(1)).take(1).chain(futures::stream::pending()))));
        for (status, answer) in futures::future::join_all(stopped).await {
            assert_eq!(status, StatusCode::REQUEST_TIMEOUT, "{answer}");
        }
    }
    let quiet = tokio::time::timeout(Duration::from_secs(5), w.state.instance_operations.quiesce()).await;
    assert!(quiet.is_ok(), "an upload is still there");
    assert!(w.state.blob_registry.list_blobs().await.is_empty());
}

/// A sign-in lasts 15 minutes. A large file on a slow line outlasts it, and must not
/// be refused when its last byte is there.
#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_that_runs_out_does_not_end_a_file_on_its_way() {
    std::env::set_var("WABI_HTTP_TIMEOUT_SECS", "1");
    let w = private_chat_server::Server::start().await;
    let app = build_app_router(w.state.clone());
    let now = chrono::Utc::now().timestamp();
    let claims = serde_json::json!({ "sub": w.anna.to_string(), "username": "anna", "is_guest": false, "exp": now - 58,
        "iat": now - 900, "jti": "runs-out", "stepup": false, "token_type": "access" });
    let key = jsonwebtoken::EncodingKey::from_secret(w.state.config.jwt_secret.as_bytes());
    let token = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &key).unwrap();
    let file = arriving(128 * 1024, Duration::from_millis(200)).take(20);
    let (status, answer) = send(&app, &token, STORE, "application/octet-stream", Body::from_stream(file)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let (status, _) = send(&app, &token, STORE, "application/octet-stream", Body::from("another")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "it is good for the file it began with only");
}

/// A live backup gives up after 15 seconds, and everybody else waits that long.
#[tokio::test(flavor = "multi_thread")]
async fn a_backup_does_not_wait_for_a_file_on_its_way() {
    std::env::set_var("WABI_HTTP_TIMEOUT_SECS", "1");
    let w = private_chat_server::Server::start().await;
    let app = build_app_router(w.state.clone());
    let (token, app_two) = (w.token(w.anna), app.clone());
    let file = arriving(128 * 1024, Duration::from_millis(250)).take(12);
    let upload = tokio::spawn(async move { send(&app_two, &token, STORE, "application/octet-stream", Body::from_stream(file)).await });
    let stranger = |path: &'static str| {
        let body = Body::from_stream(futures::stream::once(async { Ok::<_, std::io::Error>("{") }).chain(futures::stream::pending()));
        let app = app.clone();
        tokio::spawn(async move { send(&app, "nothing", path, "application/json", body).await })
    };
    let strangers = [stranger("/api/auth/login"), stranger("/mcp/no-such-connection")];
    tokio::time::sleep(Duration::from_millis(400)).await;
    let began = std::time::Instant::now();
    let backup = tokio::time::timeout(Duration::from_secs(5), w.state.instance_operations.quiesce()).await.unwrap().unwrap();
    assert!(began.elapsed() < Duration::from_millis(400), "the backup waited {:?}", began.elapsed());
    // Longer than the time limit: the upload does not pay for the backup.
    tokio::time::sleep(Duration::from_millis(1300)).await;
    assert!(!upload.is_finished());
    drop(backup);
    let (status, answer) = upload.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{answer}");
    for stranger in strangers { assert!(!stranger.await.unwrap().0.is_success()); }
}

/// Otherwise a banned person could go on filling the disk with one upload.
#[tokio::test(flavor = "multi_thread")]
async fn a_ban_ends_an_upload_that_is_still_arriving() {
    std::env::set_var("WABI_HTTP_TIMEOUT_SECS", "1");
    let w = private_chat_server::Server::start().await;
    let app = build_app_router(w.state.clone());
    let token = w.token(w.anna);
    let body = Body::from_stream(arriving(128 * 1024, Duration::from_millis(100)));
    let upload = tokio::spawn(async move { send(&app, &token, STORE, "application/octet-stream", body).await });
    tokio::time::sleep(Duration::from_millis(1500)).await;
    w.state.get_blacklist().await.unwrap().add_user(w.anna as i64, "test", None).await.unwrap();
    let (status, answer) = tokio::time::timeout(Duration::from_secs(4), upload).await.expect("the upload goes on after the ban").unwrap();
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{answer}");
    assert!(w.state.blob_registry.list_blobs().await.is_empty());
}
