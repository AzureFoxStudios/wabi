//! A change in Lore waits until the one before it is through, and that takes as long as it takes.
//! In a file of its own, because it sets the time limit for the whole process.
#![cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/fake_program.rs"]
mod fake_program;
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::{body::Body, http::Request};
use member_ai_world::*;
use std::{sync::Arc, time::{Duration, Instant}};
use wabidb::domain::ChannelKind;

const LIMIT: Duration = Duration::from_secs(2);

/// Somebody's change runs longer than a request may take. What others do meanwhile in a project
/// waits behind it and is done afterwards, and is not refused as "took too long". A live backup
/// waits for the change that runs, not for those behind it.
#[tokio::test(flavor = "multi_thread")]
async fn a_change_that_waits_for_others_or_runs_long_is_not_refused() {
    std::env::set_var("WABI_HTTP_TIMEOUT_SECS", LIMIT.as_secs().to_string());
    let w = Arc::new(world().await);
    let room = w.room("Repo", ChannelKind::Lore, &[w.owner, w.admin]).await;
    let number = i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    let binary = w.file("lore-fixture");
    // Each command leaves the file "ran" and waits as long as the file "slow" says.
    fake_program::install_program(&binary, format!("#!/bin/sh\n: > '{}'\nsleep \"$(cat '{}' 2>/dev/null || echo 0)\"\nif [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\ncase \"$1\" in\n commit) printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n *) exit 0 ;;\nesac\n", w.file("ran").display(), w.file("slow").display()));
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig { enabled: true, lore_binary_path: binary, lore_data_dir: w.file("lore"), ..Default::default() }));
    lore.create_repo(number, w.owner as i64, "repo").await.unwrap();
    wabidb::engine::wabi_store::WabiStore::lore_create_repo(&*w.state.wdb, number, "repo", "embedded://repo", w.owner as i64).await.unwrap();
    let tree = lore.repo_working_tree(number).await.unwrap();
    std::fs::write(tree.join("old.txt"), "words").unwrap();
    w.state.set_lore_service(lore).await;
    std::fs::write(w.file("slow"), "1.5").unwrap();
    let app = wabi_server::app_router::build_app_router(w.state.clone());
    let ask = |who: u64, method: &str, path: &str, body: &'static str| {
        let mut request = Request::builder().method(method).uri(format!("/api/addons/lore/repos/{number}{path}"))
            .header("authorization", w.person(who)).header("content-type", "application/json").body(Body::from(body)).unwrap();
        request.extensions_mut().insert(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 3001))));
        let app = app.clone();
        tokio::spawn(async move {
            let started = Instant::now();
            (tower::ServiceExt::oneshot(app, request).await.unwrap().status().as_u16(), started.elapsed())
        })
    };

    let _ = std::fs::remove_file(w.file("ran"));
    let first = ask(w.owner, "PUT", "/files/new.txt", "words");
    // It is the first one's turn when its program runs, however slow the machine is.
    while !w.file("ran").exists() { assert!(!first.is_finished(), "{:?}", first.await); tokio::time::sleep(Duration::from_millis(5)).await; }
    // The admin waits behind the owner, and the owner's second change behind their first.
    let mut behind = vec![("the deletion", ask(w.admin, "DELETE", "/files/old.txt", "{}")), ("the upload", ask(w.owner, "PUT", "/files/second.txt", "words"))];
    tokio::time::sleep(Duration::from_millis(300)).await;
    let quiet = tokio::time::timeout(Duration::from_secs(60), w.state.instance_operations.quiesce()).await.expect("the backup came to nothing");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(first.is_finished(), "the backup did not wait for the change that ran");
    for (what, one) in &mut behind { if one.is_finished() { panic!("{what} was answered before the backup began: {:?}", one.await.unwrap()); } }
    tokio::time::sleep(LIMIT + Duration::from_secs(1)).await;
    for (what, one) in &mut behind { if one.is_finished() { panic!("{what} was answered while the backup ran: {:?}", one.await.unwrap()); } }
    drop(quiet);

    let (status, took) = first.await.unwrap();
    assert_eq!(status, 200);
    assert!(took > LIMIT, "too quick to tell anything: {took:?}");
    for (what, one) in behind {
        let (status, took) = one.await.unwrap();
        println!("{what}: {status} after {took:?}");
        assert_eq!(status, 200, "{what}");
        assert!(took > LIMIT, "too quick to tell anything: {took:?}");
    }
    assert!(!tree.join("old.txt").exists());
    assert_eq!(std::fs::read(tree.join("second.txt")).unwrap(), b"words");

    // Nobody in front of it, but it runs long itself.
    let (status, took) = ask(w.admin, "DELETE", "/files/new.txt", "{}").await.unwrap();
    assert_eq!(status, 200, "after {took:?}");
    assert!(took > LIMIT, "too quick to tell anything: {took:?}");
}
