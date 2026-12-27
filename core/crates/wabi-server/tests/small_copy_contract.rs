//! The small copy of a photo opens, closes and goes with its photo, and only
//! whoever uploaded the photo can add it. All accounts, rooms and files are
//! made up.
#[path = "fixtures/deleted_files.rs"]
mod deleted_files;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{header, HeaderMap, HeaderValue, Request, StatusCode},
};
use deleted_files::*;
use private_chat_server::Server;
use serde_json::{json, Value};
use std::net::SocketAddr;
use tower::ServiceExt;
use wabi_server::{app_router::build_app_router, upload_links::Link};

const SMALL: &[u8] = b"RIFF\x10\0\0\0WEBPVP8 made up";

async fn add(server: &Server, user: u64, name: &str, size: &str, bytes: &'static [u8]) -> StatusCode {
    let request = Request::post(format!("/upload/small/{name}{size}"))
        .header("authorization", format!("Bearer {}", server.token(user)))
        .body(Body::from(bytes))
        .unwrap();
    server.app.clone().oneshot(request).await.unwrap().status()
}

/// What a browser gets for a file's address with this behind it.
async fn open(server: &Server, name: &str, query: &str, etag: Option<&str>) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut request = Request::get(format!("/uploads/{name}{query}")).extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3001))));
    if let Some(etag) = etag {
        request = request.header(header::IF_NONE_MATCH, etag);
    }
    let response = build_app_router(server.state.clone()).oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
    let (parts, body) = response.into_parts();
    (parts.status, parts.headers, to_bytes(body, 1024 * 1024).await.unwrap().to_vec())
}

/// The copies in the folder, whatever they are named.
fn copies(server: &Server) -> usize {
    std::fs::read_dir(server.file("uploads").join(".small")).map_or(0, |entries| entries.count())
}

async fn message_in_room(server: &Server, user: u64, room: &str, message: &str) -> Value {
    let mut socket = server.socket(user).await;
    socket.emit("join-channel", json!(room)).await;
    let (_, joined) = socket.first(&["channel-messages"]).await;
    joined["messages"].as_array().unwrap().iter().find(|found| found["id"] == message).cloned().unwrap_or(Value::Null)
}

