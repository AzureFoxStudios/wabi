//! V1: a community timeout takes a person out of every voice room and breakout
//! room, on every device, and keeps them out until it ends. Nobody is put back.
//! Private and group calls go on, and nobody can do this to the owner.
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::time::Duration;
use wabi_server::{channel_access::publication_gate, socketio::create_socket_layer};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

#[path = "fixtures/ai_space_server.rs"]
mod server;
#[path = "fixtures/socket_client.rs"]
mod socket_client;
#[path = "fixtures/unique_room.rs"]
mod rooms;
use rooms::unique_room;
use server::Server;
use socket_client::Client;

struct World {
    s: Server,
    text: String,
    main: String,
    breakout: String,
    elsewhere: String,
}

impl World {
    async fn new() -> Self {
        let mut s = Server::start().await;
        s.app = s.app.clone().layer(create_socket_layer(s.state.clone()));
        let mut rooms = Vec::new();
        for (name, kind) in [("text", ChannelKind::Text), ("main", ChannelKind::Voice), ("breakout", ChannelKind::Voice), ("elsewhere", ChannelKind::Voice)] {
            let room = unique_room(&s, name, kind).await;
            for user in [s.member, s.owner, s.admin, s.moderator] {
                s.state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
            }
            rooms.push(room);
        }
        let [text, main, breakout, elsewhere] = <[String; 4]>::try_from(rooms).unwrap();
        s.state.wdb.update_channel(&breakout, &json!({"parent_id": main}), s.owner).await.unwrap();
        Self { s, text, main, breakout, elsewhere }
    }

    async fn client(&self, user: u64) -> Client {
        Client::connect(&self.s.app, &self.s.bearer(user)).await
    }

    /// A report about something this person wrote in the text channel.
    async fn report(&self, user: u64) -> String {
        let message = self.s.state.wdb.send_message(&self.text, user, "reported", false, &[]).await.unwrap();
        let body = json!({"channelId": self.text, "messageId": message, "reason": "spam"});
        let reporter = if user == self.s.owner { self.s.member } else { self.s.owner };
        let (status, reply) = self.s.call("POST", "/server-center/reports", &self.s.bearer(reporter), body).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        format!("/server-center/reports/{}/action", reply["report"]["id"].as_str().unwrap())
    }

    async fn time_out(&self, user: u64) {
        let action = self.report(user).await;
        let body = json!({"kind": "channel_timeout", "minutes": 60, "reason": "cool off"});
        let (status, reply) = self.s.call("POST", &action, &self.s.bearer(self.s.owner), body).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
    }

    async fn end(&self, user: u64) {
        self.s.state.get_blacklist().await.unwrap().restrict_channel(&self.text, user as i64, "over", Some(1)).await.unwrap();
    }
}

async fn enter(client: &mut Client, event: &str, room: &str) -> (String, Value) {
    client.emit(event, json!({"channelId": room, "requestId": "r"})).await;
    client.one_of(&["voice-channel-admitted", "voice-channel-error"]).await
}

async fn enter_ok(client: &mut Client, room: &str) {
    let (event, reply) = enter(client, "voice-channel-join", room).await;
    assert_eq!(event, "voice-channel-admitted", "{reply}");
    relay(client, room).await;
}

async fn relay(client: &mut Client, room: &str) {
    client.emit("join-wabidb-call", json!({"channelId": room, "sessionId": format!("channel:{room}"), "requestId": "q"})).await;
    client.event("wabidb-call-joined").await;
}

async fn say(client: &Client, room: &str, words: &str) {
    client.emit("wabidb-media", json!({"sessionId": format!("channel:{room}"), "kind": "audio", "seq": 5, "data": words})).await;
}

fn heard(client: &Client, words: &str) -> bool {
    client.events.iter().any(|event| event[0] == "wabidb-media" && event[1]["data"] == words)
}

