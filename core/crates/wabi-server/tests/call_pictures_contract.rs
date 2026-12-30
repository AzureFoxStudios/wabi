//! "No pictures for me right now" (`wabidb-pictures`). Everything for one listener goes
//! through one connection, in order, so on a weak line the pictures of others hold up
//! their voices. A connection can do without pictures and the sound of a shared screen in
//! one call: the voices always come, and nobody else misses anything.
use serde_json::{json, Value};
use wabi_server::socketio::create_socket_layer;
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

#[path = "fixtures/unique_room.rs"]
mod rooms;
#[path = "fixtures/ai_space_server.rs"]
mod server;
#[path = "fixtures/socket_client.rs"]
mod socket_client;
use rooms::unique_room;
use server::Server;
use socket_client::Client;

async fn start() -> Server {
    let mut s = Server::start().await;
    s.app = s.app.clone().layer(create_socket_layer(s.state.clone()));
    s
}

async fn device(s: &Server, user: u64) -> Client {
    Client::connect(&s.app, &s.bearer(user)).await
}

/// Who sends, who goes without, and who gets everything.
async fn three_people(s: &Server) -> (Client, Client, Client) {
    (device(s, s.owner).await, device(s, s.member).await, device(s, s.moderator).await)
}

async fn voice_room(s: &Server) -> String {
    let room = unique_room(s, "voice", ChannelKind::Voice).await;
    for user in [s.owner, s.member, s.moderator] {
        s.state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
    }
    room
}

/// Get what the server relays in this call.
async fn join_media(client: &mut Client, call: &str) {
    let join = json!({"sessionId": call, "channelId": call.strip_prefix("channel:"), "requestId": "q"});
    client.emit("join-wabidb-call", join).await;
    client.event("wabidb-call-joined").await;
}

async fn enter(client: &mut Client, room: &str) {
    client.emit("voice-channel-join", json!({"channelId": room, "requestId": "r"})).await;
    client.event("voice-channel-admitted").await;
    join_media(client, &format!("channel:{room}")).await;
}

async fn leave_out(client: &mut Client, call: &str, what: Value) -> Value {
    client.ask("wabidb-pictures", json!({"sessionId": call, "leaveOut": what})).await
}

/// One of everything that a call carries, sorted by name.
fn everything() -> [(&'static str, Value); 7] {
    [
        ("camera", json!({"kind": "video", "source": "camera", "payload": "AAAA"})),
        ("camera is off", json!({"kind": "video", "source": "camera", "payload": "", "ended": true})),
        ("camera of an older app", json!({"kind": "video", "payload": "AAAA"})),
        ("screen", json!({"kind": "video", "source": "screen", "payload": "AAAA"})),
        ("screen is off", json!({"kind": "video", "source": "screen", "payload": "", "ended": true})),
        ("screen sound", json!({"kind": "audio", "source": "screen", "payload": "AAAA"})),
        ("voice", json!({"kind": "audio", "payload": "AAAA"})),
    ]
}

fn everything_but(missing: &[&str]) -> Vec<&'static str> {
    everything().into_iter().map(|(name, _)| name).filter(|name| !missing.contains(name)).collect()
}

/// The names of the packets that came since the last look, sorted.
async fn arrived(client: &mut Client) -> Vec<String> {
    client.settle().await;
    let mut names: Vec<String> = client.events.drain(..)
        .filter(|event| event[0] == "wabidb-media")
        .map(|event| event[1]["name"].as_str().unwrap().to_owned())
        .collect();
    names.sort();
    names
}

/// The sender sends one of everything: the names of what comes to `viewer`. A packet goes to
/// all who get it in one step. So once `other`, who does without nothing, has them all,
/// whatever was meant for the viewer has been sent as well.
async fn comes(sender: &Client, call: &str, viewer: &mut Client, other: &mut Client) -> Vec<String> {
    for (name, mut packet) in everything() {
        packet["sessionId"] = json!(call);
        packet["name"] = json!(name);
        // 0 and 1 open a sound, and the server keeps those.
        packet["seq"] = json!(5);
        sender.emit("wabidb-media", packet).await;
    }
    let mut others = Vec::new();
    for _ in everything() {
        others.push(other.event("wabidb-media").await["name"].as_str().unwrap().to_owned());
    }
    others.sort();
    assert_eq!(others, everything_but(&[]), "somebody else misses something");
    arrived(viewer).await
}

