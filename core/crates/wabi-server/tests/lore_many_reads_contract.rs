//! Many reads of one person at once. In a file of its own: all changes of one process stand in
//! one line, so another test's would be measured with it. The Lore program is a stand-in.
#![cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/fake_program.rs"]
mod fake_program;
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use std::{sync::Arc, time::{Duration, Instant}};

use axum::{body::Body, http::Request};
use member_ai_world::*;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

struct Repo {
    w: Arc<World>,
    tree: std::path::PathBuf,
    base: String,
}

async fn repo() -> Repo {
    let w = Arc::new(world().await);
    let room = w.room("Repo", ChannelKind::Lore, &[w.owner, w.admin, w.hana]).await;
    let number = i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    let binary = w.file("lore-fixture");
    // Each command leaves the file "ran" and waits as long as the file "slow" says.
    fake_program::install_program(&binary, format!("#!/bin/sh\n: > '{}'\nsleep \"$(cat '{}' 2>/dev/null || echo 0)\"\nif [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\ncase \"$1\" in\n commit) printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n *) exit 0 ;;\nesac\n", w.file("ran").display(), w.file("slow").display()));
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig { enabled: true, lore_binary_path: binary, lore_data_dir: w.file("lore"), ..Default::default() }));
    lore.create_repo(number, w.owner as i64, "repo").await.unwrap();
    wabidb::engine::wabi_store::WabiStore::lore_create_repo(&*w.state.wdb, number, "repo", "embedded://repo", w.owner as i64).await.unwrap();
    let tree = lore.repo_working_tree(number).await.unwrap();
    w.state.set_lore_service(lore).await;
    Repo { w, tree, base: format!("/addons/lore/repos/{number}") }
}

const SOON: Duration = Duration::from_millis(500);

/// Somebody who reads very much at once waits behind themselves too. None of it is refused,
/// what waits holds nothing, and it is asked again whether it may when its turn comes.
#[tokio::test(flavor = "multi_thread")]
async fn many_reads_of_one_person_do_not_push_back_somebody_elses_change() {
    let r = repo().await;
    std::fs::write(r.tree.join("a.txt"), "words").unwrap();
    std::fs::write(r.w.file("slow"), "0.1").unwrap();
    let ask = |method: &'static str, who: String, path: String| {
        let request = Request::builder().method(method).uri(path).header("authorization", who).body(Body::from("words")).unwrap();
        let app = r.w.app.clone();
        tokio::spawn(async move { (tower::ServiceExt::oneshot(app, request).await.unwrap().status().as_u16(), Instant::now()) })
    };
    let read = |who: u64, at: usize| ask("GET", r.w.person(who), format!("{}{}", r.base, ["/files", "/manifest", "/branches", "/diff/a.txt?from=a&to=b"][at % 4]));
    let many: Vec<_> = (0..40).map(|at| read(r.w.hana, at)).collect();
    tokio::time::sleep(Duration::from_millis(150)).await;
    // What waits holds neither who is in a room nor the sign-ins.
    let waited = Instant::now();
    drop(r.w.state.membership_gate.write().await);
    r.w.state.revoke_user(r.w.milo as i64).await.unwrap();
    assert!(waited.elapsed() < SOON, "{:?}", waited.elapsed());
    let (status, done) = ask("PUT", r.w.person(r.w.admin), format!("{}/files/one.txt", r.base)).await.unwrap();
    assert_eq!(status, 200);
    let mut later = 0;
    for asked in many {
        let (status, at) = asked.await.unwrap();
        assert_eq!(status, 200, "none is refused");
        if at > done { later += 1; }
    }
    assert!(later >= 25, "the admin's change waited for {} of 40 reads", 40 - later);

    // Banned while most of it waits: that is not answered any more.
    let many: Vec<_> = (0..20).map(|at| read(r.w.hana, at)).collect();
    tokio::time::sleep(Duration::from_millis(250)).await;
    ban(&r.w, r.w.hana).await;
    let mut given = 0;
    for asked in many { if asked.await.unwrap().0 == 200 { given += 1; } }
    assert!(given <= 6, "a banned person was given {given} answers");
}
