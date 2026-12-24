//! What was still open when the authorization audit was closed on 24 December 2026
//! (docs/audits/2026-12-24-audit-closing.md). Made-up accounts on throwaway servers.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;
#[path = "fixtures/unique_room.rs"]
mod unique_room;
/// What `unique_room` calls a server is the world of these tests.
mod server {
    pub use super::member_ai_world::World as Server;
}

use std::time::{Duration, Instant};

use axum::http::Method;
use member_ai_world::{socket_client, *};
use serde_json::{json, Value};
use socket_client::Client;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

/// Boards are kept per process and every world counts its rooms from one, so a room
/// with a board gets an id that no other test has.
async fn board_room(w: &World, name: &str, kind: ChannelKind, people: &[u64]) -> String {
    let room = unique_room::unique_room(w, name, kind).await;
    for who in people {
        w.join(&room, *who).await;
    }
    room
}

/// Server rank gives nothing in a private chat (rank rule 6): the owner cannot
/// lock the others out of the board of a group they share (dm-privacy#8).
#[tokio::test]
async fn the_owners_rank_locks_nobody_out_of_a_private_chats_board() {
    let w = world().await;
    let group = board_room(&w, "friends", ChannelKind::GroupDm, &[w.owner, w.hana, w.milo]).await;
    let path = format!("/whiteboard/boards/channel:{group}/document");
    let version = |answer: &Value| answer["version"].as_u64().unwrap();
    let (status, first) = w.call(Method::PUT, &path, &w.person(w.hana), json!({"version": 0, "elements": []})).await;
    assert_eq!(status, 200, "{first}");
    let locked = json!({"version": version(&first), "elements": [], "policy": {"access": "desktop_only", "writeAccess": "anyone", "drawRole": "owner"}});
    let (status, answer) = w.call(Method::PUT, &path, &w.person(w.owner), locked.clone()).await;
    assert_eq!(status, 403, "the owner set who may draw in a private chat: {answer}");
    // Also when such a rule was stored before.
    let mut stored = locked;
    stored["boardId"] = json!(format!("channel:{group}"));
    w.state.wdb.put_whiteboard_doc(&format!("channel:{group}"), &stored.to_string()).await.unwrap();
    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    hana.emit("whiteboard:join", json!({"boardId": format!("channel:{group}")})).await;
    let (name, joined) = hana.one_of(&["whiteboard:joined", "whiteboard:error"]).await;
    assert_eq!(name, "whiteboard:joined", "{joined}");
    assert_eq!(joined["capability"]["write"], true, "{joined}");
    assert_eq!(joined["document"]["policy"]["drawRole"], "participants", "{joined}");
    let (status, answer) = w.call(Method::PUT, &path, &w.person(w.hana), joined["document"].clone()).await;
    assert_eq!(status, 200, "a member of the chat is locked out: {answer}");
    // In a community room the owner goes on deciding.
    let room = board_room(&w, "drawings", ChannelKind::Whiteboard, &[w.owner, w.hana]).await;
    let path = format!("/whiteboard/boards/channel:{room}/document");
    let (status, answer) = w.call(Method::PUT, &path, &w.person(w.owner), json!({"version": 0, "elements": [], "policy": {"drawRole": "owner"}})).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(w.call(Method::PUT, &path, &w.person(w.hana), json!({"version": version(&answer), "elements": []})).await.0, 403);
}

