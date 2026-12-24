//! How long 500 connected members make a room or role change take, and how long
//! everybody else has to wait for it. Not a pass or fail check; run it by hand:
//! `cargo test --release -p wabi-server --test room_news_load -- --ignored --nocapture`
#[path = "fixtures/room_news_server.rs"]
mod room_news_server;

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use room_news_server::{Client, Server};
use serde_json::json;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

/// Runs `change` and prints its time and the longest wait of somebody who
/// needs the membership gate, as every message and room entry does.
async fn measure(s: &Server, what: &str, change: impl std::future::Future<Output = ()>) {
    let done = Arc::new(AtomicBool::new(false));
    let waiting = tokio::spawn({
        let (state, done) = (s.state.clone(), done.clone());
        async move {
            let mut longest = Duration::ZERO;
            while !done.load(Ordering::Acquire) {
                let asked = Instant::now();
                drop(state.membership_gate.read().await);
                longest = longest.max(asked.elapsed());
                tokio::time::sleep(Duration::from_micros(200)).await;
            }
            longest
        }
    });
    let started = Instant::now();
    change.await;
    let took = started.elapsed();
    done.store(true, Ordering::Release);
    println!("{what:<44} {:>8.1} ms   others wait {:>8.1} ms", took.as_secs_f64() * 1e3, waiting.await.unwrap().as_secs_f64() * 1e3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a measurement, not a check"]
async fn five_hundred_members() {
    let s = Arc::new(Server::start().await);
    let members: usize = std::env::var("NEWS_MEMBERS").ok().and_then(|n| n.parse().ok()).unwrap_or(500);
    let room = |name: String, kind| { let s = s.clone(); async move { s.state.wdb.create_channel(&name, kind, s.owner, false).await.unwrap() } };
    let mut text = Vec::new();
    for at in 0..50 { text.push(room(format!("room {at}"), ChannelKind::Text).await); }
    let folder = room("folder".into(), ChannelKind::Category).await;
    let mut inside = Vec::new();
    for at in 0..20 {
        let child = room(format!("inside {at}"), ChannelKind::Text).await;
        s.put_in(&child, &folder).await;
        inside.push(child);
    }
    let voice = room("talk".into(), ChannelKind::Voice).await;
    for at in 0..20 {
        let child = room(format!("talk {at}"), ChannelKind::Voice).await;
        s.put_in(&child, &voice).await;
    }
    for at in 0..10 { s.gate(&text[at], json!("moderator")).await; }
    let mut people = Vec::new();
    for at in 0..members {
        let user = s.state.wdb.create_user(&format!("member-{at}"), None, "registered-test-hash").await.unwrap();
        if at % 2 == 0 { s.join(&voice, user).await; }
        people.push(user);
    }
    let started = Instant::now();
    let mut clients: Vec<Client> = Vec::new();
    for group in people.chunks(16) {
        let mut connecting = tokio::task::JoinSet::new();
        for user in group { let (s, user) = (s.clone(), *user); connecting.spawn(async move { s.connect(user).await }); }
        while let Some(client) = connecting.join_next().await { clients.push(client.unwrap()); }
    }
    let mut owner = s.connect(s.owner).await;
    println!("{} members connected in {:.1} s", clients.len(), started.elapsed().as_secs_f64());

    measure(&s, "nothing (the wait itself)", async { tokio::time::sleep(Duration::from_millis(300)).await }).await;
    measure(&s, "room closed to staff", s.gate(&text[20], json!("moderator"))).await;
    measure(&s, "room opened again", s.gate(&text[20], json!(null))).await;
    measure(&s, "voice room with 20 breakouts closed", s.gate(&voice, json!("moderator"))).await;
    measure(&s, "voice room with 20 breakouts opened", s.gate(&voice, json!(null))).await;
    measure(&s, "roles saved, 5 rooms need one", async {
        s.save_roles(json!({text[30].as_str(): s.kiwi, text[31].as_str(): s.kiwi, text[32].as_str(): s.kiwi, text[33].as_str(): s.kiwi, text[34].as_str(): s.kiwi})).await;
    }).await;
    let roles = format!("/server-center/members/{}/roles", people[0]);
    measure(&s, "role given to one member", async { s.ok(s.owner, "PUT", &roles, json!({"roleIds": [s.kiwi]})).await; }).await;
    measure(&s, "role taken from one member", async { s.ok(s.owner, "PUT", &roles, json!({"roleIds": []})).await; }).await;
    let batch: Vec<_> = text.iter().enumerate().map(|(at, id)| json!({"id": id, "position": 100 + at, "parentId": null})).collect();
    measure(&s, "50 rooms reordered", async {
        owner.emit("reorder-channels", json!({"channels": batch})).await;
        owner.event("channels-reordered").await;
        owner.settle().await;
    }).await;
    measure(&s, "Lore role changed", async {
        owner.emit("lore-roles-upsert", json!({"id": "tester", "name": "Tester", "capabilities": []})).await;
        owner.event("lore-roles-updated").await;
        owner.event("role-definitions-updated").await;
    }).await;
    owner.emit("create-breakout-rooms", json!({"parentChannelId": text[0]})).await;
    measure(&s, "folder with 20 rooms deleted", async { s.ok(s.owner, "DELETE", &format!("/channels/{folder}"), json!(null)).await; }).await;
    let _ = inside;
}
