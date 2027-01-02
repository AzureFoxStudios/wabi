//! Watch together: two people, play, pause, jump, skip, the end of a video, a
//! late joiner, the three ways of control, a vote, no access, muted, removed
//! in the middle, limits, a replaced connection, both leave.
use serde_json::{json, Value};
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

    async fn client(&self, user: u64) -> Client {
        Client::connect(&self.s.app, &self.s.bearer(user)).await
    }
}

async fn join(client: &mut Client, room: &str) -> Value {
    client.emit("watch-join", json!({ "channelId": room })).await;
    client.one_of(&["watch-state", "watch-error"]).await.1
}

async fn add(client: &mut Client, room: &str, video: &str, title: &str) {
    client.emit("watch-add", json!({ "channelId": room, "videoId": video, "title": title })).await;
}

async fn state_where(client: &mut Client, ok: impl Fn(&Value) -> bool) -> Value {
    for _ in 0..20 {
        let state = client.event("watch-state").await;
        if ok(&state) { return state; }
    }
    panic!("watch-state never matched; last events {:?}", client.events);
}

#[tokio::test]
async fn watch_together_contract() {
    let w = World::new().await;
    let mut mira = w.client(w.s.member).await;
    let mut owen = w.client(w.s.owner).await;

    let denied = join(&mut mira, &w.dm).await;
    assert_eq!(denied["code"], "private", "{denied}");

    let first = join(&mut mira, &w.text).await;
    assert_eq!(first["channelId"], w.text);
    assert!(first["videoId"].is_null());

    add(&mut mira, &w.text, ONE, "Night walk").await;
    let playing = state_where(&mut mira, |state| state["videoId"] == ONE).await;
    assert_eq!(playing["playing"], true);
    assert_eq!(playing["title"], "Night walk");
    assert_eq!(playing["control"], "everybody");
    assert_eq!(playing["positionSec"], 0.0, "position is the one that belongs with atMs: {playing}");

    let late_before = join(&mut owen, &w.text).await;
    assert_eq!(late_before["videoId"], ONE);
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    owen.emit("watch-join", json!({ "channelId": w.text })).await;
    let late = state_where(&mut owen, |state| state["videoId"] == ONE).await;
    let stored = late["positionSec"].as_f64().unwrap_or(-1.0);
    let at = late["atMs"].as_u64().unwrap();
    let now = late["serverTimeMs"].as_u64().unwrap();
    let live = stored + (now.saturating_sub(at) as f64) / 1000.0;
    assert!(stored < 0.05, "late joiner JSON must not already include the wait: {late}");
    assert!(live >= 0.3 && live < 2.0, "late joiner lands at the right second: {late} live {live}");

    mira.emit("watch-pause", json!({ "channelId": w.text, "positionSec": 12.0 })).await;
    let paused = state_where(&mut owen, |state| state["playing"] == false).await;
    assert!((paused["positionSec"].as_f64().unwrap() - 12.0).abs() < 0.2, "{paused}");

    mira.emit("watch-play", json!({ "channelId": w.text, "positionSec": 12.0 })).await;
    let resumed = state_where(&mut owen, |state| state["playing"] == true).await;
    assert_eq!(resumed["videoId"], ONE);

    mira.emit("watch-seek", json!({ "channelId": w.text, "positionSec": 40.0 })).await;
    let jumped = state_where(&mut owen, |state| (state["positionSec"].as_f64().unwrap_or(0.0) - 40.0).abs() < 1.5).await;
    assert_eq!(jumped["videoId"], ONE);

    add(&mut owen, &w.text, TWO, "Second").await;
    let queued = state_where(&mut mira, |state| state["queue"].as_array().map(|q| q.len()) == Some(1)).await;
    assert_eq!(queued["queue"][0]["videoId"], TWO);

    mira.emit("watch-skip", json!({ "channelId": w.text })).await;
    let skipped = state_where(&mut owen, |state| state["videoId"] == TWO).await;
    assert_eq!(skipped["title"], "Second");

    add(&mut mira, &w.text, THREE, "Third").await;
    let _ = state_where(&mut owen, |state| state["queue"].as_array().map(|q| q.len()) == Some(1)).await;
    let item = state_where(&mut mira, |state| state["videoId"] == TWO).await;
    mira.emit("watch-ended", json!({ "channelId": w.text, "itemId": item["itemId"] })).await;
    let ended = state_where(&mut owen, |state| state["videoId"] == THREE).await;
    assert_eq!(ended["title"], "Third");

    owen.emit("watch-mode", json!({ "channelId": w.text, "mode": "starter" })).await;
    let starter = state_where(&mut mira, |state| state["control"] == "starter").await;
    assert_eq!(starter["starterUserId"], format!("user-{}", w.s.member));
    owen.emit("watch-pause", json!({ "channelId": w.text })).await;
    let refused = owen.event("watch-error").await;
    assert_eq!(refused["code"], "not_allowed", "{refused}");
    mira.emit("watch-pause", json!({ "channelId": w.text, "positionSec": 3.0 })).await;
    let _ = state_where(&mut owen, |state| state["playing"] == false).await;

    owen.emit("watch-mode", json!({ "channelId": w.text, "mode": "everybody" })).await;
    let _ = state_where(&mut mira, |state| state["control"] == "everybody").await;
    owen.emit("watch-mode", json!({ "channelId": w.text, "mode": "vote" })).await;
    let _ = state_where(&mut mira, |state| state["control"] == "vote").await;
    mira.emit("watch-play", json!({ "channelId": w.text, "positionSec": 3.0 })).await;
    let voting = state_where(&mut owen, |state| state["vote"]["action"] == "play").await;
    assert_eq!(voting["vote"]["needed"], 2);
    owen.emit("watch-vote", json!({ "channelId": w.text, "approve": true })).await;
    let voted = state_where(&mut mira, |state| state["playing"] == true && state["vote"].is_null()).await;
    assert_eq!(voted["videoId"], THREE);

    mira.emit("watch-add", json!({ "channelId": w.text, "videoId": "https://youtu.be/dQw4w9wgGcQ", "title": "no" })).await;
    let bad = mira.event("watch-error").await;
    assert_eq!(bad["code"], "bad_id", "{bad}");

    w.s.state.wdb.mute_user(&w.text, w.s.owner, w.s.member, i64::MAX).await.unwrap();
    mira.emit("watch-pause", json!({ "channelId": w.text })).await;
    let muted = mira.event("watch-error").await;
    assert_eq!(muted["code"], "cannot_write", "{muted}");

    let outsider_id = w.s.state.wdb.create_user("outsider", None, "registered-test-hash").await.unwrap();
    w.s.state.get_blacklist().await.unwrap().restrict_channel(&w.voice, outsider_id as i64, "ban", None).await.unwrap();
    let mut outsider = Client::connect(&w.s.app, &w.s.bearer(outsider_id)).await;
    let no_access = join(&mut outsider, &w.voice).await;
    assert!(no_access.get("error").is_some(), "{no_access}");

    let mut again = w.client(w.s.owner).await;
    let replaced = join(&mut again, &w.text).await;
    assert_eq!(replaced["viewers"].as_array().map(|v| v.len()), Some(2));
    owen.emit("watch-leave", json!({ "channelId": w.text })).await;
    again.emit("watch-join", json!({ "channelId": w.text })).await;
    let still = state_where(&mut again, |state| state["viewers"].as_array().map(|v| v.len()) == Some(2)).await;
    assert_eq!(still["videoId"], THREE);

    w.s.state.get_blacklist().await.unwrap().restrict_channel(&w.text, w.s.member as i64, "ban", None).await.unwrap();
    let io = w.s.state.socket_io().expect("socket layer");
    wabi_server::socketio::evict_channel_user(&io, &w.s.state, &w.text, w.s.member as i64).await;
    let gone = mira.one_of(&["watch-gone", "channel-access-revoked"]).await;
    assert!(gone.0 == "watch-gone" || gone.0 == "channel-access-revoked", "{gone:?}");
    mira.emit("watch-pause", json!({ "channelId": w.text })).await;
    let after = mira.one_of(&["watch-error", "watch-state"]).await;
    assert_eq!(after.0, "watch-error", "{after:?}");

    again.emit("watch-leave", json!({ "channelId": w.text })).await;
    let _ = again.event("watch-left").await;
}

