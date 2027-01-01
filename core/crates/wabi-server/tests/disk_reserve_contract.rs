//! Files leave room on the disk for the database. One test, because the reserve it sets counts for
//! the whole process.
use axum::{body::Body, http::{Request, StatusCode}};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::upload_limits::reserve_for_tests;
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::Server;

async fn begin(s: &Server, size: u64, known: Option<&Value>) -> (StatusCode, Value) {
    let file = json!({"uploadId": known, "fileName": "a.png", "fileSize": size, "mimeType": "image/png", "channelId": ""});
    s.call("POST", "/upload/resumable/init", s.anna, file).await
}

#[tokio::test]
async fn files_leave_room_on_the_disk() {
    let s = Server::start().await;
    let full = (StatusCode::INSUFFICIENT_STORAGE, json!("server_full"));
    let refusal = |(status, answer): (StatusCode, Value)| (status, answer["code"].clone());
    // More than any disk has. Nothing is kept of it.
    assert_eq!(refusal(begin(&s, 1 << 60, None).await), full);
    assert!(s.state.upload_state.sessions.read().await.is_empty());

    let (status, begun) = begin(&s, 4, None).await;
    assert_eq!(status, StatusCode::OK, "{begun}");
    let chunk = async |offset: u64, bytes: &'static str| {
        let id = begun["uploadId"].as_str().unwrap();
        let request = Request::put(format!("/upload/resumable/chunk?uploadId={id}&offset={offset}"))
            .header("x-upload-token", begun["uploadToken"].as_str().unwrap()).body(Body::from(bytes)).unwrap();
        s.app.clone().oneshot(request).await.unwrap().status()
    };
    let raw = async |method: &str, path: &str, kind: &str, body: String| {
        let request = Request::builder().method(method).uri(path)
            .header("authorization", format!("Bearer {}", s.token(s.anna))).header("content-type", kind)
            .body(Body::from(body)).unwrap();
        let response = s.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
        (status, serde_json::from_slice::<Value>(&bytes).unwrap_or_default())
    };
    let picture = "--b\r\ncontent-disposition: form-data; name=\"file\"; filename=\"a.gif\"\r\n\r\nGIF89a1234567\r\n--b--\r\n";
    let form = "multipart/form-data; boundary=b";
    assert_eq!(chunk(0, "ab").await, StatusCode::OK);

    // The disk gets tight.
    reserve_for_tests(1 << 60);
    assert_eq!(chunk(2, "cd").await, StatusCode::INSUFFICIENT_STORAGE);
    assert_eq!(refusal(begin(&s, 4, None).await), full);
    assert_eq!(refusal(begin(&s, 4, Some(&begun["uploadId"])).await), full);
    assert_eq!(refusal(raw("POST", "/blobs/upload", "text/plain", "bytes".into()).await), full);
    assert_eq!(refusal(raw("POST", "/upload-profile-media", form, picture.into()).await), full);
    // Settings are stored whole with every change. Usual ones are small, like a message.
    let large = json!({"themes": "a".repeat(140_000)}).to_string();
    assert_eq!(refusal(s.call("PUT", "/user/layout", s.anna, json!({"layoutJson": large})).await), full);
    assert_eq!(s.call("PUT", "/user/layout", s.anna, json!({"layoutJson": "{\"railSide\":\"left\"}"})).await.0, StatusCode::OK);
    // People write on.
    let hall = s.state.wdb.create_channel("hall", ChannelKind::Text, s.owner, false).await.unwrap();
    s.state.wdb.add_channel_member(&hall, s.anna, MemberRole::Member).await.unwrap();
    let mut anna = s.socket(s.anna).await;
    let mut send = async |more: Value| {
        let mut message = json!({"channelId": hall, "clientMessageId": uuid::Uuid::new_v4(), "text": "ภ".repeat(5_000)});
        message.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let (answer, told) = anna.ask("message", message, &["message-accepted", "message-error"]).await;
        (answer, told["code"].clone())
    };
    assert_eq!(send(json!({})).await.0, "message-accepted");
    let files = vec![json!({"fileUrl": format!("https://example.com/{}", "a".repeat(80)), "fileName": "a"}); 500];
    assert_eq!(send(json!({"files": files})).await, ("message-error".into(), json!("server_full")));

    // Somebody makes room: the upload goes on where it was.
    reserve_for_tests(0);
    let (_, goes_on) = begin(&s, 4, Some(&begun["uploadId"])).await;
    assert_eq!((&goes_on["uploadId"], &goes_on["uploadedBytes"]), (&begun["uploadId"], &json!(2)));
    assert_eq!(chunk(2, "cd").await, StatusCode::OK);
    let done = json!({"uploadId": begun["uploadId"], "uploadToken": begun["uploadToken"]});
    assert_eq!(s.call("POST", "/upload/resumable/complete", s.anna, done).await.0, StatusCode::OK);
    assert_eq!(raw("POST", "/blobs/upload", "text/plain", "bytes".into()).await.0, StatusCode::OK);
    assert_eq!(raw("POST", "/upload-profile-media", form, picture.into()).await.0, StatusCode::OK);
}
