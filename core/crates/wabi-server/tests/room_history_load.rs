//! How long pages, jumps and pins take in a room with 100,000 messages. Not a
//! pass or fail check; run it by hand:
//! `cargo test --release -p wabi-server --test room_history_load -- --ignored --nocapture`
//! `HISTORY_DATA` names an empty folder to leave the filled server in, for a look with the app.
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;

use private_chat_server::Server;
use serde_json::{json, Value};
use std::time::Instant;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a measurement, not a check"]
async fn a_hundred_thousand_messages() {
    let count: usize = std::env::var("HISTORY_MESSAGES").ok().and_then(|n| n.parse().ok()).unwrap_or(100_000);
    let s = Server::start().await;
    let room = s.state.wdb.create_channel("long", ChannelKind::Text, s.owner, false).await.unwrap();
    let started = Instant::now();
    let mut said = Vec::with_capacity(count);
    while said.len() < count {
        let batch = (0..200.min(count - said.len())).map(|n| {
            let (s, room, text) = (&s, &room, format!("line {}: a sentence of about the usual length", said.len() + n));
            async move { s.say(room, s.owner, &text).await }
        });
        said.extend(futures::future::join_all(batch).await);
    }
    println!("{count} messages written in {:.1} s", started.elapsed().as_secs_f64());

    let mut owner = s.socket(s.owner).await;
    let mut ask = async |what: &str, event: &str, more: Value, answers: &[&str]| {
        let mut request = json!({"channelId": room, "requestId": "r"});
        for (key, value) in more.as_object().unwrap() { request[key] = value.clone(); }
        let mut times = Vec::new();
        let mut rows = 0;
        for _ in 0..9 {
            let asked = Instant::now();
            let (_, answer) = owner.ask(event, request.clone(), answers).await;
            times.push(asked.elapsed().as_secs_f64() * 1e3);
            rows = answer["messages"].as_array().map_or(0, Vec::len);
        }
        let first = times[0];
        times.sort_by(f64::total_cmp);
        println!("{what:<32} {rows:>4} rows   first {first:>7.1} ms   middle {:>7.1} ms", times[4]);
    };
    let page: &[&str] = &["history-loaded", "history-error"];
    ask("the latest page", "load-history", json!({"limit": 50}), page).await;
    ask("back from the end", "load-history", json!({"limit": 50, "beforeMessageId": said[count - 60]}), page).await;
    ask("back from the middle", "load-history", json!({"limit": 50, "beforeMessageId": said[count / 2]}), page).await;
    ask("back from near the beginning", "load-history", json!({"limit": 50, "beforeMessageId": said[60]}), page).await;
    ask("on from near the beginning", "load-history", json!({"limit": 50, "afterMessageId": said[60]}), page).await;
    ask("a jump to the middle", "load-history", json!({"limit": 50, "aroundMessageId": said[count / 2]}), page).await;
    s.state.wdb.toggle_message_pin(&said[10], s.owner).await.unwrap();
    ask("the pins", "load-pins", json!({}), &["pins-loaded", "pins-error"]).await;

    if let Ok(folder) = std::env::var("HISTORY_DATA") {
        let from = s.dir.path().to_owned();
        let copied = std::process::Command::new("cp").arg("-a").arg(format!("{}/.", from.display())).arg(&folder).status().unwrap();
        assert!(copied.success());
        println!("room {room} left in {folder}");
    }
}
