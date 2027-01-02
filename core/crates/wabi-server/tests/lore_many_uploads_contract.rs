//! How much of the disk uploads take that wait for their turn. In a file of its own, because
//! it sets the folder for temporary files and the time limit for the whole process.
#![cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/fake_program.rs"]
mod fake_program;
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::{body::Body, http::Request};
use member_ai_world::*;
use std::{sync::Arc, time::Duration};
use wabidb::domain::ChannelKind;

// GOOD TEST. Caught: an upload that waited behind a live backup was refused with 408. Fixed in
//   941ecb092.
/// One change in Lore comes after the other, so what arrives together waits. It waits at the
/// door: only two files of each person lie in the folder for temporary files.
#[tokio::test(flavor = "multi_thread")]
async fn uploads_that_wait_do_not_fill_the_disk_and_none_is_lost() {
    let temporary = tempfile::tempdir().unwrap();
    std::env::set_var("TMPDIR", temporary.path());
    std::env::set_var("WABI_HTTP_TIMEOUT_SECS", "3");
    let w = Arc::new(world().await);
    let room = w.room("Repo", ChannelKind::Lore, &[w.owner, w.admin]).await;
    let number = i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    let binary = w.file("lore-fixture");
    fake_program::install_program(&binary, "#!/bin/sh\nsleep 0.15\nif [ \"$1\" = \"--offline\" ]; then shift 2; fi\ncase \"$1\" in\n commit) printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n *) exit 0 ;;\nesac\n".to_owned());
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig { enabled: true, lore_binary_path: binary, lore_data_dir: w.file("lore"), ..Default::default() }));
    lore.create_repo(number, w.owner as i64, "repo").await.unwrap();
    wabidb::engine::wabi_store::WabiStore::lore_create_repo(&*w.state.wdb, number, "repo", "embedded://repo", w.owner as i64).await.unwrap();
    let tree = lore.repo_working_tree(number).await.unwrap();
    w.state.set_lore_service(lore).await;
    let app = wabi_server::app_router::build_app_router(w.state.clone());

    const SIZE: usize = 1 << 20;
    let sent: Vec<_> = (0..14).map(|at| {
        let who = if at == 13 { w.admin } else { w.owner };
        let mut request = Request::put(format!("/api/addons/lore/repos/{number}/files/part-{at}.bin")).header("authorization", w.person(who)).body(Body::from(vec![at as u8; SIZE])).unwrap();
        request.extensions_mut().insert(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 3001))));
        let app = app.clone();
        tokio::spawn(async move { tower::ServiceExt::oneshot(app, request).await.unwrap().status().as_u16() })
    }).collect();
    // A live backup does not wait for what stands at the door, only for what runs.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let quiet = tokio::time::timeout(Duration::from_secs(10), w.state.instance_operations.quiesce()).await;
    assert!(quiet.is_ok(), "the uploads that wait hold up a live backup");
    assert!(sent.iter().filter(|sent| !sent.is_finished()).count() >= 6, "nothing waited any more");
    // Meanwhile it is the turn of some. The time the backup takes is not theirs: nobody is refused for it.
    // It lasts longer than the time of one request, and that is enough for a slow machine's hiccups.
    tokio::time::sleep(Duration::from_secs(4)).await;
    drop(quiet);
    let mut most = 0;
    while !sent.iter().all(|sent| sent.is_finished()) {
        let lying: u64 = std::fs::read_dir(temporary.path()).unwrap().flatten().filter_map(|entry| entry.metadata().ok()).filter(|found| found.is_file()).map(|found| found.len()).sum();
        most = most.max(lying);
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    for (at, sent) in sent.into_iter().enumerate() {
        assert_eq!(sent.await.unwrap(), 200, "part {at}");
        assert_eq!(std::fs::read(tree.join(format!("part-{at}.bin"))).unwrap(), vec![at as u8; SIZE]);
    }
    println!("at most {most} bytes waited in the folder for temporary files");
    assert!(most <= 4 * SIZE as u64, "{} files of two people waited on the disk at once", most as f64 / SIZE as f64);
}
