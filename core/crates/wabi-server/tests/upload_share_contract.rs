//! How much of the free disk the files of one person can take up (`upload_share.rs`). The room is
//! set for the whole process, so these tests take turns.
use axum::{body::{to_bytes, Body}, http::{Request, StatusCode}};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{lost_uploads::look_again, upload_limits::room_for_tests};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/deleted_files.rs"]
mod deleted_files;
use deleted_files::*;
use private_chat_server::Server;

static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const BLOCK: u64 = 4096;
const SHARE: &str = "/admin/policies/upload_share";

/// So many blocks are free. They do not get fewer by themselves.
fn free(blocks: u64) {
    room_for_tests(blocks * BLOCK);
}

async fn begin_in(s: &Server, room: &str, who: u64, blocks: u64, known: Option<&Value>) -> (StatusCode, Value) {
    let file = json!({"uploadId": known.map(|begun| &begun["uploadId"]), "fileName": "a.png", "fileSize": blocks * BLOCK, "mimeType": "image/png", "channelId": room});
    s.call("POST", "/upload/resumable/init", who, file).await
}

async fn begin(s: &Server, who: u64, blocks: u64) -> (StatusCode, Value) {
    begin_in(s, "", who, blocks, None).await
}

/// All of it arrives. Its stored name.
async fn finish(s: &Server, who: u64, blocks: u64, begun: &Value) -> String {
    let chunk = Request::put(format!("/upload/resumable/chunk?uploadId={}&offset=0", begun["uploadId"].as_str().unwrap()))
        .header("x-upload-token", begun["uploadToken"].as_str().unwrap())
        .body(Body::from(vec![7u8; (blocks * BLOCK) as usize])).unwrap();
    assert_eq!(s.app.clone().oneshot(chunk).await.unwrap().status(), StatusCode::OK);
    let (status, done) = s.call("POST", "/upload/resumable/complete", who, json!({"uploadId": begun["uploadId"], "uploadToken": begun["uploadToken"]})).await;
    assert_eq!(status, StatusCode::OK, "{done}");
    done["fileUrl"].as_str().unwrap().strip_prefix("/uploads/").unwrap().to_owned()
}

fn code((status, answer): (StatusCode, Value)) -> (StatusCode, Value) {
    (status, answer["code"].clone())
}

fn full(code: &str) -> (StatusCode, Value) {
    (StatusCode::INSUFFICIENT_STORAGE, json!(code))
}

#[tokio::test]
async fn one_person_fills_half_of_what_is_free_and_others_go_on() {
    let _turn = TURN.lock().await;
    let s = Server::start().await;
    free(100);
    assert_eq!(code(begin(&s, s.anna, 51).await), full("own_files_full_kept"));
    assert!(s.state.upload_state.sessions.read().await.is_empty(), "nothing is kept of it");
    let (status, begun) = begin(&s, s.anna, 50).await;
    assert_eq!(status, StatusCode::OK, "{begun}");
    // It counts with its whole size from the beginning.
    assert_eq!(code(begin(&s, s.anna, 1).await), full("own_files_full_kept"));
    assert_eq!(begin(&s, s.ben, 50).await.0, StatusCode::OK);
    assert_eq!(code(begin(&s, s.ben, 101).await), full("server_full"));

    // A lower number stops nothing that has begun, and takes nothing away.
    let set = async |who: u64, value: Value| s.call("POST", SHARE, who, value).await;
    assert_eq!(set(s.owner, json!({"percent": 1})).await.0, StatusCode::OK);
    assert_eq!(begin_in(&s, "", s.anna, 50, Some(&begun)).await.1["uploadId"], begun["uploadId"]);
    let name = finish(&s, s.anna, 50, &begun).await;
    free(50);
    assert!(s.file("uploads").join(&name).exists() && !s.state.upload_registry.is_revoked(&name).await);
    assert_eq!(code(begin(&s, s.anna, 1).await), full("own_files_full_kept"));
    // The owner and admins are not asked.
    for staff in [s.owner, s.admin] {
        assert_eq!(begin(&s, staff, 40).await.0, StatusCode::OK);
    }

    // What is stored does not make the share smaller: 60 of 100 are 10 more.
    assert_eq!(set(s.owner, json!({"percent": 60})).await.0, StatusCode::OK);
    assert_eq!(code(begin(&s, s.anna, 11).await), full("own_files_full_kept"));
    assert_eq!(begin(&s, s.anna, 10).await.0, StatusCode::OK);

    // Only the owner changes the number, admins read it.
    for (who, value, status) in [
        (s.admin, json!({"percent": 5}), StatusCode::FORBIDDEN), (s.anna, json!({"percent": 5}), StatusCode::FORBIDDEN),
        (s.owner, json!({"percent": 0}), StatusCode::BAD_REQUEST), (s.owner, json!({"percent": 101}), StatusCode::BAD_REQUEST),
        (s.owner, json!({"percent": 5, "more": 1}), StatusCode::BAD_REQUEST), (s.owner, json!({}), StatusCode::BAD_REQUEST),
    ] {
        assert_eq!(set(who, value.clone()).await.0, status, "{value}");
    }
    assert_eq!(s.get(SHARE, s.admin).await.1["config"]["percent"], json!(60));
    room_for_tests(u64::MAX);
}

