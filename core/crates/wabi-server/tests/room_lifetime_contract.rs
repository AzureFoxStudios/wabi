//! An app is told how long a room keeps its messages wherever it is told of the room: at
//! sign-in, in the room list and when a room turns up later. An app that is not told can
//! only guess, and people take that guess for a promise.
//!
//! `autoDeleteAfter` is a label such as "7d" or "live", and null where nothing is deleted by
//! itself. A room whose time the server does not know goes without it, and so does a room
//! without a chat.
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

const TIME: &str = "autoDeleteAfter";

fn user(id: u64) -> String {
    format!("user-{id}")
}

/// A room, what it is called here, and what an app has to hear about its time.
struct Room {
    name: &'static str,
    id: String,
    time: Value,
}

async fn community_room(s: &Server, kind: ChannelKind) -> String {
    let id = s.state.wdb.create_channel("room", kind, s.owner, false).await.unwrap();
    for person in [s.owner, s.anna, s.ben] {
        s.state.wdb.add_channel_member(&id, person, MemberRole::Member).await.unwrap();
    }
    id
}

async fn group(s: &Server, id: &str) -> String {
    s.state.wdb.create_group(id, "a group", s.anna, &[s.anna, s.ben]).await.unwrap();
    id.to_owned()
}

/// Chosen the way an app does it.
async fn keep(s: &Server, who: u64, room: &str, time: &str) {
    let (status, answer) = s.call("PUT", &format!("/channels/{room}/retention"), who, json!({"retention": time})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
}

/// What the app of this account hears at sign-in.
async fn sign_in(s: &Server, who: u64) -> Value {
    let (mut socket, _) = Socket::knock(&s.app, &s.token(who)).await;
    socket.emit("join", json!("name")).await;
    socket.first(&["init"]).await.1
}

/// What a list says about these rooms; `None` where it says nothing.
fn told<'a>(list: &Value, rooms: &'a [Room]) -> BTreeMap<&'a str, Option<Value>> {
    let list = list["channels"].as_array().unwrap_or_else(|| panic!("no rooms: {list}"));
    rooms.iter().map(|room| {
        let row = list.iter().find(|row| row["id"] == room.id).unwrap_or_else(|| panic!("{} is not in the list", room.name));
        (room.name, row.get(TIME).cloned())
    }).collect()
}

fn wanted(rooms: &[Room]) -> BTreeMap<&str, Option<Value>> {
    rooms.iter().map(|room| (room.name, Some(room.time.clone()))).collect()
}

#[tokio::test]
async fn every_list_says_how_long_a_room_keeps_its_messages() {
    let s = Server::start().await;
    let mut rooms = Vec::new();
    for (name, kind, choice, time) in [
        ("room, a week", ChannelKind::Text, Some("7d"), json!("7d")),
        ("room, nobody chose", ChannelKind::Text, None, json!("24h")),
        ("room, live", ChannelKind::Text, Some("live"), json!("live")),
        ("room, for good", ChannelKind::Text, Some("forever"), Value::Null),
        ("voice room, an hour", ChannelKind::Voice, Some("1h"), json!("1h")),
    ] {
        let id = community_room(&s, kind).await;
        if let Some(choice) = choice { keep(&s, s.owner, &id, choice).await; }
        rooms.push(Room { name, id, time });
    }
    for (name, other, choice, time) in [
        ("private chat, a week", s.anna, Some("7d"), json!("7d")),
        ("private chat, nobody chose", s.outsider, None, json!("24h")),
        ("private chat, for good", s.owner, Some("forever"), Value::Null),
    ] {
        let id = s.dm(s.ben, other).await;
        // The other person chose.
        if let Some(choice) = choice { keep(&s, other, &id, choice).await; }
        rooms.push(Room { name, id, time });
    }
    for (name, id, choice, time) in [
        ("group, a month", "group-month", Some("30d"), json!("30d")),
        ("group, nobody chose", "group-untouched", None, json!("24h")),
        ("group, for good", "group-forever", Some("forever"), Value::Null),
    ] {
        let id = group(&s, id).await;
        if let Some(choice) = choice { keep(&s, s.anna, &id, choice).await; }
        rooms.push(Room { name, id, time });
    }

    let again = s.after_a_crash().await;
    for (when, s) in [("now", &s), ("after a restart", &again)] {
        assert_eq!(told(&sign_in(s, s.ben).await, &rooms), wanted(&rooms), "at sign-in, {when}");
        let (status, list) = s.get("/channels", s.ben).await;
        assert_eq!(status, StatusCode::OK, "{list}");
        assert_eq!(told(&list, &rooms), wanted(&rooms), "in the room list, {when}");
        for room in &rooms {
            let (status, one) = s.get(&format!("/channels/{}", room.id), s.ben).await;
            assert_eq!((status, one.get(TIME)), (StatusCode::OK, Some(&room.time)), "{}, asked for alone, {when}", room.name);
        }
    }
}

