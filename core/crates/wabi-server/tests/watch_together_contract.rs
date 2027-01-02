//! Watch together over real connections: the video and the second everybody gets, who
//! hears of it, the three ways of control, votes, how often it goes out, and how
//! somebody loses the room. The rules themselves are tried in `watch_together.rs`.
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::time::Duration;
use wabi_server::socketio::create_socket_layer;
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

const ONE: &str = "dQw4w9wgGcQ";
const TWO: &str = "oHg5SJYRHA0";
const THREE: &str = "abcdefghijk";

struct World {
    s: Server,
    text: String,
    voice: String,
    dm: String,
}

impl World {
    async fn new() -> Self {
        let mut s = Server::start().await;
        s.app = s.app.clone().layer(create_socket_layer(s.state.clone()));
        let text = unique_room(&s, "text", ChannelKind::Text).await;
        let voice = unique_room(&s, "voice", ChannelKind::Voice).await;
        let dm = s.state.wdb.create_channel("dm", ChannelKind::Dm, s.owner, false).await.unwrap();
        for room in [&text, &voice, &dm] {
            for user in [s.member, s.owner, s.admin, s.moderator] {
                s.state.wdb.add_channel_member(room, user, MemberRole::Member).await.unwrap();
            }
        }
        Self { s, text, voice, dm }
    }

    /// Mira is an ordinary member, Owen the owner; both watch ONE, Mira started it.
    async fn watching(&self, room: &str) -> (Client, Client) {
        let (mut mira, mut owen) = (self.client(self.s.member).await, self.client(self.s.owner).await);
        join(&mut mira, room).await;
        mira.emit("watch-add", json!({ "channelId": room, "videoId": ONE, "title": "Night walk" })).await;
        state_where(&mut mira, "the video starts", |state| state["current"]["videoId"] == ONE).await;
        join(&mut owen, room).await;
        state_where(&mut mira, "Owen is there", |state| people(state) == 2).await;
        (mira, owen)
    }

    async fn client(&self, user: u64) -> Client {
        Client::connect(&self.s.app, &self.s.bearer(user)).await
    }
}

fn people(state: &Value) -> usize {
    state["viewers"].as_array().unwrap().len()
}

fn waiting(state: &Value) -> Vec<&str> {
    state["queue"].as_array().unwrap().iter().map(|item| item["videoId"].as_str().unwrap()).collect()
}

/// Where the video is at the moment the server wrote this.
fn second(state: &Value) -> f64 {
    let gone = state["serverTimeMs"].as_u64().unwrap() - state["atMs"].as_u64().unwrap();
    state["positionSec"].as_f64().unwrap() + if state["playing"] == true { gone as f64 / 1000.0 } else { 0.0 }
}

async fn join(client: &mut Client, room: &str) -> Value {
    client.emit("watch-join", json!({ "channelId": room })).await;
    client.one_of(&["watch-state", "watch-error"]).await.1
}

async fn press(client: &Client, room: &str, action: &str, more: Value) {
    let mut wish = json!({ "channelId": room, "action": action });
    wish.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    client.emit("watch-press", wish).await;
}

async fn refused(client: &mut Client, code: &str) {
    let error = client.event("watch-error").await;
    assert_eq!(error["code"], code, "{error}");
}

async fn state_where(client: &mut Client, what: &str, ok: impl Fn(&Value) -> bool) -> Value {
    let mut last = Value::Null;
    for _ in 0..30 {
        // `one_of` alone may wait for many quarters of a minute when nothing comes.
        let Ok((name, state)) = tokio::time::timeout(Duration::from_secs(15), client.one_of(&["watch-state", "watch-error"])).await
        else { panic!("{what}: nothing came; the last was {last}") };
        assert_eq!(name, "watch-state", "{what}: {state}, before it {last}");
        if ok(&state) { return state; }
        last = state;
    }
    panic!("{what}: never came; the last was {last}");
}

/// The line the others get, until it says this.
async fn notice_where(client: &mut Client, what: &str, ok: impl Fn(&Value) -> bool) -> Value {
    for _ in 0..30 {
        let notice = client.event("watch-notice").await;
        if ok(&notice) { return notice; }
    }
    panic!("{what}: never came");
}