/// The people the last list of this room named.
async fn listed(watcher: &mut Client, room: &str) -> Vec<String> {
    watcher.emit("voice-channel-subscribe", json!({"channelId": room})).await;
    watcher.event("voice-channel-admitted").await;
    watcher.settle().await;
    let state = watcher.events.iter().rev().find(|e| e[0] == "voice-channel-state" && e[1]["channelId"] == room).unwrap();
    state[1]["members"].as_array().unwrap().iter().map(|p| p["userId"].as_str().unwrap().to_owned()).collect()
}

#[tokio::test]
async fn a_timeout_ends_every_voice_presence_and_leaves_the_group_call_alone() {
    let w = World::new().await;
    let (member, stable) = (w.s.member, format!("user-{}", w.s.member));
    let group = format!("group-{}", uuid::Uuid::new_v4());
    w.s.state.wdb.create_group(&group, "friends", w.s.owner, &[member, w.s.owner]).await.unwrap();
    let mut owner = w.client(w.s.owner).await;
    let mut talks = w.client(member).await;
    let mut listens = w.client(member).await;
    let mut calls = w.client(member).await;
    enter_ok(&mut owner, &w.main).await;
    enter_ok(&mut talks, &w.main).await;
    let (event, _) = enter(&mut listens, "voice-channel-subscribe", &w.breakout).await;
    assert_eq!(event, "voice-channel-admitted");
    relay(&mut listens, &w.breakout).await;
    // A group call at the same time, on a third device.
    let mut friend = w.client(w.s.owner).await;
    friend.emit("call-initiate", json!({"channelId": group, "requestId": "start"})).await;
    friend.event("group-call-started").await;
    calls.event("call-incoming").await;
    calls.emit("call-answer", json!({"channelId": group})).await;
    calls.event("group-call-admitted").await;
    relay(&mut friend, &group).await;
    relay(&mut calls, &group).await;
    say(&talks, &w.main, "before").await;
    assert_eq!(owner.event("wabidb-media").await["data"], "before");
    for client in [&mut owner, &mut talks, &mut listens, &mut friend, &mut calls] {
        client.settle().await;
        client.events.clear();
    }

    w.time_out(member).await;

    for (client, room) in [(&mut talks, &w.main), (&mut listens, &w.breakout)] {
        let told = client.event("voice-self-kicked").await;
        assert_eq!((told["channelId"].as_str(), told["reason"].as_str()), (Some(room.as_str()), Some("timeout")), "{told}");
        assert!(chrono::DateTime::parse_from_rfc3339(told["until"].as_str().unwrap()).unwrap() > chrono::Utc::now());
        assert!(told.get("userId").is_none(), "an older app would blame a moderator: {told}");
    }
    // The others hear of both rooms, in no fixed order.
    let mut rooms = Vec::new();
    for _ in 0..2 {
        let left = owner.event("voice-channel-user-left").await;
        assert_eq!(left["userId"], stable.as_str());
        rooms.push(left["channelId"].as_str().unwrap().to_owned());
    }
    assert!(rooms.contains(&w.main) && rooms.contains(&w.breakout), "{rooms:?}");
    assert_eq!(owner.event("screen-share-stopped").await["senderId"], stable.as_str());
    for room in [&w.main, &w.breakout] {
        assert!(!listed(&mut owner, room).await.contains(&stable), "still listed in {room}");
    }

    // Neither heard nor hearing, also for an app that ignores what it was told.
    say(&talks, &w.main, "after").await;
    say(&owner, &w.main, "secret").await;
    talks.settle().await;
    owner.settle().await;
    talks.settle().await;
    assert!(!heard(&owner, "after") && !heard(&talks, "secret"));

    // The group call goes on in both directions.
    assert!(!calls.saw("voice-self-kicked").await && !friend.saw("group-call-participant-left").await);
    say(&calls, &group, "still here").await;
    assert_eq!(friend.event("wabidb-media").await["data"], "still here");
    say(&friend, &group, "good").await;
    assert_eq!(calls.event("wabidb-media").await["data"], "good");
}

