//! An uploaded file that is not where it should be: what people, their browsers and the admins are
//! told, and that everything else goes on.
use axum::{body::{to_bytes, Body}, extract::ConnectInfo, http::{header, HeaderMap, Request, StatusCode}};
use serde_json::{json, Value};
use std::{net::SocketAddr, path::PathBuf, time::{Duration, SystemTime}};
use tower::ServiceExt;
use wabi_server::{app_router::build_app_router, lost_uploads::{look_again, HEADER}, upload_registry::Lost};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::Server;

/// What a browser gets that opens a file as Anna.
async fn open(s: &Server, name: &str) -> (StatusCode, HeaderMap, Vec<u8>) {
    let link = Request::get(format!("/uploads/{name}"))
        .header("authorization", format!("Bearer {}", s.token(s.anna)))
        .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3001))))
        .body(Body::empty()).unwrap();
    let (parts, body) = build_app_router(s.state.clone()).oneshot(link).await.unwrap().into_parts();
    (parts.status, parts.headers, to_bytes(body, 1024).await.unwrap().to_vec())
}

/// Anna and Ben's chat with so many files of Anna's in it, and where they lie.
async fn with_files<const N: usize>() -> (Server, [(String, PathBuf); N]) {
    let s = Server::start().await;
    let room = s.dm(s.anna, s.ben).await;
    let mut files = Vec::new();
    for _ in 0..N {
        let name = s.upload(&room, s.anna, b"right").await;
        let file = s.file("uploads").join(&name);
        files.push((name, file));
    }
    (s, files.try_into().unwrap())
}

/// Nobody deleted them, so a copy on somebody's own device stays. That counts from the first
/// moment on: a browser does not wait until the server has noticed.
#[tokio::test]
async fn a_browser_is_told_that_a_file_is_lost_and_not_deleted() {
    let (s, [gone, longer, deleted, fine]) = with_files().await;
    let (status, headers, body) = open(&s, &gone.0).await;
    assert_eq!((status, &body[..]), (StatusCode::OK, &b"right"[..]));
    assert!(headers[header::ETAG].to_str().unwrap().starts_with("\"sha256-") && !headers.contains_key(HEADER));

    std::fs::remove_file(&gone.1).unwrap();
    std::fs::write(&longer.1, b"something else").unwrap();
    std::fs::remove_file(&deleted.1).unwrap();
    s.state.upload_registry.revoke_canonical(&deleted.0, s.state.wdb.engine(), s.anna).await.unwrap();
    let told = async || {
        let mut told = Vec::new();
        for (name, _) in [&gone, &longer, &deleted, &fine] {
            let (status, headers, _) = open(&s, name).await;
            told.push((status.as_u16(), headers.contains_key(HEADER)));
        }
        told
    };
    let before = told().await;
    assert_eq!(before, [(404, true), (404, true), (410, false), (200, false)]);
    look_again(&s.state).await;
    assert_eq!(told().await, before);
    let (status, headers, _) = open(&s, "nobody-uploaded-this.png").await;
    assert!(status.is_client_error() && !headers.contains_key(HEADER), "{status}");

    for (_, file) in [&gone, &longer] { std::fs::write(file, b"right").unwrap() }
    look_again(&s.state).await;
    assert_eq!(told().await, [(200, false), (200, false), (410, false), (200, false)]);
}

/// Other bytes of the same length, in the same place. Whoever opens the file next makes the server
/// read it. While that takes long, it goes out without the mark that lets a browser keep it.
#[tokio::test]
async fn a_file_that_somebody_wrote_to_is_read_before_it_gets_its_mark() {
    let (s, [same, other, _]) = with_files().await;
    for ((_, file), bytes) in [(&same, b"right"), (&other, b"wrong")] {
        std::fs::write(file, bytes).unwrap();
        std::fs::File::options().write(true).open(file).unwrap().set_modified(SystemTime::now() + Duration::from_secs(60)).unwrap();
    }
    let told = async |name: &str| {
        let (status, headers, _) = open(&s, name).await;
        (status.as_u16(), headers.contains_key(HEADER), headers.contains_key(header::ETAG))
    };
    let long_look = s.state.upload_registry.look_again(&s.file("uploads"), s.state.wdb.engine()).await.unwrap();
    assert!(long_look.is_some());
    assert_eq!([told(&same.0).await, told(&other.0).await], [(200, false, false); 2]);
    drop(long_look);
    assert_eq!([told(&same.0).await, told(&other.0).await], [(200, false, true), (404, true, false)]);
}