#[tokio::test]
async fn a_room_that_turns_up_later_says_it_too() {
    let s = Server::start().await;
    let (mut anna, mut ben, mut outsider) = (s.socket(s.anna).await, s.socket(s.ben).await, s.socket(s.outsider).await);
    let time = |event: &(String, Value)| event.1["channel"].get(TIME).cloned();
    let request = || uuid::Uuid::new_v4().to_string();

    // A private chat, new and opened again.
    let made = anna.ask("create-dm", json!({"targetUserId": user(s.ben)}), &["dm-created", "dm-error"]).await;
    let dm = made.1["channelId"].as_str().unwrap().to_owned();
    assert_eq!((time(&made), time(&ben.first(&["dm-channel-added"]).await)), (Some(json!("24h")), Some(json!("24h"))), "a new private chat");
    keep(&s, s.anna, &dm, "7d").await;
    let opened = ben.ask("create-dm", json!({"targetUserId": user(s.anna)}), &["dm-created", "dm-error"]).await;
    assert_eq!(time(&opened), Some(json!("7d")), "opened again");

    // A group: made, and somebody comes in later.
    let made = anna.ask("create-group", json!({"requestId": request(), "groupName": "a group", "userIds": [user(s.ben)]}), &["group-operation-result"]).await;
    let group = made.1["channelId"].as_str().unwrap_or_else(|| panic!("{}", made.1)).to_owned();
    assert_eq!((time(&made), time(&ben.first(&["group-channel-added"]).await)), (Some(json!("24h")), Some(json!("24h"))), "a new group");
    keep(&s, s.anna, &group, "forever").await;
    let add = json!({"requestId": request(), "channelId": group, "userId": user(s.outsider), "expectedRevision": made.1["membershipRevision"]});
    let added = anna.ask("add-group-member", add, &["group-operation-result"]).await;
    assert_eq!(added.1["ok"], true, "{}", added.1);
    for (who, heard) in [
        ("who comes in", outsider.first(&["group-channel-added"]).await),
        ("who is there", ben.first(&["group-membership-updated"]).await),
    ] {
        assert_eq!(time(&heard), Some(Value::Null), "a group that keeps everything, to {who}");
    }

    // A room: the answer to whoever makes it or changes something else about it.
    let (status, made) = s.call("POST", "/channels", s.owner, json!({"name": "new room"})).await;
    assert_eq!((status, made.get(TIME)), (StatusCode::OK, Some(&json!("24h"))), "{made}");
    let path = format!("/channels/{}", made["id"].as_str().unwrap());
    keep(&s, s.owner, made["id"].as_str().unwrap(), "live").await;
    let (status, renamed) = s.call("PATCH", &path, s.owner, json!({"name": "another name"})).await;
    assert_eq!((status, renamed.get(TIME)), (StatusCode::OK, Some(&json!("live"))), "{renamed}");

    // Breakout rooms: to whoever opens them, to whoever is let in, and to whoever joins later.
    let voice = community_room(&s, ChannelKind::Voice).await;
    keep(&s, s.owner, &voice, "7d").await;
    let mut owner = s.socket(s.owner).await;
    let breakouts = |event: (String, Value)| -> Vec<Option<Value>> {
        assert_eq!(event.0, "breakout-rooms-created", "{}", event.1);
        event.1["rooms"].as_array().unwrap().iter().map(|room| room.get(TIME).cloned()).collect()
    };
    let a_week = vec![Some(json!("7d")); 2];
    let answers = ["breakout-rooms-created", "breakout-rooms-error"];
    assert_eq!(breakouts(owner.ask("create-breakout-rooms", json!({"parentChannelId": voice, "roomCount": 2}), &answers).await), a_week);
    assert_eq!(breakouts(ben.first(&answers).await), a_week, "to somebody who is let in");
    ben.emit("voice-channel-join", json!({"channelId": voice, "requestId": "r"})).await;
    assert_eq!(breakouts(ben.first(&answers).await), a_week, "on joining the voice room");
}