#[tokio::test(flavor = "multi_thread")]
async fn the_copy_is_sent_when_asked_for_and_the_photo_otherwise() {
    let server = Server::start().await;
    let room = community_room(&server, "one").await;
    let name = server.upload(&room, server.anna, BYTES).await;
    // None yet: whoever asks gets the photo.
    let (status, headers, bytes) = open(&server, &name, "?lk=0&size=small", None).await;
    assert_eq!((status, bytes.as_slice()), (StatusCode::OK, BYTES));
    let photo = headers[header::ETAG].clone();

    assert_eq!(add(&server, server.anna, &name, "?width=960&height=640", SMALL).await, StatusCode::OK);
    let (status, headers, bytes) = open(&server, &name, "?lk=0&size=small", None).await;
    assert_eq!((status, bytes.as_slice()), (StatusCode::OK, SMALL));
    assert_eq!(headers[header::CONTENT_TYPE], "image/webp");
    assert_eq!(headers[header::CONTENT_LENGTH], SMALL.len().to_string().as_str());
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-cache");
    assert_eq!(headers["x-content-type-options"], "nosniff");
    let small = headers[header::ETAG].clone();
    assert_ne!(small, photo, "a kept photo is never taken for its copy");
    let small = small.to_str().unwrap();
    assert_eq!(open(&server, &name, "?size=small", Some(small)).await.0, StatusCode::NOT_MODIFIED);
    assert_eq!(open(&server, &name, "?size=small", photo.to_str().ok()).await.2, SMALL);
    let (_, headers, bytes) = open(&server, &name, "?lk=0", Some(small)).await;
    assert_eq!((&headers[header::ETAG], bytes.as_slice()), (&photo, BYTES), "the photo is untouched");

    // The first copy stays, also after a restart.
    assert_eq!(add(&server, server.anna, &name, "?width=9&height=9", b"\xFF\xD8\xFF another").await, StatusCode::OK);
    let again = server.after_a_crash().await;
    assert_eq!(open(&again, &name, "?size=small", None).await.2, SMALL);
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_uploader_adds_one_and_only_a_small_picture() {
    let server = Server::start().await;
    let room = community_room(&server, "one").await;
    let name = server.upload(&room, server.anna, BYTES).await;
    let size = "?width=960&height=640";
    for user in [server.ben, server.owner, server.guest] {
        assert_eq!(add(&server, user, &name, size, SMALL).await, StatusCode::NOT_FOUND);
    }
    for missing in ["missing.jpg", "..%2Fmissing.jpg", "..%5Cmissing.jpg", "%2Fmissing.jpg"] {
        assert_eq!(add(&server, server.anna, missing, size, SMALL).await, StatusCode::NOT_FOUND, "{missing}");
    }
    for (size, bytes) in [("", SMALL), ("?width=0&height=640", SMALL), ("?width=960&height=99999", SMALL), (size, b"<svg xmlns=".as_slice()), (size, b"")] {
        assert_eq!(add(&server, server.anna, &name, size, bytes).await, StatusCode::BAD_REQUEST, "{size}");
    }
    static LARGE: [u8; 600 * 1024] = [0; 600 * 1024];
    assert_eq!(add(&server, server.anna, &name, size, &LARGE).await, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(copies(&server), 0);
    assert_eq!(add(&server, server.anna, &name, size, SMALL).await, StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_says_that_there_is_a_copy() {
    let server = Server::start().await;
    let room = community_room(&server, "one").await;
    let with = server.upload(&room, server.anna, BYTES).await;
    let without = server.upload(&room, server.anna, BYTES).await;
    assert_eq!(add(&server, server.anna, &with, "?width=960&height=640", SMALL).await, StatusCode::OK);
    let mut ben = server.socket(server.ben).await;
    ben.emit("join-channel", json!(room)).await;
    ben.first(&["channel-messages"]).await;

    let file = |name: &str| json!({"fileUrl": format!("/uploads/{name}"), "fileName": "a.jpg", "fileSize": 3, "smallCopy": {"width": 1, "height": 1}});
    let mut anna = server.socket(server.anna).await;
    let mut say = file(&with);
    say["channelId"] = json!(room);
    say["type"] = json!("file");
    say["clientMessageId"] = json!("one");
    let one = anna.ask("message", say, &["message-accepted", "message-error"]).await.1["messageId"].clone();
    let heard = ben.first(&["message"]).await.1["message"].clone();
    let several = json!({"channelId": room, "type": "file", "clientMessageId": "two", "files": [file(&with), file(&without)]});
    let two = anna.ask("message", several, &["message-accepted", "message-error"]).await.1["messageId"].clone();

    let size = json!({"width": 960, "height": 640});
    assert_eq!(heard["smallCopy"], size, "the server's word, not the sender's: {heard}");
    let again = server.after_a_crash().await;
    for place in [&server, &again] {
        let one = message_in_room(place, server.ben, &room, one.as_str().unwrap()).await;
        assert_eq!(one["smallCopy"], size, "{one}");
        let two = message_in_room(place, server.ben, &room, two.as_str().unwrap()).await;
        assert_eq!((&two["files"][0]["smallCopy"], &two["files"][1]["smallCopy"]), (&size, &Value::Null), "{two}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_message_closes_the_copy_and_the_rule_erases_it() {
    let server = Server::start().await;
    let room = community_room(&server, "one").await;
    let size = "?width=960&height=640";
    let (closed, first) = post(&server, server.anna, &room).await;
    assert_eq!(add(&server, server.anna, &closed, size, SMALL).await, StatusCode::OK);
    deleted(&server, server.anna, &room, &first).await;
    for query in ["", "?lk=0", "?size=small", "?lk=0&size=small"] {
        assert_eq!(open(&server, &closed, query, None).await.0, StatusCode::GONE, "{query}");
    }
    assert_eq!(copies(&server), 1, "kept on the disk exactly as long as the photo");
    let late = server.upload(&room, server.anna, BYTES).await;
    let message = send_files(&server, server.anna, &room, &[&late]).await;
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!(add(&server, server.anna, &late, size, SMALL).await, StatusCode::NOT_FOUND, "a closed photo gets none");

    erase_rule(&server, true);
    let (erased, second) = post(&server, server.anna, &room).await;
    assert_eq!(add(&server, server.anna, &erased, size, SMALL).await, StatusCode::OK);
    assert_eq!(copies(&server), 2);
    deleted(&server, server.anna, &room, &second).await;
    assert!(!on_disk(&server, &erased));
    assert_eq!(copies(&server), 1, "the copy went with its photo");
    assert_eq!(server.state.small_copies.of(&erased), None);
    assert!(server.state.small_copies.of(&closed).is_some(), "closed before the rule was on");

    // The owner deletes the other one by hand.
    let (status, answer) = server.call("DELETE", &format!("/server-center/storage/{closed}"), server.owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(!on_disk(&server, &closed));
    assert_eq!(copies(&server), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_between_the_two_leaves_no_copy_behind() {
    let server = Server::start().await;
    let room = community_room(&server, "one").await;
    let (name, message) = post(&server, server.anna, &room).await;
    assert_eq!(add(&server, server.anna, &name, "?width=960&height=640", SMALL).await, StatusCode::OK);
    deleted(&server, server.anna, &room, &message).await;
    std::fs::remove_file(server.file("uploads").join(&name)).unwrap();
    assert_eq!(copies(&server.after_a_crash().await), 0);
}

/// The link of a photo opens its copy too, and nothing opens the copy that does not open the photo.
#[tokio::test(flavor = "multi_thread")]
async fn without_plain_links_the_copy_needs_the_photos_link() {
    let server = Server::start().await;
    let room = community_room(&server, "one").await;
    let name = server.upload(&room, server.anna, BYTES).await;
    let other = server.upload(&room, server.anna, BYTES).await;
    for name in [&name, &other] {
        assert_eq!(add(&server, server.anna, name, "?width=960&height=640", SMALL).await, StatusCode::OK);
    }
    assert!(server.state.upload_links.save(false, 12, server.owner as i64).is_ok());
    for query in ["?size=small", "?lk=0&size=small"] {
        assert_eq!(open(&server, &name, query, None).await.0, StatusCode::UNAUTHORIZED, "{query}");
    }
    // Made here: the sign-ins of this fixture are of the old kind, which get no links.
    let now = chrono::Utc::now().timestamp();
    let link = Link { user_id: server.ben as i64, sign_in: uuid::Uuid::new_v4().to_string(), issued_at: now, expires_at: now + 3600 };
    let link = link.address(&server.state.config.jwt_secret, &name).split_once('?').unwrap().1.to_owned();
    let (status, _, bytes) = open(&server, &name, &format!("?{link}&size=small"), None).await;
    assert_eq!((status, bytes.as_slice()), (StatusCode::OK, SMALL));
    assert_eq!(open(&server, &name, &format!("?{link}"), None).await.2, BYTES);
    assert_eq!(open(&server, &other, &format!("?{link}&size=small"), None).await.0, StatusCode::UNAUTHORIZED);
}

/// The server cannot read an encrypted copy, so it says nothing about it; a readable one is refused.
#[tokio::test(flavor = "multi_thread")]
async fn an_encrypted_photo_gets_only_an_encrypted_copy() {
    let server = Server::start().await;
    let room = server.dm(server.anna, server.ben).await;
    let bytes: &'static [u8] = b"sealed bytes";
    let init = json!({"fileName": format!("e2ee-{}.wabi", uuid::Uuid::new_v4()), "fileSize": bytes.len(), "mimeType": "application/octet-stream", "channelId": room});
    let (status, begun) = server.call("POST", "/upload/resumable/init", server.anna, init).await;
    assert_eq!(status, StatusCode::OK, "{begun}");
    let (id, token) = (begun["uploadId"].as_str().unwrap(), begun["uploadToken"].as_str().unwrap());
    let chunk = Request::put(format!("/upload/resumable/chunk?uploadId={id}&offset=0"))
        .header("authorization", format!("Bearer {}", server.token(server.anna)))
        .header("x-upload-token", token)
        .body(Body::from(bytes))
        .unwrap();
    assert_eq!(server.app.clone().oneshot(chunk).await.unwrap().status(), StatusCode::OK);
    let (status, done) = server.call("POST", "/upload/resumable/complete", server.anna, json!({"uploadId": id, "uploadToken": token})).await;
    assert_eq!(status, StatusCode::OK, "{done}");
    let name = done["fileUrl"].as_str().unwrap().strip_prefix("/uploads/").unwrap();

    assert_eq!(add(&server, server.anna, name, "?width=960&height=640", SMALL).await, StatusCode::BAD_REQUEST);
    assert_eq!(add(&server, server.anna, name, "", b"sealed small").await, StatusCode::OK);
    let (_, headers, bytes) = open(&server, name, "?size=small", None).await;
    assert_eq!((&headers[header::CONTENT_TYPE], bytes.as_slice()), (&HeaderValue::from_static("application/octet-stream"), b"sealed small".as_slice()));
    let mut view = json!({"fileUrl": format!("/uploads/{name}")});
    server.state.small_copies.mark(&mut view);
    assert!(view.get("smallCopy").is_none(), "{view}");
}