#[tokio::test]
async fn watch_queue_limits() {
    let w = World::new().await;
    let mut mira = w.client(w.s.member).await;
    join(&mut mira, &w.text).await;
    add(&mut mira, &w.text, ONE, "One").await;
    let _ = state_where(&mut mira, |state| state["videoId"] == ONE).await;
    for n in 0..9 {
        let id = format!("aaaaaaaaaa{n}");
        add(&mut mira, &w.text, &id, "More").await;
        let _ = state_where(&mut mira, |state| state["queue"].as_array().map(|q| q.len()) == Some(n + 1)).await;
    }
    add(&mut mira, &w.text, "bbbbbbbbbbb", "Too many").await;
    let full = mira.event("watch-error").await;
    assert_eq!(full["code"], "per_person", "{full}");
}

#[tokio::test]
async fn watch_clock_and_pace() {
    let w = World::new().await;
    let mut mira = w.client(w.s.member).await;
    join(&mut mira, &w.text).await;
    let answer = mira.ask("watch-time", json!({ "t0": 1 })).await;
    assert_eq!(answer["t0"], 1);
    assert!(answer["serverTimeMs"].as_u64().unwrap() > 0, "{answer}");

    add(&mut mira, &w.text, ONE, "Night walk").await;
    let _ = state_where(&mut mira, |state| state["videoId"] == ONE).await;
    for n in 0..20 {
        mira.emit("watch-seek", json!({ "channelId": w.text, "positionSec": n as f64 })).await;
    }
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    let mut seeks = 0;
    mira.events.retain(|event| {
        if event[0] == "watch-state" { seeks += 1; false } else { true }
    });
    assert!(seeks <= 4, "twenty jumps in a second must not each go out: {seeks}");
}

