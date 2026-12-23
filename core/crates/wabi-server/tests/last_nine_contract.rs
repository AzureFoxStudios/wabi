//! What the final review of 24 December 2026 left open or only suspected
//! (docs/audits/2026-12-24-final-review.md, "The last nine"). The points about old bot
//! keys, attachments, connected AI apps and Lore are in the contracts of those parts.
//! Made-up accounts on throwaway servers.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::{socket_client::Client, *};
use serde_json::{json, Value};
use std::time::Duration;
use wabidb::domain::ChannelKind;

// ── How long a voice room inside another keeps its chat ─────────────────────

async fn keeps(w: &World, room: &str) -> String {
    let (status, said) = w.call(Method::GET, &format!("/channels/{room}/retention"), &w.person(w.owner), Value::Null).await;
    assert_eq!(status, 200, "{said}");
    said["epochs"].as_array().unwrap().last().unwrap()["label"].as_str().unwrap().to_owned()
}

async fn keep(w: &World, room: &str, label: &str) {
    let (status, said) = w.call(Method::PUT, &format!("/channels/{room}/retention"), &w.person(w.admin), json!({"retention": label})).await;
    assert_eq!(status, 200, "{said}");
}

async fn put_inside(w: &World, room: &str, parent: &str) {
    wabidb::engine::wabi_store::WabiStore::update_channel(&*w.state.wdb, room, &json!({"parent_id": parent}), w.owner).await.unwrap();
}

async fn voice(w: &World, name: &str, inside: Option<&str>) -> String {
    let room = w.room(name, ChannelKind::Voice, &[w.owner, w.admin, w.hana]).await;
    if let Some(parent) = inside {
        put_inside(w, &room, parent).await;
    }
    room
}

/// After a restart nobody knows any more which rooms are breakout rooms. What is said in
/// one is still not kept longer than the voice room allows.
#[tokio::test]
async fn open_breakout_rooms_follow_a_shorter_time_also_after_a_restart() {
    let w = world().await;
    let above = voice(&w, "stage", None).await;
    keep(&w, &above, "7d").await;
    let app = with_sockets(&w);
    let mut admin = socket(&w, &app, w.admin).await;
    admin.emit("create-breakout-rooms", json!({"parentChannelId": above, "roomCount": 2})).await;
    let made = admin.event("breakout-rooms-created").await;
    let rooms: Vec<String> = made["rooms"].as_array().unwrap().iter().map(|room| room["id"].as_str().unwrap().to_owned()).collect();
    let w = w.after_a_crash().await;
    keep(&w, &above, "live").await;
    for room in &rooms {
        assert_eq!(keeps(&w, room).await, "live");
        assert_eq!(w.call(Method::POST, "/messages", &w.person(w.hana), json!({"channel_id": room, "content": "between us"})).await.0, 200);
        assert!(wabidb::engine::wabi_store::WabiStore::list_messages(&*w.state.wdb, room, 10).await.unwrap().is_empty(), "it was kept");
    }
    keep(&w, &above, "30d").await;
    for room in &rooms {
        assert_eq!(keeps(&w, room).await, "live", "longer again only when somebody says so for the room");
    }
}

/// A voice room somebody put inside another one: it follows when the outer one keeps
/// messages shorter than it does, and in no other case.
#[tokio::test]
async fn a_voice_room_inside_another_is_only_ever_made_shorter() {
    let w = world().await;
    let above = voice(&w, "stage", None).await;
    keep(&w, &above, "90d").await;
    let (short, long, deep) = (voice(&w, "short", Some(&above)).await, voice(&w, "long", Some(&above)).await, voice(&w, "deep", None).await);
    put_inside(&w, &deep, &long).await;
    let beside = voice(&w, "beside", None).await;
    for (room, label) in [(&short, "1h"), (&long, "forever"), (&deep, "30d"), (&beside, "30d")] { keep(&w, room, label).await; }

    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    keep(&w, &above, "7d").await;
    let now = async || [keeps(&w, &short).await, keeps(&w, &long).await, keeps(&w, &deep).await, keeps(&w, &beside).await];
    assert_eq!(now().await, ["1h", "7d", "7d", "30d"]);
    hana.settle().await;
    let mut told: Vec<&str> = hana.events.iter().filter(|event| event[0] == "channel-updated").map(|event| event[1]["channelId"].as_str().unwrap()).collect();
    told.sort();
    let mut changed = [above.as_str(), &long, &deep];
    changed.sort();
    assert_eq!(told, changed, "the open apps hear of the rooms that changed and of no other");

    keep(&w, &above, "forever").await;
    assert_eq!(now().await, ["1h", "7d", "7d", "30d"], "longer above changes nothing below");
    // What somebody says for the inner room itself holds until the outer one changes.
    keep(&w, &long, "60d").await;
    assert_eq!(keeps(&w, &long).await, "60d");
    keep(&w, &above, "live").await;
    assert_eq!(now().await, ["live", "live", "live", "30d"]);
}

/// While the breakout rooms are known they follow both ways, as before. One that somebody
/// made shorter by hand stays short when the voice room keeps its chat longer.
#[tokio::test]
async fn a_breakout_room_made_shorter_by_hand_stays_so() {
    let w = world().await;
    let above = voice(&w, "stage", None).await;
    keep(&w, &above, "1h").await;
    let app = with_sockets(&w);
    let mut admin = socket(&w, &app, w.admin).await;
    admin.emit("create-breakout-rooms", json!({"parentChannelId": above, "roomCount": 2})).await;
    let made = admin.event("breakout-rooms-created").await;
    let [one, two] = [0, 1].map(|at| made["rooms"][at]["id"].as_str().unwrap().to_owned());
    keep(&w, &one, "live").await;
    keep(&w, &above, "7d").await;
    assert_eq!((keeps(&w, &one).await.as_str(), keeps(&w, &two).await.as_str()), ("live", "7d"));
}