#[tokio::test]
async fn a_timed_out_person_cannot_come_in_and_can_when_it_ends() {
    let w = World::new().await;
    let mut member = w.client(w.s.member).await;
    let mut moderator = w.client(w.s.moderator).await;
    w.time_out(w.s.member).await;
    for room in [&w.main, &w.breakout, &w.elsewhere] {
        for event in ["voice-channel-join", "voice-channel-subscribe"] {
            let (answer, reply) = enter(&mut member, event, room).await;
            assert_eq!(answer, "voice-channel-error", "{event} {room}: {reply}");
            assert_eq!((reply["code"].as_str(), reply["requestId"].as_str()), (Some("timed_out"), Some("r")), "{reply}");
            assert!(reply["until"].is_string() && reply["error"].as_str().unwrap().contains(" until "), "{reply}");
        }
        member.emit("join-wabidb-call", json!({"channelId": room, "sessionId": format!("channel:{room}"), "requestId": "q"})).await;
        member.event("wabidb-call-denied").await;
    }
    // Neither they nor staff can move them in.
    let mv = json!({"targetUserId": format!("user-{}", w.s.member), "toChannelId": w.elsewhere});
    member.emit("move-user-to-voice-channel", mv.clone()).await;
    member.event("move-user-to-voice-channel-error").await;
    moderator.emit("move-user-to-voice-channel", mv).await;
    moderator.event("move-user-to-voice-channel-error").await;
    // The stored call list does not take them either.
    let session = format!("channel:{}", w.main);
    let call = json!({"session_id": session, "channel_id": w.main, "call_type": "audio-call", "transport": "wabidb", "max_participants": 0});
    let (status, reply) = w.s.call("POST", "/calls/sessions", &w.s.bearer(w.s.member), call).await;
    assert_eq!((status, reply["code"].as_str()), (StatusCode::FORBIDDEN, Some("timed_out")), "{reply}");

    w.end(w.s.member).await;
    assert!(!member.saw("voice-self-moved").await && !member.saw("voice-channel-admitted").await, "put back: {:?}", member.events);
    enter_ok(&mut member, &w.main).await;
    enter_ok(&mut moderator, &w.main).await;
    say(&member, &w.main, "back").await;
    assert_eq!(moderator.event("wabidb-media").await["data"], "back");
}

