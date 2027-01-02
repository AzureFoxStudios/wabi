//! How long the name of an upload may be, how many one account has open, and how long the server
//! keeps one that nobody finishes.
use axum::{body::{to_bytes, Body}, http::{Request, StatusCode}};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::{Duration, SystemTime};
use tower::ServiceExt;
use wabi_server::upload_limits::{clear_unfinished, KEPT_UNFINISHED, MAX_NAME_CHARS, MAX_OPEN_UPLOADS};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::Server;

fn file(name: &str) -> Value {
    json!({"fileName": name, "fileSize": 4, "mimeType": "image/png", "channelId": ""})
}

async fn begin(s: &Server, who: u64, file: Value) -> (StatusCode, Value) {
    s.call("POST", "/upload/resumable/init", who, file).await
}

async fn send(s: &Server, begun: &Value, offset: u64, bytes: &'static str) -> StatusCode {
    let id = begun["uploadId"].as_str().unwrap();
    let chunk = Request::put(format!("/upload/resumable/chunk?uploadId={id}&offset={offset}"))
        .header("x-upload-token", begun["uploadToken"].as_str().unwrap())
        .body(Body::from(bytes)).unwrap();
    s.app.clone().oneshot(chunk).await.unwrap().status()
}

fn staged(s: &Server) -> usize {
    std::fs::read_dir(s.file("uploads/.tmp")).map_or(0, |files| files.count())
}