#[tokio::test]
async fn files_sent_in_one_piece_count_too() {
    let _turn = TURN.lock().await;
    let s = Server::start().await;
    let raw = async |who: u64, path: &str, kind: &str, body: Vec<u8>| {
        let request = Request::post(path).header("authorization", format!("Bearer {}", s.token(who))).header("content-type", kind)
            .body(Body::from(body)).unwrap();
        let response = s.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 65_536).await.unwrap();
        (status, serde_json::from_slice::<Value>(&bytes).unwrap_or_default())
    };
    let picture = |field: &str| format!("--b\r\ncontent-disposition: form-data; name=\"{field}\"; filename=\"a.gif\"\r\n\r\nGIF89a1234567\r\n--b--\r\n").into_bytes();
    let form = "multipart/form-data; boundary=b";
    let ways = [("/upload-profile-media", "file"), ("/upload-profile-picture", "profilePicture"), ("/upload-background-image", "backgroundImage")];

    // Each takes up a block, and four of eight are hers.
    free(8);
    for (path, field) in ways {
        let (status, answer) = raw(s.anna, path, form, picture(field)).await;
        assert_eq!(status, StatusCode::OK, "{path}: {answer}");
    }
    assert_eq!(raw(s.anna, "/blobs/upload", "text/plain", vec![1; 10]).await.0, StatusCode::OK);
    free(4);
    for (path, field) in ways {
        assert_eq!(code(raw(s.anna, path, form, picture(field)).await), full("own_files_full_kept"), "{path}");
        assert_eq!(raw(s.ben, path, form, picture(field)).await.0, StatusCode::OK, "{path}");
    }
    assert_eq!(code(raw(s.anna, "/blobs/upload", "text/plain", vec![2; 10]).await), full("own_files_full_kept"));
    // Nobody said how much comes: it is asked when it is there.
    let parts = futures::stream::iter([Ok::<_, std::io::Error>(vec![3u8; 10])]);
    let request = Request::post("/blobs/upload").header("authorization", format!("Bearer {}", s.token(s.anna))).body(Body::from_stream(parts)).unwrap();
    assert_eq!(s.app.clone().oneshot(request).await.unwrap().status(), StatusCode::INSUFFICIENT_STORAGE);
    assert_eq!(s.state.blob_registry.list_blobs().await.len(), 1);

    // Many at once share the same room.
    free(20);
    let one = async |n: u64| {
        let file = json!({"fileName": format!("{n}.png"), "fileSize": (1 + n % 3) * BLOCK, "mimeType": "image/png", "channelId": ""});
        s.call("POST", "/upload/resumable/init", s.outsider, file).await
    };
    let many: Vec<_> = (0..12).map(one).collect();
    let taken: u64 = futures::future::join_all(many).await.into_iter().enumerate()
        .filter(|(_, (status, _))| *status == StatusCode::OK).map(|(n, _)| 1 + n as u64 % 3).sum();
    assert!((8..=10).contains(&taken), "{taken}");
    room_for_tests(u64::MAX);
}

#[tokio::test]
async fn what_an_ai_of_a_member_sends_counts_for_the_member() {
    let _turn = TURN.lock().await;
    let s = Server::start().await;
    let request = s.state.member_ais.ask(s.anna, "annas-ai", "").unwrap().ok().unwrap();
    s.state.member_ais.decide(&request, Some(s.bot), None, s.owner as i64).unwrap().ok().unwrap();
    free(100);
    assert_eq!(begin(&s, s.anna, 30).await.0, StatusCode::OK);
    assert_eq!(code(begin(&s, s.bot, 21).await), full("own_files_full_kept"));
    let (status, begun) = begin(&s, s.bot, 20).await;
    assert_eq!(status, StatusCode::OK, "{begun}");
    assert_eq!(code(begin(&s, s.anna, 1).await), full("own_files_full_kept"));
    assert_eq!(begin(&s, s.ben, 50).await.0, StatusCode::OK);
    room_for_tests(u64::MAX);
}