#[tokio::test]
async fn a_stored_voice_call_loses_a_timed_out_participant() {
    let w = World::new().await;
    let (wdb, bearer) = (&w.s.state.wdb, w.s.bearer(w.s.member));
    let id = format!("channel:{}", w.main);
    let call = json!({"session_id": id, "channel_id": w.main, "call_type": "audio-call", "transport": "wabidb", "max_participants": 0});
    let (status, reply) = w.s.call("POST", "/calls/sessions", &w.s.bearer(w.s.owner), call).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let join = json!({"stable_user_id": format!("user-{}", w.s.member)});
    let (status, reply) = w.s.call("POST", &format!("/calls/sessions/{id}/join"), &bearer, join.clone()).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    w.time_out(w.s.member).await;
    let here = wdb.get_call_participants(&id).await.unwrap().into_iter().any(|p| p.user_id == w.s.member && p.left_at_micros.is_none());
    assert!(!here, "still in the stored call");
    let (status, _) = w.s.call("POST", &format!("/calls/sessions/{id}/join"), &bearer, join).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn nobody_takes_the_owner_out_of_a_voice_room() {
    let w = World::new().await;
    let mut owner = w.client(w.s.owner).await;
    let mut admin = w.client(w.s.admin).await;
    enter_ok(&mut owner, &w.main).await;
    enter_ok(&mut admin, &w.main).await;
    std::fs::write(w.s.dir.path().join("admin_policies.json"), json!({"staff_peer_actions": {"adminsOnAdmins": true}}).to_string()).unwrap();
    let action = w.report(w.s.owner).await;
    let (status, reply) = w.s.call("POST", &action, &w.s.bearer(w.s.admin), json!({"kind": "channel_timeout", "minutes": 5, "reason": "x"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{reply}");
    // Not even a line written by hand.
    let until = chrono::Utc::now().timestamp() as u64 + 600;
    w.s.state.get_blacklist().await.unwrap().restrict_channel(&w.text, w.s.owner as i64, "by hand", Some(until)).await.unwrap();
    wabi_server::socketio::remove_timed_out_from_voice(&w.s.state, w.s.owner as i64).await;
    assert!(!owner.saw("voice-self-kicked").await);
    say(&owner, &w.main, "still heard").await;
    assert_eq!(admin.event("wabidb-media").await["data"], "still heard");
    enter_ok(&mut owner, &w.elsewhere).await;
}

async fn filter(w: &World, action: &str) {
    let rule = json!({"id": "f", "enabled": true, "name": "turnips", "pattern": "turnip", "match": "contains", "caseSensitive": false, "action": action, "timeoutMinutes": 5});
    let (status, reply) = w.s.call("PUT", "/server-center/safety", &w.s.bearer(w.s.owner), json!({"enabled": true, "rules": [rule]})).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
}

#[tokio::test]
async fn a_safety_rule_timeout_empties_the_voice_seat_too() {
    let w = World::new().await;
    filter(&w, "timeout").await;
    let mut member = w.client(w.s.member).await;
    enter_ok(&mut member, &w.main).await;
    let mut writer = w.client(w.s.member).await;
    writer.emit("message", json!({"channelId": w.text, "clientMessageId": "m", "text": "turnip"})).await;
    assert_eq!(writer.event("message-error").await["code"], "safety_timeout");
    assert_eq!(member.event("voice-self-kicked").await["reason"], "timeout");
}

/// Saving a board in a private chat takes the chat's gate and then the
/// retention lock; a rule fires under the retention lock and must not wait for
/// a gate there.
#[tokio::test]
async fn a_safety_rule_never_waits_for_a_board_that_is_being_saved() {
    for (action, code) in [("timeout", "safety_timeout"), ("ban", "safety_ban")] {
        let w = World::new().await;
        filter(&w, action).await;
        let mut member = w.client(w.s.member).await;
        let mut other = w.client(w.s.moderator).await;
        let held = publication_gate(&w.s.state, &w.text).write().await;
        member.emit("message", json!({"channelId": w.text, "clientMessageId": "m", "text": "turnip"})).await;
        let answer = tokio::time::timeout(Duration::from_secs(3), member.event("message-error")).await;
        assert_eq!(answer.expect("the rule waited for the gate")["code"], code);
        let lock = tokio::time::timeout(Duration::from_secs(3), w.s.state.retention_policy_lock.write()).await;
        drop(lock.expect("the retention lock is still held"));
        drop(held);
        other.settle().await;
    }
}

/// Whatever overlaps with the timeout, nobody is left behind in a room.
#[tokio::test]
async fn joining_or_being_moved_while_the_timeout_lands_leaves_nobody_inside() {
    let w = World::new().await;
    let (member, stable) = (w.s.member, format!("user-{}", w.s.member));
    let mut owner = w.client(w.s.owner).await;
    let mut first = w.client(member).await;
    let mut second = w.client(member).await;
    let list = w.s.state.get_blacklist().await.unwrap();
    for round in 0..12 {
        enter_ok(&mut first, &w.main).await;
        let until = chrono::Utc::now().timestamp() as u64 + 600;
        let land = async {
            for _ in 0..round { tokio::task::yield_now().await; }
            list.restrict_channel(&w.text, member as i64, "race", Some(until)).await.unwrap();
            wabi_server::socketio::remove_timed_out_from_voice(&w.s.state, member as i64).await;
        };
        tokio::join!(
            land,
            second.emit("voice-channel-join", json!({"channelId": w.elsewhere})),
            owner.emit("move-user-to-voice-channel", json!({"targetUserId": stable, "toChannelId": w.breakout})),
        );
        for client in [&mut first, &mut second, &mut owner] { client.settle().await; }
        for room in [&w.main, &w.breakout, &w.elsewhere] {
            assert!(!listed(&mut owner, room).await.contains(&stable), "round {round}: left in {room}");
        }
        list.remove_channel_timeouts(member as i64, &[w.text.clone()]).await.unwrap();
        for client in [&mut first, &mut second, &mut owner] { client.events.clear(); }
    }
}