#[tokio::test]
async fn two_people_see_the_same_second() {
    let w = World::new().await;
    let (mut mira, mut owen) = (w.client(w.s.member).await, w.client(w.s.owner).await);
    for (room, code) in [(&w.dm, "private"), (&"nowhere".to_string(), "no_access")] {
        let error = join(&mut mira, room).await;
        assert_eq!(error["code"], code, "{error}");
    }
    let empty = join(&mut mira, &w.text).await;
    assert!(empty["current"].is_null() && people(&empty) == 1, "{empty}");

    mira.emit("watch-add", json!({ "channelId": w.text, "videoId": ONE, "title": "Night walk" })).await;
    let playing = state_where(&mut mira, "it starts", |state| state["current"]["videoId"] == ONE).await;
    assert_eq!((&playing["playing"], &playing["control"]), (&json!(true), &json!("everybody")));
    assert_eq!(playing["positionSec"], 0.0, "the position belongs with atMs: {playing}");

    // Somebody who comes later gets the second that is now, and the others hear of them.
    tokio::time::sleep(Duration::from_millis(600)).await;
    let late = join(&mut owen, &w.text).await;
    assert_eq!(late["positionSec"], 0.0, "what has gone by since is not counted twice: {late}");
    assert!((0.6..3.0).contains(&second(&late)), "{late}");
    let both = state_where(&mut mira, "Mira hears that Owen came", |state| people(state) == 2).await;
    assert_eq!(both["viewers"][0]["userId"], format!("user-{}", w.s.member), "whoever came first stays first");

    press(&mira, &w.text, "pause", json!({ "positionSec": 12.0 })).await;
    let paused = state_where(&mut owen, "the pause", |state| state["playing"] == false).await;
    assert_eq!(paused["positionSec"], 12.0);
    press(&owen, &w.text, "play", json!({ "positionSec": 12.0 })).await;
    let on = state_where(&mut mira, "it goes on", |state| state["playing"] == true && state["positionSec"] == 12.0).await;
    assert!(second(&on) < 13.0, "{on}");
    press(&mira, &w.text, "seek", json!({ "positionSec": 40.0 })).await;
    let jumped = state_where(&mut owen, "the jump", |state| state["positionSec"] == 40.0).await;
    assert!(jumped["rev"].as_u64() > on["rev"].as_u64(), "an app can tell which is newer");

    for (who, video) in [(&owen, TWO), (&mira, THREE)] {
        who.emit("watch-add", json!({ "channelId": w.text, "videoId": video, "title": "" })).await;
    }
    let queued = state_where(&mut mira, "both wait", |state| waiting(state).len() == 2).await;
    assert_eq!(waiting(&queued), [TWO, THREE]);
    press(&mira, &w.text, "skip", json!({})).await;
    let skipped = state_where(&mut owen, "the next one", |state| state["current"]["videoId"] == TWO).await;

    // Every app says when a video is over; only the first of them moves on.
    for who in [&mira, &owen] {
        who.emit("watch-ended", json!({ "channelId": w.text, "itemId": skipped["current"]["id"] })).await;
    }
    state_where(&mut owen, "the end brings the next", |state| state["current"]["videoId"] == THREE).await;
    mira.settle().await;
    let now = join(&mut w.client(w.s.admin).await, &w.text).await;
    assert_eq!(now["current"]["videoId"], THREE, "{now}");

    mira.emit("watch-add", json!({ "channelId": w.text, "videoId": "https://youtu.be/dQw4w9wgGcQ" })).await;
    refused(&mut mira, "bad_id").await;
    // No room, no player: whoever isn't watching changes nothing.
    let admin = &mut w.client(w.s.moderator).await;
    press(admin, &w.text, "pause", json!({})).await;
    refused(admin, "join_first").await;
}

#[tokio::test]
async fn a_title_comes_from_whoever_added_the_video() {
    let w = World::new().await;
    let (mut mira, mut owen) = w.watching(&w.text).await;
    owen.emit("watch-add", json!({ "channelId": w.text, "videoId": TWO, "title": "" })).await;
    let item = state_where(&mut mira, "it waits", |state| waiting(state) == [TWO]).await["queue"][0]["id"].clone();
    mira.emit("watch-title", json!({ "channelId": w.text, "itemId": item, "title": "Not mine" })).await;
    mira.settle().await;
    owen.emit("watch-title", json!({ "channelId": w.text, "itemId": item, "title": "A walk\nin the rain" })).await;
    let named = state_where(&mut mira, "the title", |state| state["queue"][0]["title"] != "").await;
    assert_eq!(named["queue"][0]["title"], "A walkin the rain", "from Owen, on one line");
    owen.emit("watch-title", json!({ "channelId": w.text, "itemId": item, "title": "Something else" })).await;
    owen.settle().await;
    let now = join(&mut w.client(w.s.admin).await, &w.text).await;
    assert_eq!(now["queue"][0]["title"], "A walkin the rain", "once");
}

