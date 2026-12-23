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
use wabidb::domain::ChannelKind;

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
    // Each command waits as long as the file "slow" says.
    fake_program::install_program(&binary, format!("#!/bin/sh\nsleep \"$(cat '{}' 2>/dev/null || echo 0)\"\nif [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\ncase \"$1\" in\n commit) printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n *) exit 0 ;;\nesac\n", w.file("slow").display()));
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
        r.w.state.revoke_user(r.w.milo as i64).await.unwrap();
        longest = longest.max(waited.elapsed());
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let took = started.elapsed();
    let (status, size) = asked.await.unwrap();
    (status, size, longest, took)
}

const SOON: Duration = Duration::from_millis(500);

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
    let (status, size, longest, took) = while_asking(&r, "GET", "/archive", &hana, "", async {}).await;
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
        let (status, size, longest, took) = while_asking(&r, method, path, &owner, body, async {}).await;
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
