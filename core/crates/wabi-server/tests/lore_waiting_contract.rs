//! Lore runs programs and packs whole projects. Nobody outside waits for that, and somebody
//! who lost their right meanwhile is given nothing. A signed link ends with its sign-in.
//! The Lore program here is a stand-in that can be told to be slow.
#![cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/fake_program.rs"]
mod fake_program;
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use std::{sync::Arc, time::{Duration, Instant}};

use axum::{body::{to_bytes, Body}, http::{Method, Request}};
use member_ai_world::*;
use serde_json::{json, Value};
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

/// Ask, and until the answer is there measure how long a change of who is in a room and a
/// sign-out would have waited. The status, the size of the answer, the longest wait, the time.
async fn while_asking(r: &Repo, method: &str, path: &str, who: &str, body: &str, meanwhile: impl std::future::Future<Output = ()>) -> (u16, usize, Duration, Duration) {
    let request = Request::builder().method(method).uri(format!("{}{path}", r.base)).header("authorization", who).header("content-type", "application/json")
        .body(Body::from(body.to_owned())).unwrap();
    let app = r.w.app.clone();
    let started = Instant::now();
    let asked = tokio::spawn(async move {
        let answer = tower::ServiceExt::oneshot(app, request).await.unwrap();
        (answer.status().as_u16(), to_bytes(answer.into_body(), 1 << 30).await.unwrap().len())
    });
    tokio::time::sleep(Duration::from_millis(150)).await;
    meanwhile.await;
    let mut longest = Duration::ZERO;
    while !asked.is_finished() {
        let waited = Instant::now();
        drop(r.w.state.membership_gate.write().await);
        drop(r.w.state.revocations.write().await);
        longest = longest.max(waited.elapsed());
        // This also writes to the disk. How long that takes says nothing about Lore.
        r.w.state.revoke_user(r.w.milo as i64).await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let took = started.elapsed();
    let (status, size) = asked.await.unwrap();
    (status, size, longest, took)
}

const SOON: Duration = Duration::from_millis(500);

/// As `while_asking`. What Lore itself saves can meet a slow disk now and then, but a mistake holds
/// others up every time. So after a long wait this asks up to three times more, for the shortest.
async fn while_asking_again(r: &Repo, method: &str, path: &str, who: &str, body: &str) -> (u16, usize, Duration, Duration) {
    let (status, size, mut longest, took) = while_asking(r, method, path, who, body, async {}).await;
    for _ in 0..3 {
        if longest <= SOON { break; }
        let (_, _, again, took) = while_asking(r, method, path, who, body, async {}).await;
        // An answer that came at once says nothing.
        if took > SOON { longest = longest.min(again); }
    }
    (status, size, longest, took)
}

/// A project of some size that hardly gets smaller by packing.
fn fill(r: &Repo) {
    let mut noise = 88_172_645_463_325_252_u64;
    for file in 0..12 {
        let bytes: Vec<u8> = (0..1_500_000 / 8).flat_map(|_| { noise ^= noise << 13; noise ^= noise >> 7; noise ^= noise << 17; noise.to_le_bytes() }).collect();
        std::fs::write(r.tree.join(format!("part-{file}.bin")), bytes).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn packing_a_big_project_holds_nobody_up_and_gives_a_banned_person_nothing() {
    let r = repo().await;
    fill(&r);
    let hana = r.w.person(r.w.hana);
    let (status, size, longest, took) = while_asking_again(&r, "GET", "/archive", &hana, "").await;
    println!("packed {size} bytes in {took:?}; the longest wait of others was {longest:?}");
    assert_eq!(status, 200);
    assert!(size > 15_000_000);
    assert!(took > SOON, "too quick to tell anything: {took:?}");
    assert!(longest < SOON, "everybody waited {longest:?} for a project of {size} bytes");
    let (status, size, ..) = while_asking(&r, "GET", "/archive", &hana, "", ban(&r.w, r.w.hana)).await;
    assert_ne!(status, 200, "a banned person got a project of {size} bytes");
}

/// The program needs most of a second for each command.
#[tokio::test(flavor = "multi_thread")]
async fn no_lore_request_lets_others_wait_for_the_lore_program() {
    let r = repo().await;
    std::fs::write(r.tree.join("a.txt"), "words").unwrap();
    std::fs::write(r.w.file("slow"), "0.8").unwrap();
    let owner = r.w.person(r.w.owner);
    let mut slow = 0;
    let mut waited = vec![];
    for (method, path, body) in [
        ("GET", "/files", ""), ("GET", "/manifest", ""), ("GET", "/branches", ""), ("GET", "/files/a.txt", ""), ("GET", "/files/a.txt?revision=abcdef0123456789abcdef0123456789", ""),
        ("GET", "/diff/a.txt?from=a&to=b", ""), ("GET", "/history", ""),
        ("PUT", "/files/b.txt?stage_only=true", "words"), ("PUT", "/files/c.txt", "words"), ("POST", "/snapshot", r#"{"message":"m"}"#), ("DELETE", "/files/c.txt", "{}"),
        ("POST", "/lock/a.txt", ""), ("DELETE", "/lock/a.txt", ""), ("POST", "/branches", r#"{"name":"side"}"#), ("POST", "/branches/side/merge", ""),
        ("POST", "/review/side/approve", ""), ("POST", "/review/side/reject", ""), ("DELETE", "?mode=delete", ""),
    ] {
        let (status, size, longest, took) = while_asking_again(&r, method, path, &owner, body).await;
        println!("{method} {path}: {status}, {size} bytes in {took:?}, others waited {longest:?}");
        assert!(![404, 405].contains(&status) || path.contains("revision="), "{method} {path}: {status}");
        if took > SOON { slow += 1; }
        if longest > SOON { waited.push(format!("{method} {path}: {longest:?}")); }
    }
    assert!(slow >= 12, "only {slow} requests met the program");
    assert!(waited.is_empty(), "everybody waited: {waited:#?}");
}

/// Two changes one after the other: the second waits for the first, and is asked for its right
/// after that wait, not before it.
#[tokio::test(flavor = "multi_thread")]
async fn a_change_that_waited_for_another_one_is_asked_again() {
    let r = repo().await;
    std::fs::write(r.w.file("slow"), "1").unwrap();
    let put = |who: String, name: &'static str| {
        let request = Request::builder().method("PUT").uri(format!("{}/files/{name}", r.base)).header("authorization", who).body(Body::from("words")).unwrap();
        let app = r.w.app.clone();
        tokio::spawn(async move { tower::ServiceExt::oneshot(app, request).await.unwrap().status().as_u16() })
    };
    let first = put(r.w.person(r.w.owner), "first.txt");
    tokio::time::sleep(Duration::from_millis(300)).await;
    let second = put(r.w.person(r.w.admin), "second.txt");
    tokio::time::sleep(Duration::from_millis(300)).await;
    ban(&r.w, r.w.admin).await;
    assert_eq!(first.await.unwrap(), 200);
    assert_ne!(second.await.unwrap(), 200);
    assert!(!r.tree.join("second.txt").exists(), "a banned person's file was stored");
}

/// A change that began before a ban is finished, so that the project is whole. The
/// person who is banned by then hears nothing more about it.
#[tokio::test(flavor = "multi_thread")]
async fn a_change_that_a_ban_overtakes_is_finished_and_not_answered() {
    let r = repo().await;
    std::fs::write(r.w.file("slow"), "0.6").unwrap();
    let admin = r.w.person(r.w.admin);
    // Changes of other tests in this file stand in the same line, so not after a fixed time.
    let ran = r.w.file("ran");
    std::fs::remove_file(&ran).unwrap();
    let once_it_runs = async {
        for _ in 0..2000 {
            if ran.exists() { break; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        ban(&r.w, r.w.admin).await;
    };
    let (status, ..) = while_asking(&r, "PUT", "/files/mine.txt", &admin, "words", once_it_runs).await;
    assert!([401, 403].contains(&status), "a banned person got {status}");
    assert_eq!(std::fs::read(r.tree.join("mine.txt")).unwrap(), b"words");
    let (_, told) = r.w.call(Method::GET, &format!("{}/changes", r.base), &r.w.person(r.w.owner), Value::Null).await;
    assert!(told.to_string().contains("mine.txt"), "it is written down: {told}");
}

/// Somebody who sends many changes at once waits behind themselves, not in front of others.
#[tokio::test(flavor = "multi_thread")]
async fn many_changes_of_one_person_do_not_push_back_somebody_elses() {
    let r = repo().await;
    std::fs::write(r.w.file("slow"), "0.2").unwrap();
    let put = |who: String, name: String| {
        let request = Request::builder().method("PUT").uri(format!("{}/files/{name}", r.base)).header("authorization", who).body(Body::from("words")).unwrap();
        let app = r.w.app.clone();
        tokio::spawn(async move { (tower::ServiceExt::oneshot(app, request).await.unwrap().status().as_u16(), Instant::now()) })
    };
    let many: Vec<_> = (0..12).map(|file| put(r.w.person(r.w.owner), format!("many-{file}.txt"))).collect();
    tokio::time::sleep(Duration::from_millis(150)).await;
    let (status, done) = put(r.w.person(r.w.admin), "one.txt".into()).await.unwrap();
    assert_eq!(status, 200);
    let mut later = 0;
    for asked in many {
        let (status, at) = asked.await.unwrap();
        assert_eq!(status, 200, "none is refused");
        if at > done { later += 1; }
    }
    assert!(later >= 9, "the admin waited for {} of 12 changes", 12 - later);
}

/// A chat can be linked to a Lore room that not everybody in the chat may see.
#[tokio::test]
async fn a_chat_does_not_name_the_hidden_lore_room_it_is_linked_to() {
    let r = repo().await;
    let w = &r.w;
    let number = |room: &str| i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    let chat = w.room("chat", ChannelKind::Text, &[w.owner, w.milo]).await;
    let hidden: i64 = r.base.rsplit('/').next().unwrap().parse().unwrap();
    let (status, answer) = w.call(Method::PUT, &format!("/server-center/channel-gates/ch_{hidden:x}"), &w.person(w.owner), json!({"minRole": "admin"})).await;
    assert_eq!(status, 200, "{answer}");
    let path = format!("/addons/lore/binding/{}", number(&chat));
    let (status, answer) = w.call(Method::PUT, &path, &w.person(w.owner), json!({"repo_channel_id": hidden, "path": "/secret-folder", "mode": "none"})).await;
    assert_eq!(status, 200, "{answer}");
    let message = w.state.wdb.send_message(&chat, w.owner, "see this", false, &[]).await.unwrap();
    w.state.wdb.lore_record_promote(&wabidb::projections::lore::LorePromoteRecord {
        message_id: message.clone(), channel_id: number(&chat), repo_channel_id: hidden, file_url: "/uploads/a.png".into(), file_name: "a.png".into(),
        path: "/secret-folder/a.png".into(), branch: "main".into(), mode: "direct".into(), revision_hash: "abc".into(), pending_review: false,
        review_branch: None, promoted_by: w.owner as i64, timestamp_micros: 1,
    }).await.unwrap();
    let kept = format!("/addons/lore/promotes/{message}");
    let (_, own) = w.call(Method::GET, &path, &w.person(w.owner), Value::Null).await;
    assert_eq!(own["binding"]["repo_channel_id"], json!(hidden), "{own}");
    assert_eq!(w.call(Method::GET, &kept, &w.person(w.owner), Value::Null).await.1["promotes"][0]["repo_channel_id"], json!(hidden));
    assert_eq!(w.call(Method::GET, &kept, &w.person(w.milo), Value::Null).await, (200, json!({"promotes": []})));
    let (status, theirs) = w.call(Method::GET, &path, &w.person(w.milo), Value::Null).await;
    assert_eq!((status, &theirs), (200, &json!({"binding": null})));
    // Nor does an attempt to put a file there.
    let file = wabidb::projections::messages::FileAttachmentRecord { file_url: "/uploads/a.png".into(), file_name: "a.png".into(), file_size: 5 };
    let shared = w.state.wdb.send_message(&chat, w.owner, "a file", false, &[file]).await.unwrap();
    let ask = json!({"message_id": shared, "file_url": "/uploads/a.png"});
    let linked = w.call(Method::POST, "/addons/lore/promote/from-message", &w.person(w.milo), ask.clone()).await;
    assert_eq!(linked.0, 400, "{linked:?}");
    // The room is gone: it is still nobody's business that it was there.
    w.state.wdb.delete_channel(&format!("ch_{hidden:x}"), w.owner).await.unwrap();
    assert_eq!(w.call(Method::GET, &path, &w.person(w.milo), Value::Null).await, (200, json!({"binding": null})));
    assert_eq!(w.call(Method::GET, &kept, &w.person(w.milo), Value::Null).await, (200, json!({"promotes": []})));
}

/// The link in an address opens the file without a sign-in, so it must end with the one it came from.
#[tokio::test]
async fn a_signed_link_ends_with_the_sign_in_it_was_made_with() {
    let r = repo().await;
    std::fs::write(r.tree.join("a.txt"), "words").unwrap();
    let w = &r.w;
    let link = |who: String| {
        let r = &r;
        async move {
            let (status, answer) = w.call(Method::GET, &format!("{}/signed-url?path=a.txt", r.base), &who, Value::Null).await;
            assert_eq!(status, 200, "{answer}");
            answer["url"].as_str().unwrap().strip_prefix("/api").unwrap().to_owned()
        }
    };
    let open = |link: String| async move {
        tower::ServiceExt::oneshot(w.app.clone(), Request::builder().uri(link).body(Body::empty()).unwrap()).await.unwrap().status().as_u16()
    };

    let (old, other) = (link(w.person(w.hana)).await, link(w.person(w.admin)).await);
    assert_eq!(open(old.clone()).await, 200);
    // Signed out everywhere, which a new password does too.
    w.state.revoke_user(w.hana as i64).await.unwrap();
    assert_ne!(open(old).await, 200, "the link lives on after \"sign out everywhere\"");
    assert_eq!(open(other.clone()).await, 200, "somebody else's link goes on");
    ban(w, w.admin).await;
    assert_ne!(open(other).await, 200);

    // One device signed out: only the link of that one ends.
    let device = |sign_in: &str| {
        let now = chrono::Utc::now().timestamp();
        let claims = wabi_server::auth_extractor::JwtClaims { sub: w.owner.to_string(), username: "owner".into(), is_guest: false, exp: now + 900, iat: now, jti: format!("{sign_in}.{}", uuid::Uuid::new_v4()), stepup: false, token_type: "access".into() };
        format!("Bearer {}", jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &jsonwebtoken::EncodingKey::from_secret(w.state.config.jwt_secret.as_bytes())).unwrap())
    };
    let (phone, desk) = (device("aaaa-1"), device("bbbb-2"));
    let (by_phone, by_desk) = (link(phone.clone()).await, link(desk).await);
    assert_eq!(w.call(Method::POST, "/auth/logout", &phone, json!({})).await.0, 200);
    assert_ne!(open(by_phone).await, 200, "the link of a signed-out device");
    assert_eq!(open(by_desk.clone()).await, 200);
    // Nobody makes one link into another.
    for (from, to) in [("bbbb-2", "cccc-3"), ("a.txt", "b.txt")] {
        assert!(by_desk.contains(from), "{by_desk}");
        assert_ne!(open(by_desk.replace(from, to)).await, 200);
    }

    let room = format!("ch_{:x}", r.base.rsplit('/').next().unwrap().parse::<i64>().unwrap());
    let bot = w.bot("reader", &[&room]).await;
    let by_bot = link(bot.key.clone()).await;
    assert_eq!(open(by_bot.clone()).await, 200);
    w.state.bot_registry.rotate(bot.id).await.unwrap().unwrap();
    assert_ne!(open(by_bot).await, 200, "the link of a bot lives on after its new key");
}