#[tokio::test]
async fn watch_ended_vote_and_empty_notice() {
    let w = World::new().await;
    let mut mira = w.client(w.s.member).await;
    let mut owen = w.client(w.s.owner).await;
    join(&mut mira, &w.text).await;
    join(&mut owen, &w.text).await;
    add(&mut mira, &w.text, ONE, "Night walk").await;
    add(&mut mira, &w.text, TWO, "Second").await;
    let playing = state_where(&mut owen, |state| state["videoId"] == ONE && state["queue"].as_array().map(|q| q.len()) == Some(1)).await;

    owen.emit("watch-mode", json!({ "channelId": w.text, "mode": "starter" })).await;
    let _ = state_where(&mut mira, |state| state["control"] == "starter").await;
    owen.emit("watch-ended", json!({ "channelId": w.text, "itemId": playing["itemId"] })).await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    owen.emit("watch-join", json!({ "channelId": w.text })).await;
    let still = state_where(&mut owen, |state| state["videoId"] == ONE).await;
    assert_eq!(still["videoId"], ONE, "somebody who may not control cannot skip by ending: {still}");

    owen.emit("watch-mode", json!({ "channelId": w.text, "mode": "vote" })).await;
    let _ = state_where(&mut mira, |state| state["control"] == "vote").await;
    mira.emit("watch-pause", json!({ "channelId": w.text, "positionSec": 4.0 })).await;
    let _ = state_where(&mut owen, |state| state["vote"]["action"] == "pause").await;
    owen.emit("watch-seek", json!({ "channelId": w.text, "positionSec": 20.0 })).await;
    let busy = owen.event("watch-error").await;
    assert_eq!(busy["code"], "vote_busy", "{busy}");
    owen.emit("watch-vote", json!({ "channelId": w.text, "yes": true })).await;
    let paused = state_where(&mut mira, |state| state["playing"] == false && state["vote"].is_null()).await;
    assert_eq!(paused["videoId"], ONE);

    mira.emit("watch-leave", json!({ "channelId": w.text })).await;
    owen.emit("watch-leave", json!({ "channelId": w.text })).await;
    let mut gone = false;
    for _ in 0..10 {
        let notice = owen.event("watch-notice").await;
        if notice["running"] == false { gone = true; break; }
    }
    assert!(gone, "the line goes when nobody is watching");
}