#[tokio::test]
async fn the_starter_or_a_vote_controls_it() {
    let w = World::new().await;
    let (mut mira, mut owen) = w.watching(&w.text).await;
    let mut admin = w.client(w.s.admin).await;
    join(&mut admin, &w.text).await;

    press(&mira, &w.text, "mode", json!({ "mode": "starter" })).await;
    let starter = state_where(&mut owen, "Mira controls it", |state| state["control"] == "starter").await;
    assert_eq!(starter["starterId"], format!("user-{}", w.s.member));
    press(&owen, &w.text, "pause", json!({})).await;
    refused(&mut owen, "not_allowed").await;
    // One of three says it is over, and may not control it.
    owen.emit("watch-ended", json!({ "channelId": w.text, "itemId": starter["current"]["id"] })).await;
    owen.settle().await;
    press(&mira, &w.text, "pause", json!({ "positionSec": 3.0 })).await;
    let paused = state_where(&mut owen, "the pause", |state| state["playing"] == false).await;
    assert_eq!(paused["current"]["videoId"], ONE, "nobody skips by saying it is over: {paused}");

    press(&mira, &w.text, "mode", json!({ "mode": "vote" })).await;
    state_where(&mut owen, "by vote", |state| state["control"] == "vote").await;
    press(&mira, &w.text, "play", json!({ "positionSec": 3.0 })).await;
    let voting = state_where(&mut owen, "the question", |state| state["vote"]["action"] == "play").await;
    assert_eq!((&voting["vote"]["needed"], &voting["vote"]["yes"], &voting["playing"]), (&json!(2), &json!(1), &json!(false)));
    press(&owen, &w.text, "seek", json!({ "positionSec": 20.0 })).await;
    refused(&mut owen, "vote_busy").await;
    owen.emit("watch-vote", json!({ "channelId": w.text, "vote": 0, "yes": true })).await;
    owen.settle().await;
    admin.settle().await;
    admin.events.clear();
    let asked = join(&mut admin, &w.text).await;
    assert_eq!(asked["vote"]["yes"], 1, "an answer to an older question doesn't count: {asked}");
    owen.emit("watch-vote", json!({ "channelId": w.text, "vote": voting["vote"]["id"], "yes": true })).await;
    let on = state_where(&mut mira, "more than half said yes", |state| state["control"] == "vote" && state["playing"] == true).await;
    assert!(on["vote"].is_null() && on["positionSec"] == 3.0, "{on}");
}

#[tokio::test]
async fn everybody_hears_when_a_vote_runs_out() {
    let w = World::new().await;
    let (mira, mut owen) = w.watching(&w.text).await;
    press(&mira, &w.text, "mode", json!({ "mode": "vote" })).await;
    press(&mira, &w.text, "skip", json!({})).await;
    state_where(&mut owen, "the question", |state| state["vote"]["action"] == "skip").await;
    // Nobody presses anything. `one_of` alone gives up after ten seconds.
    owen.count_for("watch-state", wabi_server::watch_together::VOTE_LIFE).await;
    let over = state_where(&mut owen, "it is over", |state| state["vote"].is_null()).await;
    assert_eq!(over["current"]["videoId"], ONE);
    assert_eq!(people(&over), 2, "the vote itself ended, not somebody's connection: {over}");
}

#[tokio::test]
async fn a_muted_person_watches_and_changes_nothing() {
    let w = World::new().await;
    let (mut mira, mut owen) = w.watching(&w.text).await;
    let now = join(&mut owen, &w.text).await;
    w.s.state.wdb.mute_user(&w.text, w.s.owner, w.s.member, i64::MAX).await.unwrap();
    for (event, body) in [
        ("watch-press", json!({ "channelId": w.text, "action": "pause" })),
        ("watch-press", json!({ "channelId": w.text, "action": "skip" })),
        ("watch-add", json!({ "channelId": w.text, "videoId": TWO })),
        ("watch-remove", json!({ "channelId": w.text, "itemId": "w1" })),
        ("watch-vote", json!({ "channelId": w.text, "vote": 1, "yes": true })),
    ] {
        mira.emit(event, body).await;
        refused(&mut mira, "cannot_write").await;
    }
    // "It is over" gets no answer, and is no way around it.
    mira.emit("watch-ended", json!({ "channelId": w.text, "itemId": now["current"]["id"] })).await;
    mira.settle().await;
    let after = join(&mut mira, &w.text).await;
    assert_eq!((&after["current"]["videoId"], &after["playing"]), (&json!(ONE), &json!(true)), "{after}");
}

