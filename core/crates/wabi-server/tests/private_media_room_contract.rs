//! The media room of a DM or group closes by itself after five empty minutes.
//! Everything comes from `wabi_server::socketio`; `socketio_impl` is a second
//! build of the same source with its own lists.
#[path = "fixtures/room_news_server.rs"]
mod room_news_server;

use std::{collections::HashSet, time::{Duration, Instant}};

use room_news_server::Server;
use serde_json::{json, Value};
use wabi_server::{
    media::{MediaRoomStatus, PRIVATE_ROOM_EMPTY_PERIOD as PERIOD},
    socketio::{
        close_empty_private_media_rooms as pass, dm_link_forget, dm_link_remember, dm_ring_forget, dm_ring_remember,
        GroupCallParticipants, GroupCallSession, GroupCallSessions,
    },
};
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};

/// Links and rings are shared by the whole test program.
static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const SECOND: Duration = Duration::from_secs(1);

fn person(id: u64) -> String {
    format!("user-{id}")
}

fn calls(s: &Server) -> GroupCallSessions {
    s.state.group_call_sessions.read().unwrap().clone().unwrap().downcast_ref::<GroupCallSessions>().unwrap().clone()
}

async fn enter_group_call(s: &Server, chat: &str) {
    let mut connected_participants = GroupCallParticipants::default();
    connected_participants.join(&person(s.member), "device");
    calls(s).write().await.insert(chat.into(), GroupCallSession {
        channel_id: chat.into(), channel_name: "call".into(), initiator_stable_id: person(s.member), is_video_call: false,
        has_ever_established: true, last_invite_sender_id: "device".into(), invited_participants: HashSet::new(),
        connected_participants,
    });
}

async fn chat(s: &Server, name: &str, kind: ChannelKind) -> String {
    let chat = s.state.wdb.create_channel(name, kind, s.member, false).await.unwrap();
    for user in [s.member, s.holder] {
        s.state.wdb.add_channel_member(&chat, user, MemberRole::Member).await.unwrap();
    }
    chat
}

async fn media_room(s: &Server, chat: &str) -> String {
    s.state.media_registry.create_room(chat.into(), 10).await.unwrap().room_id
}

async fn is_open(s: &Server, room: &str) -> bool {
    s.state.media_registry.get_room(room).await.unwrap().status != MediaRoomStatus::Closed
}

fn sorted(rooms: Vec<String>) -> HashSet<String> {
    rooms.into_iter().collect()
}

fn forget_calls(s: &Server) {
    let (a, b) = (person(s.member), person(s.holder));
    dm_link_forget(&a, &b);
    dm_ring_forget(&a, &b);
    dm_ring_forget(&b, &a);
}

#[tokio::test]
async fn private_chat_media_rooms_close_after_the_call_stays_empty() {
    let _alone = ONE_AT_A_TIME.lock().await;
    let s = Server::start().await;
    forget_calls(&s);
    let (a, b) = (person(s.member), person(s.holder));
    let voice = s.room("talk", ChannelKind::Voice).await;
    let [quiet, busy] = [chat(&s, "quiet", ChannelKind::GroupDm).await, chat(&s, "busy", ChannelKind::GroupDm).await];
    let dm = chat(&s, "dm", ChannelKind::Dm).await;
    let [voice_room, quiet_room, busy_room, dm_room, gone_room, odd_room] = [
        media_room(&s, &voice).await, media_room(&s, &quiet).await, media_room(&s, &busy).await,
        media_room(&s, &dm).await, media_room(&s, "group-gone").await, media_room(&s, "ch_gone").await,
    ];
    s.state.media_registry.assign_room(&quiet_room, "node", Some("wss://helper.example".into())).await.unwrap();
    enter_group_call(&s, &busy).await;
    dm_link_remember(&a, &b);
    let before = s.state.wdb.engine().projection_state().applied_commit_seq();

    let t0 = Instant::now();
    assert!(pass(&s.state, t0).await.is_empty());
    assert!(pass(&s.state, t0 + PERIOD - SECOND).await.is_empty());
    assert_eq!(sorted(pass(&s.state, t0 + PERIOD).await), HashSet::from([quiet_room.clone(), gone_room.clone()]));
    let file: Value = serde_json::from_slice(&std::fs::read(s.dir.path().join("media_rooms.json")).unwrap()).unwrap();
    for room in [&quiet_room, &gone_room] {
        assert!(!is_open(&s, room).await);
        assert_eq!(file["rooms"][room]["status"], "closed");
        assert_eq!(file["rooms"][room]["assignedNodeId"], Value::Null);
    }

    // The calls end: a full period from the first pass that sees them empty.
    dm_link_forget(&a, &b);
    calls(&s).write().await.clear();
    let t1 = t0 + PERIOD + 60 * SECOND;
    assert!(pass(&s.state, t1).await.is_empty());
    assert!(pass(&s.state, t1 + PERIOD - SECOND).await.is_empty());
    assert_eq!(sorted(pass(&s.state, t1 + PERIOD).await), HashSet::from([busy_room, dm_room]));

    // A ring, in either direction, counts as well.
    let ringing = media_room(&s, &dm).await;
    for (caller, callee) in [(&a, &b), (&b, &a)] {
        dm_ring_remember(caller, callee);
        assert!(pass(&s.state, t1 + 3 * PERIOD).await.is_empty());
        assert!(pass(&s.state, t1 + 9 * PERIOD).await.is_empty());
        dm_ring_forget(caller, callee);
    }
    // Community rooms, and an id that says nothing, are left alone for good.
    pass(&s.state, t1 + 100 * PERIOD).await;
    assert_eq!(pass(&s.state, t1 + 101 * PERIOD).await, [ringing]);
    assert!(is_open(&s, &voice_room).await && is_open(&s, &odd_room).await);
    assert_eq!(s.state.wdb.engine().projection_state().applied_commit_seq(), before, "nothing is stored in WabiDB");
}

