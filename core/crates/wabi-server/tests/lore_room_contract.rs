//! Files of a project leave room on the disk for the database (`api/lore_room.rs`). The room is set for
//! the whole process, so this is one test in a file of its own.
#![cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;
#[path = "fixtures/lore_repo.rs"]
mod lore_repo;

use std::sync::{atomic::{AtomicUsize, Ordering}, Arc};

use axum::{body::Body, http::Request};
use lore_repo::*;
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::upload_limits::{reserve_for_tests, room_for_tests};

const FULL: (u16, &str) = (507, "server_full");

async fn put(r: &Repo, path: &str, body: Body) -> (u16, String) {
    let request = Request::put(format!("{}{path}", r.base)).header("authorization", r.w.person(r.w.owner)).body(body).unwrap();
    let answer = r.w.app.clone().oneshot(request).await.unwrap();
    let status = answer.status().as_u16();
    let told: Value = serde_json::from_slice(&axum::body::to_bytes(answer.into_body(), 1 << 20).await.unwrap()).unwrap_or_default();
    (status, told["code"].as_str().unwrap_or_default().into())
}

/// So many pieces of so many bytes, and how many of them were asked for.
fn counted(begun: &Arc<AtomicUsize>, pieces: usize, bytes: usize) -> Body {
    let begun = begun.clone();
    Body::from_stream(futures::stream::iter((0..pieces).map(move |_| {
        begun.fetch_add(1, Ordering::AcqRel);
        Ok::<_, std::io::Error>(vec![b'b'; bytes])
    })))
}