#[tokio::test]
async fn the_queue_has_an_end() {
    let w = World::new().await;
    let (mut mira, mut owen) = w.watching(&w.text).await;
    let add = |n: usize| json!({ "channelId": w.text, "videoId": format!("aaaaaaaaaa{n}"), "title": "More" });
    for n in 0..9 {
        mira.emit("watch-add", add(n)).await;
        state_where(&mut mira, "one more", |state| waiting(state).len() == n + 1).await;
    }
    mira.emit("watch-add", json!({ "channelId": w.text, "videoId": THREE })).await;
    refused(&mut mira, "per_person").await;
    owen.emit("watch-add", add(0)).await;
    let error = loop { let (name, body) = owen.one_of(&["watch-error", "watch-state"]).await; if name == "watch-error" { break body; } };
    assert_eq!(error["code"], "already", "{error}");
}

#[tokio::test]
async fn twenty_jumps_in_a_second_go_out_a_few_times() {
    let w = World::new().await;
    let (mut mira, mut owen) = w.watching(&w.text).await;
    let answer = mira.ask("watch-time", json!({ "t0": 1 })).await;
    assert!(answer["t0"] == 1 && answer["serverTimeMs"].as_u64().unwrap() > 0, "{answer}");

    let mut others = w.client(w.s.admin).await;
    others.settle().await;
    owen.settle().await;
    others.events.clear();
    owen.events.clear();
    let jumps: Vec<(&str, Value)> = (1..=20)
        .map(|n| ("watch-press", json!({ "channelId": w.text, "action": "seek", "positionSec": n }))).collect();
    let began = tokio::time::Instant::now();
    mira.burst(&jumps).await;
    let states = owen.count_for("watch-state", Duration::from_millis(1500)).await;
    let allowed = began.elapsed().as_millis() as usize / 250 + 2;
    assert!((1..=allowed).contains(&states), "{states} of at most {allowed}");
    others.settle().await;
    let notices: Vec<&Value> = others.events.iter().filter(|event| event[0] == "watch-notice").collect();
    assert!(notices.is_empty(), "nothing new for the others: {notices:?}");
    let last = owen.events.iter().rev().find(|event| event[0] == "watch-state").unwrap()[1].clone();
    let now = join(&mut w.client(w.s.moderator).await, &w.text).await;
    assert_eq!(last["positionSec"], now["positionSec"], "everybody ends where the room is");
}

/// The line above the messages comes and goes for people who don't watch.
#[tokio::test]
async fn the_others_get_one_line() {
    let w = World::new().await;
    let mut admin = w.client(w.s.admin).await;
    let (mira, owen) = w.watching(&w.text).await;
    let both = notice_where(&mut admin, "two are watching", |notice| notice["viewerCount"] == 2).await;
    assert_eq!((&both["running"], &both["title"], &both["userId"]), (&json!(true), &json!("Night walk"), &json!(format!("user-{}", w.s.member))));
    let mut late = Client::knock(&w.s.app, &w.s.bearer(w.s.moderator)).await.0;
    late.emit("join", json!("ignored")).await;
    let init = late.event("init").await;
    assert_eq!(init["watchTogether"], true, "an app asks for it only where the server knows it");
    assert_eq!(init["watchNotices"][&w.text]["viewerCount"], 2, "{}", init["watchNotices"]);

    for who in [&mira, &owen] { who.emit("watch-leave", json!({ "channelId": w.text })).await; }
    notice_where(&mut admin, "it goes when nobody is watching", |notice| notice["running"] == false).await;
    // Whoever comes back soon finds it running on.
    let back = join(&mut admin, &w.text).await;
    assert_eq!((&back["current"]["videoId"], &back["playing"]), (&json!(ONE), &json!(true)), "{back}");
}

#[tokio::test]
async fn two_windows_are_one_person() {
    let w = World::new().await;
    let (mut mira, owen) = w.watching(&w.text).await;
    let mut window = w.client(w.s.owner).await;
    assert_eq!(people(&join(&mut window, &w.text).await), 2);
    owen.emit("watch-leave", json!({ "channelId": w.text })).await;
    window.settle().await;
    assert_eq!(people(&join(&mut mira, &w.text).await), 2, "the other window still watches");
    window.emit("watch-leave", json!({ "channelId": w.text })).await;
    state_where(&mut mira, "now Owen left", |state| people(state) == 1).await;

    // And once more, without a goodbye to the video: the window is closed.
    join(&mut window, &w.text).await;
    state_where(&mut mira, "Owen is back", |state| people(state) == 2).await;
    window.close().await;
    state_where(&mut mira, "Owen closed Wabi", |state| people(state) == 1).await;
}