/// A sign-in lives for 15 minutes; a name can change in between. What is written
/// carries the name of now, or two people show the same one (gap-name-canonicalisation#4).
#[tokio::test]
async fn an_old_sign_in_writes_under_the_name_of_now() {
    let w = world().await;
    let room = chat_room(&w, "names", &[w.owner, w.hana, w.milo]).await;
    let app = with_sockets(&w);
    // The sign-ins of this fixture name everybody `user-<id>`, like one made before a rename.
    let (mut milo, mut hana) = (socket(&w, &app, w.milo).await, socket(&w, &app, w.hana).await);
    for client in [&milo, &hana] {
        client.emit("join-channel", json!(room)).await;
    }
    milo.settle().await;
    hana.settle().await;
    milo.emit("message", json!({"channelId": room, "text": "over the live connection", "clientMessageId": "c1"})).await;
    let heard = hana.event("message").await;
    assert_eq!(heard["message"]["user"], "milo", "{heard}");
    let (status, answer) = w.call(Method::POST, "/messages", &w.person(w.milo), json!({"channel_id": room, "content": "over the web"})).await;
    assert_eq!(status, 200, "{answer}");
    let message = w.state.wdb.send_message(&room, w.owner, "something", false, &[]).await.unwrap();
    let (status, report) = w.call(Method::POST, "/server-center/reports", &w.person(w.milo), json!({"channelId": room, "messageId": message, "reason": "spam"})).await;
    assert_eq!(status, 200, "{report}");
    let (_, reports) = w.call(Method::GET, "/server-center/reports", &w.person(w.owner), Value::Null).await;
    assert!(reports.to_string().contains(r#""reporterUsername":"milo""#), "{reports}");
}

/// One account cannot keep the server busy with live events (gap-socketio-outside-rate-limit#1).
#[tokio::test(flavor = "multi_thread")]
async fn a_flood_of_live_events_is_slowed_down_and_ordinary_use_is_not() {
    let w = world().await;
    let room = chat_room(&w, "flood", &[w.owner, w.hana, w.milo]).await;
    w.open_to_guests().await;
    let app = with_sockets(&w);
    let guest = w.guest("visitor", &room).await;
    let mut loud = Client::connect(&app, &w.as_guest(guest)).await;
    let mut second = Client::connect(&app, &w.as_guest(guest)).await;
    let hana = socket(&w, &app, w.hana).await;
    let began = Instant::now();
    for _ in 0..300 {
        loud.emit("join", json!("x")).await;
        second.emit("join", json!("x")).await;
    }
    // Somebody else is not slowed down by it.
    for n in 0..60 {
        hana.emit("message", json!({"channelId": room, "text": format!("m{n}"), "clientMessageId": format!("c{n}")})).await;
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while w.state.wdb.list_messages_typed(&room, 100).await.unwrap().len() < 60 {
        assert!(Instant::now() < deadline, "ordinary messages were held up");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let mut answered = loud.count_for("init", Duration::from_secs(1)).await;
    answered += second.count_for("init", Duration::from_secs(1)).await;
    let allowed = 40 + 4 * began.elapsed().as_secs() as usize;
    assert!(answered > 0 && answered <= allowed, "{answered} of 600 whole-server snapshots were made in {:?}", began.elapsed());
}

/// Who is no admin any more does not go on watching where people are (field#1).
#[tokio::test]
async fn a_demoted_leader_no_longer_sees_where_people_are() {
    std::env::set_var("WABI_FIELD_PILOT", "1");
    let w = world().await;
    let app = wabi_server::api::routes::create_api_router(w.state.clone()).with_state(w.state.clone());
    let ask = |method: Method, path: String, who: u64, body: Value| call(app.clone(), method, Box::leak(path.into_boxed_str()), Box::leak(w.person(who).into_boxed_str()), None, body);
    let (status, made) = ask(Method::POST, "/field/sessions".into(), w.admin, json!({"title": "Walk", "participantIds": [w.hana], "durationMinutes": 30})).await;
    assert_eq!(status, 200, "{made}");
    let path = format!("/field/sessions/{}", made["session"]["id"].as_str().unwrap());
    assert_eq!(ask(Method::POST, format!("{path}/consent"), w.hana, json!({})).await.0, 200);
    let (status, help) = ask(Method::POST, format!("{path}/checkins"), w.hana, json!({"nonce": "n1", "status": "help", "x": 0.2, "y": 0.3})).await;
    assert_eq!(status, 200, "{help}");
    let checkin = help["receipt"]["checkinId"].as_str().unwrap().to_owned();
    assert_eq!(ask(Method::GET, path.clone(), w.admin, Value::Null).await.0, 200);
    role(&w, w.admin, "Member").await;
    let (status, seen) = ask(Method::GET, path.clone(), w.admin, Value::Null).await;
    assert_eq!(status, 404, "a former admin still sees positions: {seen}");
    let (_, list) = ask(Method::GET, "/field/sessions".into(), w.admin, Value::Null).await;
    assert_eq!(list["sessions"], json!([]), "{list}");
    assert_eq!(ask(Method::POST, format!("{path}/checkins/{checkin}/ack"), w.admin, json!({})).await.0, 404);
    assert_eq!(ask(Method::POST, format!("{path}/participants/{}/revoke", w.hana), w.admin, json!({})).await.0, 404);
    // Those who walk go on seeing it, and the former admin may still end it.
    assert_eq!(ask(Method::GET, path.clone(), w.hana, Value::Null).await.0, 200);
    assert_eq!(ask(Method::POST, format!("{path}/end"), w.admin, json!({})).await.0, 200);
}

/// Whoever is put out of a room is not shown as sitting in its call.
#[tokio::test]
async fn the_stored_call_list_shows_nobody_who_was_put_out() {
    let w = world().await;
    let room = w.room("talk", ChannelKind::Voice, &[w.owner, w.hana, w.milo]).await;
    let id = format!("channel:{room}");
    let call = json!({"session_id": id, "channel_id": room, "call_type": "audio-call", "transport": "wabidb", "max_participants": 2});
    assert_eq!(w.call(Method::POST, "/calls/sessions", &w.person(w.owner), call).await.0, 200);
    let join = |who: u64| w.state.wdb.join_call_session(id.clone(), who, format!("user-{who}"), false);
    join(w.owner).await.unwrap();
    join(w.hana).await.unwrap();
    let list = || async {
        let (status, answer) = w.call(Method::GET, &format!("/calls/sessions/{id}/participants"), &w.person(w.owner), Value::Null).await;
        assert_eq!(status, 200, "{answer}");
        answer["participants"].as_array().unwrap().iter().filter(|one| one["left_at_micros"].is_null()).map(|one| one["user_id"].as_u64().unwrap()).collect::<Vec<_>>()
    };
    assert_eq!(list().await, [w.owner, w.hana]);
    w.state.get_blacklist().await.unwrap().restrict_channel(&room, w.hana as i64, "test", None).await.unwrap();
    assert_eq!(list().await, [w.owner], "somebody banned from the room is shown as present");
    // Nor do they keep a place from somebody else.
    let body = json!({"stable_user_id": format!("user-{}", w.milo)});
    let (status, answer) = w.call(Method::POST, &format!("/calls/sessions/{id}/join"), &w.person(w.milo), body).await;
    assert_eq!(status, 200, "{answer}");
}

/// The albums of private chats cannot be counted from outside.
#[tokio::test]
async fn an_album_of_a_private_chat_answers_outsiders_like_a_missing_one() {
    let w = world().await;
    let group = board_room(&w, "friends", ChannelKind::GroupDm, &[w.hana, w.milo]).await;
    let (status, album) = w.call(Method::POST, "/albums", &w.person(w.hana), json!({"scopeType": "dm", "scopeId": group, "name": "trip"})).await;
    assert!(status < 300, "{album}");
    let id = album["id"].as_str().or(album["album"]["id"].as_str()).unwrap().to_owned();
    assert_eq!(w.call(Method::GET, &format!("/albums/{id}"), &w.person(w.milo), Value::Null).await.0, 200);
    for who in [w.moderator, w.admin, w.owner] {
        let there = w.call(Method::GET, &format!("/albums/{id}"), &w.person(who), Value::Null).await;
        let missing = w.call(Method::GET, "/albums/album_ffff", &w.person(who), Value::Null).await;
        assert_eq!(there, missing, "{who} can tell that the album exists");
    }
}

/// Three hundred things are dragged across a board for some seconds and the board is
/// left at once: what the app saves then is there, whatever happened to the drag.
#[tokio::test(flavor = "multi_thread")]
async fn a_big_drag_never_costs_the_drawing() {
    let w = world().await;
    let room = board_room(&w, "drawings", ChannelKind::Whiteboard, &[w.owner, w.hana]).await;
    let board = format!("channel:{room}");
    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    hana.emit("join-channel", json!(room)).await;
    hana.emit("whiteboard:join", json!({"boardId": board})).await;
    hana.event("whiteboard:joined").await;
    let until = Instant::now() + Duration::from_secs(3);
    let mut step = 0;
    // An app from before 24 December: one event for each thing, twenty times a second.
    while Instant::now() < until {
        step += 1;
        let moves: Vec<_> = (0..300).map(|n| ("whiteboard:patch", json!({"boardId": board, "patch": {"op": "update", "id": format!("e{n}"), "changes": {"x": step}}}))).collect();
        hana.burst(&moves).await;
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let elements: Vec<Value> = (0..300).map(|n| json!({"id": format!("e{n}"), "x": step})).collect();
    hana.emit("whiteboard:snapshot", json!({"boardId": board, "document": {"boardId": board, "version": 0, "elements": elements}})).await;
    hana.emit("whiteboard:leave", json!({"boardId": board})).await;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(stored) = w.state.wdb.get_whiteboard_doc(&board).await.unwrap() {
            let stored: Value = serde_json::from_str(&stored).unwrap();
            assert!(stored["elements"].as_array().unwrap().iter().all(|one| one["x"] == step), "not the last positions");
            break;
        }
        assert!(Instant::now() < deadline, "the drawing was never stored");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Somebody comes back with everything they wrote offline.
#[tokio::test(flavor = "multi_thread")]
async fn five_hundred_messages_written_offline_all_arrive_in_order() {
    let w = world().await;
    let room = chat_room(&w, "offline", &[w.owner, w.hana]).await;
    let app = with_sockets(&w);
    let hana = socket(&w, &app, w.hana).await;
    let written: Vec<_> = (0..500).map(|n| ("message", json!({"channelId": room, "text": format!("m{n}"), "clientMessageId": format!("c{n}")}))).collect();
    hana.burst(&written).await;
    let deadline = Instant::now() + Duration::from_secs(20);
    let stored = loop {
        let stored = w.state.wdb.list_messages_typed(&room, 1000).await.unwrap();
        if stored.len() == 500 { break stored; }
        assert!(Instant::now() < deadline, "{} of 500 messages arrived", stored.len());
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let mut texts: Vec<(u64, String)> = stored.into_iter().map(|one| (one.commit_seq, one.content)).collect();
    texts.sort_by_key(|(at, _)| *at);
    let order: Vec<String> = texts.into_iter().map(|(_, text)| text).collect();
    assert_eq!(order, (0..500).map(|n| format!("m{n}")).collect::<Vec<_>>());
}

/// The same limit holds for what a board relays, and what somebody else writes goes on.
#[tokio::test(flavor = "multi_thread")]
async fn a_flood_of_patches_and_cursors_reaches_nobody_in_full() {
    let w = world().await;
    let room = board_room(&w, "drawings", ChannelKind::Whiteboard, &[w.owner, w.hana, w.milo]).await;
    let board = format!("channel:{room}");
    let app = with_sockets(&w);
    let (mut hana, mut milo) = (socket(&w, &app, w.hana).await, socket(&w, &app, w.milo).await);
    for client in [&mut hana, &mut milo] {
        client.emit("join-channel", json!(room)).await;
        client.emit("whiteboard:join", json!({"boardId": board})).await;
        client.event("whiteboard:joined").await;
    }
    let before = Instant::now();
    let flood: Vec<_> = (0..6000).map(|n| match n % 2 {
        0 => ("whiteboard:patch", json!({"boardId": board, "patch": {"op": "update", "id": "a", "changes": {"x": n}}})),
        _ => ("whiteboard:cursor", json!({"boardId": board, "cursor": {"x": n, "y": 1}})),
    }).collect();
    let work = async {
        for part in flood.chunks(50) { milo.burst(part).await; }
    };
    let look = async {
        let (mut seen, mut quiet) = (0, 0);
        while quiet < 2 {
            let now = hana.count_for("whiteboard:patch", Duration::from_millis(500)).await + hana.count_for("whiteboard:cursor", Duration::from_millis(1)).await;
            quiet = if now == seen { quiet + 1 } else { 0 };
            seen = now;
        }
        seen
    };
    let ((), seen) = tokio::join!(work, look);
    let allowed = 800 + 400 * (before.elapsed().as_secs() as usize + 1);
    assert!(seen > 0 && seen <= allowed && seen < 6000, "{seen} of 6000 were passed on in {:?}", before.elapsed());
    hana.emit("message", json!({"channelId": room, "text": "still here", "clientMessageId": "c"})).await;
    hana.event("message-accepted").await;
}