#[tokio::test]
async fn files_of_a_project_leave_room_for_the_database() {
    let r = repo().await;
    let owner = r.w.person(r.w.owner);
    // How full the disk of this computer is plays no part.
    reserve_for_tests(1);
    assert_eq!(r.send(&owner, json!({"message": "start"}), &[("a.txt", "a1"), ("old.txt", "o")]).await.0, 200);
    let refused = (FULL.0, FULL.1.to_string());

    // Lore keeps a file three times, so 600 bytes need 1,800.
    room_for_tests(1_500);
    assert_eq!(put(&r, "/files/b.txt", Body::from(vec![b'b'; 600])).await, refused);
    let pieces = futures::stream::iter((0..6).map(|_| Ok::<_, std::io::Error>(vec![b'b'; 100])));
    assert_eq!(put(&r, "/files/b.txt", Body::from_stream(pieces)).await, refused, "nobody said how long it is");
    assert_eq!(put(&r, "/files/b.txt?stageOnly=true", Body::from(vec![b'b'; 600])).await, refused, "files that wait are files too");

    // Who says how long it is hears it before a byte is sent.
    let begun = Arc::new(AtomicUsize::new(0));
    let request = Request::put(format!("{}/files/b.txt", r.base)).header("authorization", r.w.person(r.w.owner))
        .header("content-length", "600").body(counted(&begun, 6, 100)).unwrap();
    assert_eq!(r.w.app.clone().oneshot(request).await.unwrap().status().as_u16(), 507);
    assert_eq!(begun.load(Ordering::Acquire), 0);

    // Nobody said it, and it fits at first: the next look comes after 8 MB.
    room_for_tests(20_000_000);
    assert_eq!(put(&r, "/files/b.bin", counted(&begun, 40, 1 << 20)).await, refused);
    assert!((9..=11).contains(&begun.load(Ordering::Acquire)), "{begun:?} of 40 were read");

    // What counts is what comes out of the archive, not how small it is packed.
    let large = "c".repeat(200_000);
    room_for_tests(100_000);
    let archive = packed(json!({"message": "m"}), &[("c.txt", &large)]);
    assert!(archive.len() < 2_000, "{}", archive.len());
    let (status, told) = r.send(&owner, json!({"message": "m"}), &[("c.txt", &large)]).await;
    assert_eq!((status, told["code"].as_str()), (FULL.0, Some(FULL.1)), "{told}");
    assert_eq!(r.files(), map(&[("a.txt", "a1"), ("old.txt", "o")]), "nothing of it is there");
    assert!(r.tidy());

    // One that is still arriving counts for the next one, and only as long as it is on its way.
    room_for_tests(1_500);
    let (taken, first_is_there) = tokio::sync::oneshot::channel();
    let (go_on, wait) = tokio::sync::oneshot::channel::<()>();
    let first = futures::stream::iter([Ok::<_, std::io::Error>(vec![b's'; 400])]);
    let pieces = futures::StreamExt::chain(first, futures::stream::once(async move {
        taken.send(()).unwrap();
        wait.await.unwrap();
        Ok(Vec::new())
    }));
    let arriving = put(&r, "/files/slow.txt", Body::from_stream(pieces));
    let meanwhile = async {
        first_is_there.await.unwrap();
        assert_eq!(put(&r, "/files/d.txt", Body::from(vec![b'd'; 200])).await, refused, "1,200 of 1,500 are spoken for");
        go_on.send(()).unwrap();
    };
    let (slow, ()) = tokio::join!(arriving, meanwhile);
    assert_eq!(slow.0, 200, "{slow:?}");
    assert_eq!(put(&r, "/files/d.txt", Body::from(vec![b'd'; 200])).await.0, 200);

    // A file that waits lies there once. Its version needs the other two.
    room_for_tests(u64::MAX);
    assert_eq!(put(&r, "/files/b.txt?stageOnly=true", Body::from(vec![b'b'; 600])).await.0, 200);
    let snapshot = || r.raw("POST", "/snapshot", &owner, json!({"message": "s"}).to_string().into_bytes());
    room_for_tests(1_199);
    assert_eq!(snapshot().await.0, 507);
    room_for_tests(1_200);
    let (status, told) = snapshot().await;
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&told));

    // The sync program on a real line: one file is refused, and the rest of the round goes on.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = wabi_sync::api::WabiClient::new(&format!("http://{}", listener.local_addr().unwrap()), owner.strip_prefix("Bearer ").unwrap());
    let app = axum::Router::new().nest("/api", r.w.app.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app.into_make_service_with_connect_info::<std::net::SocketAddr>()).await.unwrap() });
    room_for_tests(20_000_000);
    // The answer comes before the file was read. It has to arrive each time.
    for _ in 0..20 {
        match client.upload(r.number, "large.bin", vec![b'l'; 30_000_000], "m", None).await.unwrap() {
            wabi_sync::api::UploadOutcome::Refused(refusal) => assert_eq!(refusal.status, 507, "{refusal}"),
            other => panic!("{other:?}"),
        }
    }
    assert!(matches!(client.upload(r.number, "small.txt", b"s".to_vec(), "m", None).await.unwrap(), wabi_sync::api::UploadOutcome::Ok { .. }));
    server.abort();

    // Below the reserve nothing comes in. What is there can be read and taken away.
    room_for_tests(u64::MAX);
    reserve_for_tests(u64::MAX);
    assert_eq!(put(&r, "/files/e.txt", Body::from("e")).await, refused);
    assert_eq!(r.raw("GET", "/files/a.txt", &owner, vec![]).await, (200, b"a1".to_vec()));
    let (status, told) = r.send(&owner, json!({"message": "less", "remove": ["old.txt"]}), &[]).await;
    assert_eq!(status, 200, "{told}");
    assert!(!r.files().contains_key("old.txt"));
    assert_eq!(r.send(&owner, json!({"message": "more"}), &[("f.txt", "f")]).await.0, 507);
    let empty = r.w.room("Empty", wabidb::domain::ChannelKind::Lore, &[r.w.owner]).await;
    let import = json!({"channel_id": i64::from_str_radix(empty.strip_prefix("ch_").unwrap(), 16).unwrap(), "upstream_url": "https://example.org/a.git", "name": "a"});
    let (status, told) = r.w.call(axum::http::Method::POST, "/addons/lore/repos/import", &owner, import).await;
    assert_eq!((status, told["code"].as_str()), (507, Some(FULL.1)), "{told}");
}
