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
    // Also when the voice room had that very time in between.
    keep(&w, &one, "1d").await;
    keep(&w, &above, "1d").await;
    keep(&w, &above, "7d").await;
    assert_eq!((keeps(&w, &one).await.as_str(), keeps(&w, &two).await.as_str()), ("1d", "7d"));
}

// ── A file that is missing after a restart ──────────────────────────────────

/// What the server does each minute about guests, so many minutes from now. How many went.
async fn sweep(w: &World, minutes: i64) -> usize {
    let now = chrono::Utc::now().timestamp_micros() + minutes * 60_000_000;
    let state = wabi_server::socketio::SioState {
        app: w.state.clone(), connected_users: Default::default(), voice_channels: Default::default(), group_call_sessions: Default::default(),
        breakout_rooms: Default::default(), roster_cache: Default::default(), event_budgets: Default::default(),
    };
    wabi_server::guest_departure::enforce_guest_admission_at(&w.state, now).await;
    wabi_server::socketio::reap_disconnected_guests_at(&state, now).await
}

/// While only the owner gets in, nobody is told that their sign-in is over: their app would
/// throw it away, and a temporary guest has nothing to come back with.
#[tokio::test]
async fn nobody_loses_their_sign_in_while_the_server_misses_a_file() {
    let w = world().await;
    let hall = chat_room(&w, "hall", &[w.owner, w.hana]).await;
    let guest = w.guest("visitor", &hall).await;
    let bot = w.bot("greeter", &[&hall]).await;
    let (visitor, hana, owner) = (w.as_guest(guest), w.person(w.hana), w.person(w.owner));
    assert_eq!(w.call(Method::GET, "/channels", &visitor, Value::Null).await.0, 200);
    ban(&w, w.milo).await;
    std::fs::write(w.dir.path().join("admin_policies.json"), r#"{"auth_policy":{"mode":"open","allowRegister":true,"allowGuest":true}}"#).unwrap();
    std::fs::write(w.dir.path().join("seen_files.json"), r#"{"seen":["server_center.json"]}"#).unwrap();
    let _ = std::fs::remove_file(w.dir.path().join("server_center.json"));
    let w = w.restart().await;
    let app = with_sockets(&w);
    for who in [&visitor, &hana] {
        let (status, said) = w.call(Method::GET, "/channels", who, Value::Null).await;
        assert_eq!(status, 503, "the app takes {status} for the end of the sign-in: {said}");
        let (_, answer) = Client::knock(&app, who).await;
        assert!(!answer.contains("auth-failed"), "the app ends the visit: {answer}");
        assert!(!answer.contains("\"sid\""), "let in: {answer}");
        for word in ["401", "403", "404", "unauthorized", "forbidden", "invalid token"] {
            assert!(!answer.to_lowercase().contains(word), "the app gives up for good on {word}: {answer}");
        }
    }
    assert_eq!(w.call(Method::GET, "/bot/rooms", &bot.key, Value::Null).await.0, 503, "a bot comes again too");
    assert_eq!(w.call(Method::GET, "/bot/rooms", "Bot wbt_not_a_key", Value::Null).await.0, 401);
    assert_eq!(w.call(Method::GET, "/channels", &owner, Value::Null).await.0, 200, "the owner gets in");
    socket(&w, &app, w.owner).await;
    // Nor is their account taken away while they cannot come, or before they had the time to.
    assert_eq!(sweep(&w, 600).await, 0);

    let answer = w.proven(Method::POST, "/admin/server-rules/start-again", json!({"file": "server_center.json"})).await;
    assert_eq!(answer.0, 200, "{}", answer.1);
    assert_eq!(sweep(&w, 4).await, 0);
    let app = with_sockets(&w);
    for who in [&visitor, &hana] {
        assert_eq!(w.call(Method::GET, "/channels", who, Value::Null).await.0, 200);
        assert!(Client::knock(&app, who).await.1.contains("\"sid\""), "the same sign-in goes on");
    }
    // Later a guest who does not come back goes, as always.
    let gone = w.guest("gone", &hall).await;
    assert!(sweep(&w, 600).await >= 1);
    assert!(!wabidb::engine::wabi_store::WabiStore::get_user(&*w.state.wdb, gone).await.unwrap().is_some_and(|user| user.is_active));
    // Somebody who is banned hears that, as always.
    assert_eq!(w.call(Method::GET, "/channels", &w.person(w.milo), Value::Null).await.0, 401);
    assert!(Client::knock(&app, &w.person(w.milo)).await.1.contains("auth-failed"));
}

/// The same when the file is put back and the server started again.
#[tokio::test]
async fn a_guest_has_the_time_to_come_back_after_the_file_was_put_back() {
    let w = world().await;
    let hall = chat_room(&w, "hall", &[w.owner]).await;
    let guest = w.guest("visitor", &hall).await;
    std::fs::write(w.dir.path().join("admin_policies.json"), r#"{"auth_policy":{"mode":"open","allowRegister":true,"allowGuest":true}}"#).unwrap();
    std::fs::write(w.dir.path().join("server_center.json"), "{}").unwrap();
    std::fs::write(w.dir.path().join("seen_files.json"), r#"{"seen":["server_center.json"],"waiting":{"server_center.json":false}}"#).unwrap();
    let w = w.restart().await;
    assert_eq!(w.call(Method::GET, "/channels", &w.as_guest(guest), Value::Null).await.0, 200);
    assert_eq!(sweep(&w, 4).await, 0);
    // The account is older than the time a new one has: after that it goes, as always.
    assert_eq!(sweep(&w, 600).await, 1);
}

// ── A setting that waited over a handover ───────────────────────────────────

/// The former owner saves a setting that has to wait, and hands the server over meanwhile.
#[tokio::test(flavor = "multi_thread")]
async fn a_setting_that_waited_over_a_handover_is_not_saved_after_it() {
    let w = std::sync::Arc::new(world().await);
    let held = w.state.node_registry.change_call_helper_rule().await;
    let (mine, owner) = (w.clone(), w.person(w.owner));
    let waiting = tokio::spawn(async move { mine.call(Method::POST, "/admin/policies/call_helper_machines", &owner, json!({"adminsMayAdd": true})).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!waiting.is_finished());
    let (mine, owner, proof) = (w.clone(), w.person(w.owner), stepup(&w, w.owner, 0));
    let handover = tokio::spawn(async move { post(&mine, &owner, "/admin/transfer-ownership", Some(proof), json!({"userId": mine.hana})).await });
    tokio::time::sleep(Duration::from_millis(500)).await;
    let handed_over_first = handover.is_finished();
    drop(held);
    let ((saved, answer), (moved, told)) = (waiting.await.unwrap(), handover.await.unwrap());
    assert_eq!(moved, 200, "{told}");
    assert!(!(handed_over_first && saved == 200), "saved for the former owner after the handover: {answer}");
    let (status, late) = w.call(Method::POST, "/admin/policies/call_helper_machines", &w.person(w.owner), json!({"adminsMayAdd": true})).await;
    assert!([401, 403].contains(&status), "{late}");
}