/// Ban, role, timeout, a deleted channel: the player goes away, the others see one
/// person less, and there is no way back in.
#[tokio::test]
async fn whoever_loses_the_channel_loses_the_video() {
    let w = World::new().await;
    let owner = w.s.bearer(w.s.owner);

    // A ban.
    let (mut mira, mut owen) = w.watching(&w.text).await;
    w.s.state.get_blacklist().await.unwrap().restrict_channel(&w.text, w.s.member as i64, "ban", None).await.unwrap();
    wabi_server::socketio::evict_channel_user(&w.s.state.socket_io().unwrap(), &w.s.state, &w.text, w.s.member as i64).await;
    assert_eq!(mira.event("watch-gone").await["channelId"], w.text);
    state_where(&mut owen, "one person less", |state| people(state) == 1).await;
    mira.events.clear();
    press(&mira, &w.text, "pause", json!({})).await;
    refused(&mut mira, "no_access").await;
    assert_eq!(join(&mut mira, &w.text).await["code"], "no_access");

    // The channel is for moderators from now on.
    let (mut mira, mut owen) = w.watching(&w.voice).await;
    let gate = format!("/server-center/channel-gates/{}", w.voice);
    let (status, answer) = w.s.call("PUT", &gate, &owner, json!({ "minRole": "moderator" })).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(mira.event("watch-gone").await["channelId"], w.voice);
    state_where(&mut owen, "one person less", |state| people(state) == 1).await;
    mira.events.clear();
    assert_eq!(join(&mut mira, &w.voice).await["code"], "no_access");

    // The channel is deleted.
    let room = unique_room(&w.s, "short", ChannelKind::Text).await;
    w.s.state.wdb.add_channel_member(&room, w.s.member, MemberRole::Member).await.unwrap();
    let (mut mira, mut owen) = w.watching(&room).await;
    let (status, answer) = w.s.call("DELETE", &format!("/channels/{room}"), &owner, Value::Null).await;
    assert!(status.is_success(), "{answer}");
    for who in [&mut mira, &mut owen] { assert_eq!(who.event("watch-gone").await["channelId"], room); }
}

#[tokio::test]
async fn a_timeout_ends_watching_everywhere_until_it_is_over() {
    let w = World::new().await;
    let (mut mira, mut owen) = w.watching(&w.voice).await;
    let list = w.s.state.get_blacklist().await.unwrap();
    let message = w.s.state.wdb.send_message(&w.text, w.s.member, "reported", false, &[]).await.unwrap();
    let report = json!({ "channelId": w.text, "messageId": message, "reason": "spam" });
    let (_, reply) = w.s.call("POST", "/server-center/reports", &w.s.bearer(w.s.owner), report).await;
    let action = format!("/server-center/reports/{}/action", reply["report"]["id"].as_str().unwrap());
    let body = json!({ "kind": "channel_timeout", "minutes": 60, "reason": "cool off" });
    let (status, answer) = w.s.call("POST", &action, &w.s.bearer(w.s.owner), body).await;
    assert_eq!(status, StatusCode::OK, "{answer}");

    assert_eq!(mira.event("watch-gone").await["channelId"], w.voice, "also where the timeout wasn't given");
    state_where(&mut owen, "one person less", |state| people(state) == 1).await;
    mira.events.clear();
    for room in [&w.voice, &w.text] {
        let answer = join(&mut mira, room).await;
        assert!(answer["code"] == "timed_out" || answer["code"] == "no_access", "{room}: {answer}");
    }
    list.restrict_channel(&w.text, w.s.member as i64, "over", Some(1)).await.unwrap();
    assert_eq!(people(&join(&mut mira, &w.voice).await), 2);
}

/// Closing breakout rooms deletes them, so it ends what runs there.
#[tokio::test]
async fn a_closed_breakout_room_ends_its_video() {
    let w = World::new().await;
    let mut owen = w.client(w.s.owner).await;
    owen.emit("create-breakout-rooms", json!({ "parentChannelId": w.voice, "roomCount": 1 })).await;
    let made = owen.event("breakout-rooms-created").await;
    let room = made["rooms"][0]["id"].as_str().unwrap().to_owned();
    let (mut mira, _owen) = w.watching(&room).await;
    owen.emit("close-breakout-rooms", json!({ "parentChannelId": w.voice })).await;
    assert_eq!(mira.event("watch-gone").await["channelId"], room);
}