async fn only_what_was_named_stays_away(sender: &Client, call: &str, viewer: &mut Client, other: &mut Client) {
    let camera = ["camera", "camera of an older app"];
    for (asked, holds, missing) in [
        // It passes over what it does not know, and answers in an order of its own.
        (json!(["screen-sound", "smell", 7, "screen", "camera"]), json!(["camera", "screen", "screen-sound"]), vec![camera[0], camera[1], "screen", "screen sound"]),
        (json!(["camera"]), json!(["camera"]), vec![camera[0], camera[1]]),
        (json!(["screen"]), json!(["screen"]), vec!["screen"]),
        (json!(["screen-sound"]), json!(["screen-sound"]), vec!["screen sound"]),
        (json!([]), json!([]), vec![]),
    ] {
        assert_eq!(leave_out(viewer, call, asked.clone()).await, json!({"ok": true, "leaveOut": holds}));
        assert_eq!(comes(sender, call, viewer, other).await, everything_but(&missing), "without {asked}");
    }
}

#[tokio::test]
async fn in_a_voice_room_pictures_stay_away_and_the_voices_come() {
    let s = start().await;
    let room = voice_room(&s).await;
    let (mut sender, mut viewer, mut other) = three_people(&s).await;
    for client in [&mut sender, &mut viewer, &mut other] {
        enter(client, &room).await;
    }
    only_what_was_named_stays_away(&sender, &format!("channel:{room}"), &mut viewer, &mut other).await;
}

#[tokio::test]
async fn in_a_group_call_pictures_stay_away_and_the_voices_come() {
    let s = start().await;
    let group = format!("group-{}", uuid::Uuid::new_v4());
    s.state.wdb.create_group(&group, "friends", s.owner, &[s.owner, s.member, s.moderator]).await.unwrap();
    let (mut sender, mut viewer, mut other) = three_people(&s).await;
    sender.emit("call-initiate", json!({"channelId": group, "requestId": "c"})).await;
    sender.event("group-call-started").await;
    for client in [&mut viewer, &mut other] {
        client.event("call-incoming").await;
        client.emit("call-answer", json!({"channelId": group})).await;
        client.event("group-call-admitted").await;
    }
    let call = format!("channel:{group}");
    for client in [&mut sender, &mut viewer, &mut other] {
        join_media(client, &call).await;
    }
    only_what_was_named_stays_away(&sender, &call, &mut viewer, &mut other).await;
}

/// Which direct calls run is kept per process, by account number, and these numbers are the
/// same in every throwaway server: no other test in this file may place one.
#[tokio::test]
async fn in_a_direct_call_only_the_device_that_asked_goes_without() {
    let s = start().await;
    let (caller, callee) = (format!("user-{}", s.owner), format!("user-{}", s.member));
    let mut sender = device(&s, s.owner).await;
    let (mut phone, mut computer) = (device(&s, s.member).await, device(&s, s.member).await);
    sender.emit("call-initiate", json!({"targetUserId": callee, "requestId": "c"})).await;
    phone.event("call-incoming").await;
    phone.emit("call-answer", json!({"callerId": caller})).await;
    sender.event("call-accepted").await;
    let mut pair = [caller, callee];
    pair.sort();
    let call = format!("dm:{}:{}", pair[0], pair[1]);
    for client in [&mut sender, &mut phone, &mut computer] {
        join_media(client, &call).await;
    }
    only_what_was_named_stays_away(&sender, &call, &mut phone, &mut computer).await;
}

#[tokio::test]
async fn it_holds_for_one_connection_in_one_call_until_that_is_joined_anew() {
    let s = start().await;
    let (room, second_room) = (voice_room(&s).await, voice_room(&s).await);
    let (call, second_call) = (format!("channel:{room}"), format!("channel:{second_room}"));
    let (mut sender, mut viewer, mut other) = three_people(&s).await;
    for client in [&mut sender, &mut viewer, &mut other] {
        enter(client, &room).await;
        enter(client, &second_room).await;
    }
    let all = json!(["camera", "screen", "screen-sound"]);

    // Another device of the same person, which is not in the call.
    let mut phone = device(&s, s.member).await;
    for answer in [
        leave_out(&mut phone, &call, all.clone()).await,
        leave_out(&mut viewer, "channel:nowhere", all.clone()).await,
        leave_out(&mut viewer, &call, json!("camera")).await,
    ] {
        assert!(answer["ok"] == false && answer["error"].is_string(), "{answer}");
    }
    assert_eq!(comes(&sender, &call, &mut viewer, &mut other).await, everything_but(&[]), "a refusal changed something");

    leave_out(&mut viewer, &call, all.clone()).await;
    assert_eq!(comes(&sender, &second_call, &mut viewer, &mut other).await, everything_but(&[]), "in the other call");

    join_media(&mut viewer, &call).await;
    assert_eq!(comes(&sender, &call, &mut viewer, &mut other).await, everything_but(&[]), "joined again");

    leave_out(&mut viewer, &call, all.clone()).await;
    viewer.emit("voice-channel-leave", json!({"channelId": room})).await;
    viewer.event("voice-channel-left").await;
    enter(&mut viewer, &room).await;
    assert_eq!(comes(&sender, &call, &mut viewer, &mut other).await, everything_but(&[]), "left and came back");

    viewer.emit("voice-channel-leave", json!({"channelId": room})).await;
    viewer.event("voice-channel-left").await;
    drop(s.state.membership_gate.write().await); // leaving has finished
    let answer = leave_out(&mut viewer, &call, all).await;
    assert_eq!(answer["ok"], false, "in a call that it left: {answer}");
}