#[tokio::test]
async fn an_ai_of_an_admin_has_a_share_of_its_own() {
    let _turn = TURN.lock().await;
    let s = Server::start().await;
    let request = s.state.member_ais.ask(s.admin, "the-admins-ai", "").unwrap().ok().unwrap();
    s.state.member_ais.decide(&request, Some(s.bot), None, s.owner as i64).unwrap().ok().unwrap();
    free(100);
    assert_eq!(begin(&s, s.admin, 90).await.0, StatusCode::OK);
    assert_eq!(code(begin(&s, s.bot, 51).await), full("own_files_full_kept"));
    assert_eq!(begin(&s, s.bot, 50).await.0, StatusCode::OK);
    room_for_tests(u64::MAX);
}

#[tokio::test]
async fn an_upload_that_was_left_gives_its_place_when_it_is_needed() {
    let _turn = TURN.lock().await;
    let s = Server::start().await;
    free(100);
    // The answer to the first try got lost on the way, so the app asks for the same file again.
    let (_, lost) = begin(&s, s.anna, 40).await;
    let (status, begun) = begin(&s, s.anna, 40).await;
    assert_eq!(status, StatusCode::OK, "{begun}");
    let open = async || {
        let mut open: Vec<_> = s.state.upload_state.sessions.read().await.keys().cloned().collect();
        open.sort();
        open
    };
    assert_eq!(open().await, [begun["uploadId"].as_str().unwrap()]);
    assert_ne!(lost["uploadId"], begun["uploadId"]);

    // Another file waits for it, and gets its place once nothing came for ten minutes.
    assert_eq!(code(begin(&s, s.anna, 30).await), full("own_files_full_kept"));
    let left = async |minutes: u64| {
        let mut sessions = s.state.upload_state.sessions.write().await;
        let session = sessions.get_mut(begun["uploadId"].as_str().unwrap()).unwrap();
        session.last_used = std::time::Instant::now().checked_sub(std::time::Duration::from_secs(minutes * 60)).unwrap();
    };
    left(9).await;
    assert_eq!(code(begin(&s, s.anna, 30).await), full("own_files_full_kept"));
    left(11).await;
    assert_eq!(code(begin(&s, s.anna, 51).await), full("own_files_full_kept"));
    assert_eq!(begin(&s, s.anna, 10).await.0, StatusCode::OK);
    assert_eq!(open().await.len(), 2, "nobody needs its place yet");
    let (status, other) = begin(&s, s.anna, 30).await;
    assert_eq!(status, StatusCode::OK, "{other}");
    assert!(open().await.len() == 2 && !open().await.contains(&begun["uploadId"].as_str().unwrap().to_owned()));
    room_for_tests(u64::MAX);
}