#[tokio::test]
async fn a_new_room_for_the_same_chat_gets_a_full_empty_period() {
    let _alone = ONE_AT_A_TIME.lock().await;
    let s = Server::start().await;
    let group = chat(&s, "group", ChannelKind::GroupDm).await;
    let mut now = Instant::now();
    for by_hand in [false, true] {
        let old = media_room(&s, &group).await;
        assert!(pass(&s.state, now).await.is_empty());
        if by_hand {
            s.state.media_registry.close_room(&old).await.unwrap();
        } else {
            assert_eq!(pass(&s.state, now + PERIOD).await, [old]);
        }
        let new = media_room(&s, &group).await;
        let first = now + PERIOD + 60 * SECOND;
        assert!(pass(&s.state, first).await.is_empty());
        assert!(pass(&s.state, first + PERIOD - SECOND).await.is_empty());
        assert_eq!(pass(&s.state, first + PERIOD).await, [new]);
        now = first + 10 * PERIOD;
    }
}

#[tokio::test]
async fn an_unreadable_private_chat_keeps_its_media_room() {
    let _alone = ONE_AT_A_TIME.lock().await;
    let s = Server::start().await;
    let group = chat(&s, "group", ChannelKind::GroupDm).await;
    let [room, gone] = [media_room(&s, &group).await, media_room(&s, "group-gone").await];
    let path = wabidb::engine::locks::ProjectionState::read_model_path(&s.dir.path().join("wabidb"));
    let changed = rusqlite::Connection::open(path).unwrap()
        .execute("UPDATE channels SET record = ?1 WHERE key = ?2", rusqlite::params![b"corrupt".to_vec(), group.as_bytes()]).unwrap();
    assert_eq!(changed, 1);
    let t0 = Instant::now();
    assert!(pass(&s.state, t0).await.is_empty());
    assert_eq!(pass(&s.state, t0 + 100 * PERIOD).await, [gone]);
    assert!(is_open(&s, &room).await);
}

#[tokio::test]
async fn without_the_live_call_list_nothing_is_closed() {
    let _alone = ONE_AT_A_TIME.lock().await;
    let s = Server::start().await;
    let room = media_room(&s, "group-gone").await;
    *s.state.group_call_sessions.write().unwrap() = None;
    let t0 = Instant::now();
    assert!(pass(&s.state, t0).await.is_empty());
    assert!(pass(&s.state, t0 + 100 * PERIOD).await.is_empty());
    assert!(is_open(&s, &room).await);
}

#[test]
fn the_minute_pass_runs_the_private_room_check() {
    let source = include_str!("../src/socketio/shared.rs");
    let sweep = &source[source.find("pub fn spawn_sweep_loop").unwrap()..];
    let block = &sweep[sweep.find("instance_operations.run(async {").unwrap()..];
    let block = &block[..block.find("}).await;").unwrap()];
    assert!(block.contains("close_empty_private_media_rooms(&state.app, Instant::now()).await;"));
}

/// A call that drops and comes back between two passes keeps its room.
#[tokio::test]
async fn entering_a_private_call_restarts_the_media_room_empty_clock() {
    let _alone = ONE_AT_A_TIME.lock().await;
    let s = Server::start().await;
    forget_calls(&s);
    let (x, y) = (s.member, s.holder);
    let group = "group-clock";
    let revision = s.state.wdb.create_group(group, "Clock", x, &[x, y]).await.unwrap();
    let mut caller = s.connect(x).await;
    caller.emit("create-dm", json!({"targetUserId": person(y)})).await;
    let mut pair = [person(x), person(y)];
    pair.sort();
    let dm = format!("dm-{}", pair.join("-"));
    caller.settle().await;
    assert!(s.state.wdb.get_channel(&dm).await.unwrap().is_some(), "{:?}", caller.events);

    let start = json!({"channelId": group, "requestId": "start"});
    let rejoin = json!({"channelId": group, "rejoin": true, "membershipRevision": revision.to_string(), "requestId": "rejoin"});
    let ring = json!({"targetUserId": person(y), "requestId": "ring"});
    for (part, chat, enter, answer) in [
        ("start", group, start, "group-call-started"), ("rejoin", group, rejoin, "group-call-started"), ("ring", dm.as_str(), ring, "call-ringing"),
    ] {
        let room = media_room(&s, chat).await;
        let t0 = Instant::now();
        assert!(pass(&s.state, t0).await.is_empty(), "{part}");
        caller.emit("call-initiate", enter).await;
        caller.event(answer).await;
        // The call is over again before anybody looks.
        calls(&s).write().await.clear();
        forget_calls(&s);
        assert!(pass(&s.state, t0 + PERIOD).await.is_empty(), "{part}: closed although somebody was just in the call");
        assert!(pass(&s.state, t0 + 2 * PERIOD - SECOND).await.is_empty(), "{part}");
        assert_eq!(pass(&s.state, t0 + 2 * PERIOD).await, [room], "{part}");
    }
}