#[tokio::test]
async fn a_file_name_has_at_most_255_characters() {
    let s = Server::start().await;
    let long = |ending: &str| format!("{}{ending}", "ภ".repeat(MAX_NAME_CHARS - ending.len()));
    let (status, begun) = begin(&s, s.anna, file(&long(".png"))).await;
    assert_eq!(status, StatusCode::OK, "{begun}");
    let (status, refused) = begin(&s, s.anna, file(&format!("ภ{}", long(".png")))).await;
    assert_eq!((status, &refused["code"]), (StatusCode::BAD_REQUEST, &json!("file_name_too_long")), "{refused}");
    let mut typed = file("a.bin");
    typed["mimeType"] = json!("a".repeat(256));
    assert_eq!(begin(&s, s.anna, typed).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(s.state.upload_state.sessions.read().await.len(), 1);
    assert_eq!(staged(&s), 1);

    // A last part that is no extension stays out of the name on the disk, and the file arrives.
    let name = format!("notes.{}", "x".repeat(240));
    let (_, begun) = begin(&s, s.anna, json!({"fileName": name, "fileSize": 4, "mimeType": "", "channelId": ""})).await;
    assert_eq!(send(&s, &begun, 0, "abcd").await, StatusCode::OK);
    let (status, done) = s.call("POST", "/upload/resumable/complete", s.anna, json!({"uploadId": begun["uploadId"], "uploadToken": begun["uploadToken"]})).await;
    assert_eq!((status, &done["fileName"]), (StatusCode::OK, &json!(name)), "{done}");
    assert!(done["fileUrl"].as_str().unwrap().ends_with(".bin"), "{done}");
}

#[tokio::test]
async fn the_other_ways_in_have_the_same_limit() {
    let s = Server::start().await;
    let blob = async |query: String| {
        let request = Request::post(format!("/blobs/upload?{query}"))
            .header("authorization", format!("Bearer {}", s.token(s.anna)))
            .body(Body::from("bytes")).unwrap();
        s.app.clone().oneshot(request).await.unwrap().status()
    };
    assert_eq!(blob(format!("originalName={}", "a".repeat(255))).await, StatusCode::OK);
    for query in [format!("originalName={}", "a".repeat(256)), format!("mimeType={}", "a".repeat(256)), format!("messageId={}", "a".repeat(257))] {
        assert_eq!(blob(query).await, StatusCode::BAD_REQUEST);
    }

    let form = |name: &str| format!("--b\r\ncontent-disposition: form-data; name=\"file\"; filename=\"{name}.png\"\r\n\r\n\u{1}\r\n--b--\r\n");
    let media = async |name: &str| {
        let request = Request::post("/upload-profile-media")
            .header("authorization", format!("Bearer {}", s.token(s.anna)))
            .header("content-type", "multipart/form-data; boundary=b")
            .body(Body::from(form(name))).unwrap();
        let response = s.app.clone().oneshot(request).await.unwrap();
        String::from_utf8(to_bytes(response.into_body(), 4096).await.unwrap().to_vec()).unwrap()
    };
    assert!(media(&"a".repeat(252)).await.contains("file_name_too_long"));
    assert!(!media(&"a".repeat(251)).await.contains("file_name_too_long"));
}

#[tokio::test]
async fn an_account_has_at_most_a_thousand_uploads_open() {
    let s = Server::start().await;
    let (_, first) = begin(&s, s.anna, file("0.png")).await;
    for n in 1..MAX_OPEN_UPLOADS {
        let (status, begun) = begin(&s, s.anna, file(&format!("{n}.png"))).await;
        assert_eq!(status, StatusCode::OK, "{begun}");
    }
    let (status, refused) = begin(&s, s.anna, file("more.png")).await;
    assert_eq!((status, &refused["code"]), (StatusCode::BAD_REQUEST, &json!("too_many_uploads")), "{refused}");
    assert_eq!(staged(&s), MAX_OPEN_UPLOADS);

    // Somebody else begins as ever, and what is open goes on and makes room when it is done.
    assert_eq!(begin(&s, s.ben, file("b.png")).await.0, StatusCode::OK);
    let mut again = file("0.png");
    again["uploadId"] = first["uploadId"].clone();
    let (status, goes_on) = begin(&s, s.anna, again).await;
    assert_eq!((status, &goes_on["uploadId"]), (StatusCode::OK, &first["uploadId"]));
    assert_eq!(send(&s, &first, 0, "abcd").await, StatusCode::OK);
    let done = json!({"uploadId": first["uploadId"], "uploadToken": first["uploadToken"]});
    assert_eq!(s.call("POST", "/upload/resumable/complete", s.anna, done).await.0, StatusCode::OK);
    assert_eq!(begin(&s, s.anna, file("more.png")).await.0, StatusCode::OK);
}

#[tokio::test]
async fn an_unfinished_upload_is_kept_for_a_day() {
    let s = Server::start().await;
    let (_, begun) = begin(&s, s.anna, file("film.mp4")).await;
    assert_eq!(send(&s, &begun, 0, "ab").await, StatusCode::OK);
    let id = begun["uploadId"].as_str().unwrap();
    // From an earlier run of the server: one of today, one of the day before yesterday, and one
    // that is none of the server's names.
    let folder = s.file("uploads/.tmp");
    let left = |name: &str, days: u64| {
        let file = std::fs::File::create(folder.join(name)).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(days * 86_400)).unwrap();
    };
    let [new, old] = [uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string()];
    let registry = format!("registry-{}", "a".repeat(64));
    left(&new, 0);
    left(&old, 2);
    left(&registry, 2);
    left("somebody's notes", 2);

    let there = |name: &str| folder.join(name).exists();
    assert_eq!(clear_unfinished(&s.state, KEPT_UNFINISHED, true).await, 1);
    assert_eq!((there(id), there(&new), there(&old), there(&registry)), (true, true, false, true));
    // At the start nobody is writing a picture there yet.
    assert_eq!(clear_unfinished(&s.state, KEPT_UNFINISHED, false).await, 1);
    assert!(!there(&registry) && there("somebody's notes"));

    // Bytes that came late count: it goes on, and is cleared when nothing more comes.
    assert_eq!(send(&s, &begun, 2, "c").await, StatusCode::OK);
    clear_unfinished(&s.state, Duration::ZERO, true).await;
    assert!(!there(id));
    assert!(s.state.upload_state.sessions.read().await.is_empty());
    assert!(!send(&s, &begun, 3, "d").await.is_success());
    // The app asks to go on and gets a new one, from the beginning.
    let mut again = file("film.mp4");
    again["uploadId"] = json!(id);
    let (status, fresh) = begin(&s, s.anna, again).await;
    assert_eq!((status, &fresh["uploadedBytes"]), (StatusCode::OK, &json!(0)));
}