/// Opening the page looks anew, so whoever put a file back sees at once that it was the right one.
#[tokio::test]
async fn storage_says_what_is_missing_and_where_it_belongs() {
    let (s, [gone, changed, arriving, _, _, _]) = with_files().await;
    let storage = async |who| {
        let (status, answer) = s.get("/server-center/storage", who).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        answer
    };
    let row = |answer: &Value, name: &str| answer["files"].as_array().unwrap().iter().find(|row| row["filename"] == name).cloned();
    let overview = async || {
        let (status, answer) = s.get("/admin/stats", s.owner).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        answer["extra"]["health"]["lostUploads"].clone()
    };
    assert_eq!(overview().await, 0);

    std::fs::remove_file(&gone.1).unwrap();
    std::fs::write(&changed.1, b"something else").unwrap();
    let staged = s.file("uploads/.tmp").join(arriving.0.split('.').next().unwrap());
    std::fs::rename(&arriving.1, &staged).unwrap();
    let owners = storage(s.owner).await;
    for (name, lost, unfinished) in [(&gone.0, json!("missing"), false), (&changed.0, json!("changed"), false), (&arriving.0, Value::Null, true)] {
        let row = row(&owners, name).unwrap();
        assert_eq!((&row["lost"], &row["unfinished"]), (&lost, &json!(unfinished)), "{row}");
    }
    assert_eq!(owners["folder"], json!(std::path::absolute(s.file("uploads")).unwrap()));
    assert_eq!(overview().await, 2);

    // An admin who is not in that chat is not told its files. How many of them are missing, they
    // are: Overview counts those too.
    let admins = storage(s.admin).await;
    assert!(row(&admins, &gone.0).is_none());
    assert_eq!((&admins["hiddenPrivateFiles"], &admins["hiddenLostFiles"], &admins["folder"]), (&json!(6), &json!(2), &Value::Null));

    std::fs::write(&gone.1, b"right").unwrap();
    std::fs::write(&changed.1, b"right").unwrap();
    assert_eq!(row(&storage(s.owner).await, &gone.0).unwrap()["lost"], Value::Null);
    assert_eq!(overview().await, 0);
    assert_eq!(open(&s, &gone.0).await.0, StatusCode::OK);

    // The whole folder is away, and both pages still say the same number.
    std::fs::rename(s.file("uploads"), s.file("unplugged")).unwrap();
    assert_eq!(storage(s.admin).await["hiddenLostFiles"], 6);
    assert_eq!(overview().await, 6);
    std::fs::rename(s.file("unplugged"), s.file("uploads")).unwrap();
    assert_eq!(storage(s.admin).await["hiddenLostFiles"], 0);
    assert_eq!(overview().await, 0);
}

/// A chat that both have deleted. One of its files had been closed before, and was away with its
/// disk just then.
#[tokio::test]
async fn a_file_of_a_deleted_chat_goes_when_it_comes_back() {
    let (s, [away, other]) = with_files().await;
    s.state.upload_registry.revoke_canonical(&away.0, s.state.wdb.engine(), s.anna).await.unwrap();
    std::fs::remove_file(&away.1).unwrap();
    let room = s.state.upload_registry.get(&away.0).await.unwrap().channel_id.unwrap();
    for who in [s.anna, s.ben] {
        let (event, answer) = s.socket(who).await.ask("delete-dm", json!({"channelId": room}), &["dm-deleted", "dm-error"]).await;
        assert_eq!(event, "dm-deleted", "{answer}");
    }
    tokio::time::timeout(Duration::from_secs(20), async {
        while other.1.exists() { tokio::time::sleep(Duration::from_millis(20)).await }
    }).await.expect("the files of a chat that both deleted are erased");

    std::fs::write(&away.1, b"right").unwrap();
    look_again(&s.state).await;
    assert!(!away.1.exists());
    let log = std::fs::read_to_string(s.file("erased_message_files.jsonl")).unwrap();
    let line: Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!((&line["filename"], &line["cameBack"]), (&json!(away.0), &json!(true)));
}

/// It can be fine again in the next minute, and until then everything else works.
#[tokio::test]
async fn a_lost_file_is_on_the_list_once_and_can_still_be_closed() {
    let (s, [gone, _]) = with_files().await;
    std::fs::remove_file(&gone.1).unwrap();
    look_again(&s.state).await;
    look_again(&s.state).await;
    let registry = &s.state.upload_registry;
    assert_eq!((registry.why_lost(&gone.0).await, registry.how_many_lost().await), (Some(Lost::Missing), 1));
    // It is in a private chat that the owner is not in, so they are asked first.
    let (status, asked) = s.call("POST", "/admin/uploads/revoke", s.owner, json!({"filename": gone.0})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{asked}");
    let sure = json!({"filename": gone.0, "confirmConversationId": asked["conversationId"]});
    let (status, answer) = s.call("POST", "/admin/uploads/revoke", s.owner, sure).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!((open(&s, &gone.0).await.0, registry.how_many_lost().await), (StatusCode::GONE, 0));
}