/// What people put into a forum, a wiki or a gallery stays, whatever the usual time of new rooms
/// is. An app that heard "live" of a forum would show a live chat in its place.
#[tokio::test]
async fn a_room_without_a_chat_claims_no_time() {
    let s = Server::start().await;
    let (status, privacy) = s.get("/server-center/privacy", s.owner).await;
    assert_eq!(status, StatusCode::OK, "{privacy}");
    let mut usual = privacy["policy"].clone();
    usual["defaultRetention"] = json!("live");
    let (status, answer) = s.call("PUT", "/server-center/privacy", s.owner, usual).await;
    assert!(status.is_success(), "{answer}");
    let mut rooms = Vec::new();
    for kind in ["text", "forum", "wiki", "gallery", "category", "reception"] {
        let (status, made) = s.call("POST", "/channels", s.owner, json!({"name": kind, "channel_type": kind})).await;
        assert_eq!(status, StatusCode::OK, "{made}");
        let time = if kind == "text" { Some(json!("live")) } else { None };
        assert_eq!(made.get(TIME).cloned(), time, "the answer to whoever made the {kind}");
        rooms.push((Room { name: kind, id: made["id"].as_str().unwrap().to_owned(), time: Value::Null }, time));
    }
    let wanted: BTreeMap<_, _> = rooms.iter().map(|(room, time)| (room.name, time.clone())).collect();
    let rooms: Vec<Room> = rooms.into_iter().map(|(room, _)| room).collect();
    assert_eq!(told(&sign_in(&s, s.owner).await, &rooms), wanted);
    assert_eq!(told(&s.get("/channels", s.owner).await.1, &rooms), wanted);
}

/// The time of a room is told together with the room, so to nobody else.
#[tokio::test]
async fn whoever_does_not_see_a_room_hears_nothing_about_its_time() {
    let s = Server::start().await;
    let staff = community_room(&s, ChannelKind::Text).await;
    let (status, answer) = s.call("PUT", &format!("/server-center/channel-gates/{staff}"), s.owner, json!({"minRole": "admin"})).await;
    assert!(status.is_success(), "{answer}");
    let hidden = [staff, s.dm(s.anna, s.ben).await, group(&s, "group-of-others").await];
    for (room, who) in hidden.iter().zip([s.owner, s.anna, s.anna]) {
        keep(&s, who, room, "3d").await;
    }
    for who in [s.outsider, s.guest] {
        let (init, list) = (sign_in(&s, who).await.to_string(), s.get("/channels", who).await.1.to_string());
        for room in &hidden {
            assert!(!init.contains(room.as_str()) && !list.contains(room.as_str()), "{room} is in a list");
            let (status, answer) = s.get(&format!("/channels/{room}"), who).await;
            assert!(status.is_client_error() && answer.get(TIME).is_none() && !answer.to_string().contains("3d"), "{status} {answer}");
        }
        assert!(!init.contains("\"3d\"") && !list.contains("\"3d\""));
    }
}

/// Without the file nothing is deleted for its age, so no time holds, and none is claimed. When
/// the owner says that the server goes on without it, the ordinary day does hold again.
#[tokio::test]
async fn while_the_file_with_the_times_is_missing_no_time_is_claimed() {
    use wabi_server::api::retention_policy::{go_on_without_old_file, OLD_FILE};
    let s = Server::start().await;
    let room = community_room(&s, ChannelKind::Text).await;
    keep(&s, s.owner, &room, "forever").await;
    // As an older version leaves it: the times were in a file, and the database has none.
    s.state.wdb.engine().change_tables(|tables| tables.clear_table("keep_times")).await.unwrap();
    std::fs::write(s.file("seen_files.json"), json!({"seen": [OLD_FILE]}).to_string()).unwrap();

    let s = s.after_a_crash().await;
    assert!(s.state.seen_files.waits_for(OLD_FILE));
    let rooms = [Room { name: "kept everything", id: room, time: json!("24h") }];
    let nothing = BTreeMap::from([("kept everything", None)]);
    assert_eq!(told(&sign_in(&s, s.owner).await, &rooms), nothing);
    assert_eq!(told(&s.get("/channels", s.owner).await.1, &rooms), nothing);

    go_on_without_old_file(&s.state.wdb, s.dir.path().to_str().unwrap(), &s.state.seen_files).await.unwrap();
    assert_eq!(told(&sign_in(&s, s.owner).await, &rooms), wanted(&rooms));
}