/// The app cannot play a sound from the middle: it needs the two packets that open it. A
/// screen may have been shared while its sound was left out.
#[tokio::test]
async fn a_screen_sound_that_began_meanwhile_can_be_played_once_it_is_wanted() {
    let s = start().await;
    let room = voice_room(&s).await;
    let call = format!("channel:{room}");
    let (mut sender, mut viewer, mut other) = three_people(&s).await;
    for client in [&mut sender, &mut viewer, &mut other] {
        enter(client, &room).await;
    }
    leave_out(&mut viewer, &call, json!(["screen-sound"])).await;
    let voice = |seq: u64| json!({"sessionId": call, "kind": "audio", "seq": seq, "payload": "AAAA", "name": format!("voice {seq}")});
    let screen = |seq: u64| json!({"sessionId": call, "kind": "audio", "source": "screen", "seq": seq, "payload": "AAAA", "name": format!("screen {seq}")});
    for packet in [voice(0), voice(1), screen(0), screen(1)] {
        sender.emit("wabidb-media", packet).await;
        other.event("wabidb-media").await;
    }
    assert_eq!(arrived(&mut viewer).await, ["voice 0", "voice 1"]);

    leave_out(&mut viewer, &call, json!(["camera"])).await;
    assert_eq!(arrived(&mut viewer).await, ["screen 0", "screen 1"], "a voice must not begin anew");
    leave_out(&mut viewer, &call, json!([])).await;
    assert!(arrived(&mut viewer).await.is_empty(), "it was there already");

    // Somebody whom staff deafened gets no sound by asking for it. It stays left out until
    // they may hear again and ask again.
    leave_out(&mut viewer, &call, json!(["screen-sound"])).await;
    s.state.wdb.deafen_user(&room, s.owner, s.member).await.unwrap();
    assert_eq!(leave_out(&mut viewer, &call, json!([])).await, json!({"ok": true, "leaveOut": ["screen-sound"]}));
    assert!(arrived(&mut viewer).await.is_empty(), "deafened");
    s.state.wdb.undeafen_user(&room, s.owner, s.member).await.unwrap();
    assert_eq!(leave_out(&mut viewer, &call, json!([])).await, json!({"ok": true, "leaveOut": []}));
    assert_eq!(arrived(&mut viewer).await, ["screen 0", "screen 1"], "no longer deafened");
}

/// This is for a line that is full. Then nothing more fits in the queue of the connection
/// (128 packets), and the answer gets lost. The pictures stop all the same, and asking again
/// brings what was lost.
#[tokio::test]
async fn on_a_full_line_the_pictures_stop_and_asking_again_brings_what_was_lost() {
    let s = start().await;
    let room = voice_room(&s).await;
    let call = format!("channel:{room}");
    let (mut sender, mut viewer, mut other) = three_people(&s).await;
    for client in [&mut sender, &mut viewer, &mut other] {
        enter(client, &room).await;
    }
    leave_out(&mut viewer, &call, json!(["screen-sound"])).await;
    let packet = |kind: &str, source: &str, seq: u64, name: &str| json!({"sessionId": call, "kind": kind, "source": source, "seq": seq, "payload": "AAAA", "name": name});
    for sound in [packet("audio", "screen", 0, "screen 0"), packet("audio", "screen", 1, "screen 1")] {
        sender.emit("wabidb-media", sound).await;
        other.event("wabidb-media").await;
    }
    // More than fits, and the viewer does not collect any of it.
    let pictures = vec![("wabidb-media", packet("video", "camera", 5, "picture")); 50];
    for _ in 0..3 {
        sender.burst(&pictures).await;
        for _ in &pictures {
            other.event("wabidb-media").await;
        }
    }

    viewer.emit_for_answer("wabidb-pictures", json!({"sessionId": call, "leaveOut": ["camera"]})).await;
    leave_out(&mut other, &call, json!([])).await;
    drop(s.state.membership_gate.write().await); // the server has done it
    viewer.event("wabidb-media").await; // collects what waits, so there is room again
    assert!(viewer.events.iter().all(|event| event[0] != "ack"), "the line was not full");
    sender.emit("wabidb-media", packet("video", "camera", 5, "one more picture")).await;
    other.event("wabidb-media").await;

    assert_eq!(leave_out(&mut viewer, &call, json!(["camera"])).await, json!({"ok": true, "leaveOut": ["camera"]}));
    let mut names = arrived(&mut viewer).await;
    names.retain(|name| name != "picture");
    assert_eq!(names, ["screen 0", "screen 1"]);
}