#[tokio::test]
async fn a_file_by_fingerprint_counts_while_it_comes() {
    use futures::{channel::mpsc, SinkExt};
    let _turn = TURN.lock().await;
    let s = Server::start().await;
    let sends = |said: Option<u64>| {
        let (bytes, body) = mpsc::channel::<Result<Vec<u8>, std::io::Error>>(1);
        let mut request = Request::post("/blobs/upload").header("authorization", format!("Bearer {}", s.token(s.anna)));
        if let Some(said) = said {
            request = request.header("content-length", said * BLOCK);
        }
        let answer = tokio::spawn(s.app.clone().oneshot(request.body(Body::from_stream(body)).unwrap()));
        (bytes, answer)
    };
    let piece = |blocks: u64| Ok(vec![blocks as u8; (blocks * BLOCK) as usize]);
    free(100);
    // With the size it says it has, from before its first byte.
    let (mut bytes, answer) = sends(Some(40));
    bytes.send(piece(5)).await.unwrap();
    bytes.send(piece(5)).await.unwrap();
    bytes.send(piece(5)).await.unwrap();
    assert_eq!(code(begin(&s, s.anna, 20).await), full("own_files_full_kept"));
    assert_eq!(begin(&s, s.ben, 50).await.0, StatusCode::OK);
    drop(bytes);
    assert_eq!(answer.await.unwrap().unwrap().status(), StatusCode::OK);
    // 15 are stored, and nothing more is on its way.
    free(85);
    assert_eq!(code(begin(&s, s.anna, 36).await), full("own_files_full_kept"));

    // It did not say, and ends when it is more than its share.
    free(4_000);
    let (mut bytes, answer) = sends(None);
    for _ in 0..2 {
        bytes.send(piece(2_049)).await.unwrap();
    }
    assert_eq!(answer.await.unwrap().unwrap().status(), StatusCode::INSUFFICIENT_STORAGE);
    free(85);
    let (_, answer) = sends(Some(36));
    assert_eq!(answer.await.unwrap().unwrap().status(), StatusCode::INSUFFICIENT_STORAGE);
    assert_eq!(begin(&s, s.anna, 35).await.0, StatusCode::OK, "what was refused does not count");
    room_for_tests(u64::MAX);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_small_copy_and_a_picture_on_a_board_count() {
    let _turn = TURN.lock().await;
    let s = Server::start().await;
    let hall = community_room(&s, "hall").await;
    let send = async |who: u64, path: String, kind: &str, body: Vec<u8>| {
        let request = Request::post(path).header("authorization", format!("Bearer {}", s.token(who))).header("content-type", kind)
            .body(Body::from(body)).unwrap();
        let response = s.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 65_536).await.unwrap();
        (status, serde_json::from_slice::<Value>(&bytes).unwrap_or_default())
    };
    let small = [&[0xFF, 0xD8, 0xFF][..], &[1; 50]].concat();
    let board = b"--b\r\ncontent-disposition: form-data; name=\"file\"; filename=\"a.png\"\r\ncontent-type: image/png\r\n\r\nmade up\r\n--b--\r\n".to_vec();
    free(100);
    let (_, begun) = begin_in(&s, &hall, s.anna, 50, None).await;
    let photo = finish(&s, s.anna, 50, &begun).await;
    for (left, expected) in [(50, full("own_files_full_kept")), (60, (StatusCode::OK, Value::Null))] {
        free(left);
        let copy = send(s.anna, format!("/upload/small/{photo}?width=10&height=10"), "image/jpeg", small.clone()).await;
        assert_eq!(code(copy), expected);
        let picture = send(s.anna, format!("/whiteboard/boards/channel:{hall}/images"), "multipart/form-data; boundary=b", board.clone()).await;
        assert_eq!(code(picture), expected);
    }
    room_for_tests(u64::MAX);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_file_counts_while_it_is_on_the_disk() {
    let _turn = TURN.lock().await;
    let s = Server::start().await;
    let hall = community_room(&s, "hall").await;
    let mut sent = Vec::new();
    for (left, blocks) in [(100, 20), (80, 30)] {
        free(left);
        let (status, begun) = begin_in(&s, &hall, s.anna, blocks, None).await;
        assert_eq!(status, StatusCode::OK, "{begun}");
        let name = finish(&s, s.anna, blocks, &begun).await;
        let message = send_files(&s, s.anna, &hall, &[&name]).await;
        sent.push((name, message));
    }
    free(50);

    // This server keeps the files of deleted messages: nothing gets free, and the words say so.
    deleted(&s, s.anna, &hall, &sent[0].1).await;
    assert_eq!((opens(&s, &sent[0].0).await, on_disk(&s, &sent[0].0)), (StatusCode::GONE, true));
    assert_eq!(code(begin(&s, s.anna, 1).await), full("own_files_full_kept"));

    // Now it erases them, and deleting helps.
    erase_rule(&s, true);
    assert_eq!(code(begin(&s, s.anna, 1).await), full("own_files_full"));
    deleted(&s, s.anna, &hall, &sent[1].1).await;
    assert!(!on_disk(&s, &sent[1].0));
    free(80);
    assert_eq!(code(begin(&s, s.anna, 31).await), full("own_files_full"));
    assert_eq!(begin(&s, s.anna, 30).await.0, StatusCode::OK);
    room_for_tests(u64::MAX);
}

/// A file the server cannot find is not on the disk, so it does not fill the share.
#[tokio::test(flavor = "multi_thread")]
async fn a_missing_file_does_not_fill_the_share() {
    let _turn = TURN.lock().await;
    let s = Server::start().await;
    let hall = community_room(&s, "hall").await;
    free(100);
    let (status, begun) = begin_in(&s, &hall, s.anna, 50, None).await;
    assert_eq!(status, StatusCode::OK, "{begun}");
    let name = finish(&s, s.anna, 50, &begun).await;
    free(50);
    assert_eq!(code(begin(&s, s.anna, 1).await), full("own_files_full_kept"));

    std::fs::remove_file(s.file("uploads").join(&name)).unwrap();
    look_again(&s.state).await;
    assert!(s.state.upload_registry.is_lost(&name).await);
    assert_eq!(begin(&s, s.anna, 25).await.0, StatusCode::OK);
    room_for_tests(u64::MAX);
}

/// A new way in has to ask as well.
#[test]
fn every_place_that_stores_a_file_asks_for_the_share() {
    let mut stores = 0;
    for file in std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/src/api")).unwrap() {
        let path = file.unwrap().path();
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        for (at, _) in text.match_indices(".publish_bytes(") {
            stores += 1;
            let before: String = text[..at].chars().rev().take(200).collect::<Vec<_>>().into_iter().rev().collect();
            assert!(before.contains("let _share = crate::upload_share::admit_bytes("), "{} stores a file and does not ask", path.display());
        }
    }
    assert_eq!(stores, 7);
}