/// A start could not put them in place. Then they can be the only copy.
#[tokio::test]
async fn the_bytes_of_a_lost_file_are_not_cleared() {
    let s = Server::start().await;
    let registry = &s.state.upload_registry;
    registry.publish_bytes(&s.file("uploads"), s.state.wdb.engine(), "lost.png", "a.png", None, None, Some(s.anna as i64),
        wabi_server::upload_registry::UploadKind::Avatar, b"abcd").await.unwrap();
    let staged = s.file("uploads/.tmp").join(format!("registry-{}", hex::encode(Sha256::digest("lost.png"))));
    std::fs::rename(s.file("uploads/lost.png"), &staged).unwrap();
    std::fs::File::options().write(true).open(&staged).unwrap().set_modified(SystemTime::now() - Duration::from_secs(2 * 86_400)).unwrap();
    registry.note_lost(&[("lost.png".into(), wabi_server::upload_registry::Lost::Missing)], &s.file("uploads")).await.unwrap();
    assert_eq!(clear_unfinished(&s.state, KEPT_UNFINISHED, false).await, 0);
    assert!(staged.exists());
    registry.revoke_canonical("lost.png", s.state.wdb.engine(), 1).await.unwrap();
    assert_eq!(clear_unfinished(&s.state, KEPT_UNFINISHED, false).await, 1);
}

#[tokio::test]
async fn an_upload_that_is_being_finished_is_not_cleared() {
    let s = Server::start().await;
    let (_, begun) = begin(&s, s.anna, file("a.png")).await;
    let id = begun["uploadId"].as_str().unwrap();
    let gate = s.state.upload_state.sessions.read().await[id].write_gate.clone();
    let busy = gate.lock().await;
    assert_eq!(clear_unfinished(&s.state, Duration::ZERO, true).await, 0);
    drop(busy);
    // Its publication may be saved already: a start would ask for the bytes.
    s.state.upload_registry.record(&format!("{id}.png"), "a.png", None, Some(s.anna as i64), wabi_server::upload_registry::UploadKind::Attachment, 4).await.unwrap();
    assert_eq!(clear_unfinished(&s.state, Duration::ZERO, true).await, 0);
    assert!(s.file("uploads/.tmp").join(id).exists());

    // They got to their place, and then something else failed. The file stays; what is open is over.
    let place = s.file(&format!("uploads/{id}.png"));
    std::fs::rename(s.file("uploads/.tmp").join(id), &place).unwrap();
    assert_eq!(s.state.upload_state.sessions.read().await.len(), 1);
    assert_eq!(clear_unfinished(&s.state, Duration::ZERO, true).await, 0);
    assert!(s.state.upload_state.sessions.read().await.is_empty() && place.exists());
}

#[tokio::test]
async fn the_bytes_of_a_part_are_kept_only_for_whoever_may_send_them() {
    use futures::StreamExt;
    use std::sync::{atomic::{AtomicUsize, Ordering}, Arc};
    let s = Server::start().await;
    let (_, begun) = s.call("POST", "/upload/resumable/init", s.anna,
        json!({"fileName": "a.png", "fileSize": 10_000_000, "mimeType": "image/png", "channelId": ""})).await;
    // A part whose bytes never all arrive: how many of these the server has begun to read.
    let (reading, breaks) = (Arc::new(AtomicUsize::new(0)), Arc::new(tokio::sync::Notify::new()));
    let part = |token: &str| {
        let (reading, breaks) = (reading.clone(), breaks.clone());
        let bytes = futures::stream::once(async move {
            reading.fetch_add(1, Ordering::SeqCst);
            Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"ab"))
        }).chain(futures::stream::once(async move {
            breaks.notified().await;
            Err(std::io::ErrorKind::ConnectionReset.into())
        }));
        let id = begun["uploadId"].as_str().unwrap();
        let request = axum::http::Request::put(format!("/upload/resumable/chunk?uploadId={id}&offset=0"))
            .header("x-upload-token", token).body(axum::body::Body::from_stream(bytes)).unwrap();
        tower::ServiceExt::oneshot(s.app.clone(), request)
    };
    let token = begun["uploadToken"].as_str().unwrap();
    for _ in 0..40 { drop(tokio::spawn(part(token))); }
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(reading.load(Ordering::SeqCst), 16);
    // One that breaks off makes room for the next.
    breaks.notify_waiters();
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(reading.load(Ordering::SeqCst), 32);

    // A wrong key is told so once the part has arrived, and nothing of it is kept.
    let request = axum::http::Request::put(format!("/upload/resumable/chunk?uploadId={}&offset=0", begun["uploadId"].as_str().unwrap()))
        .header("x-upload-token", "wrong").body(axum::body::Body::from(vec![0; 1_000_000])).unwrap();
    let answer = tower::ServiceExt::oneshot(s.app.clone(), request).await.unwrap();
    assert!(answer.status().is_server_error() || answer.status().is_client_error());
}
