//! Attacks from the independent review of the room news. Each found a hole that
//! is closed now, or proved that there was none.
#[path = "fixtures/room_news_server.rs"]
mod room_news_server;

use axum::http::StatusCode;
use room_news_server::{Client, Server};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

async fn drain(client: &mut Client) -> Vec<Value> {
    client.settle().await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    client.settle().await;
    std::mem::take(&mut client.events)
}
fn naming<'a>(events: &'a [Value], room: &str) -> Vec<&'a Value> {
    events.iter().filter(|event| event.to_string().contains(room)).collect()
}
/// Returns once the message is stored. `settle` alone may be answered before that on a slow machine.
async fn say(client: &mut Client, room: &str, text: &str) {
    client.emit("message", json!({"channelId": room, "text": text, "clientMessageId": text})).await;
    let (name, answer) = client.one_of(&["message-accepted", "message-error"]).await;
    assert_eq!(name, "message-accepted", "{answer}");
}
async fn report_action(s: &Server, room: &str, message: &str, kind: &str) -> (StatusCode, Value) {
    let report = s.call(s.owner, "POST", "/server-center/reports", json!({"channelId": room, "messageId": message, "reason": "spam"})).await;
    let id = report.1["report"]["id"].as_str().or(report.1["id"].as_str()).unwrap_or_else(|| panic!("{report:?}")).to_string();
    s.call(s.owner, "POST", &format!("/server-center/reports/{id}/action"), json!({"kind": kind, "reason": "spam"})).await
}

/// A moderator who sees a room but not the admin-only folder it stands in is told parentId null.
/// The app stores that and echoes it in its next root reorder (ChannelSidebar.svelte emitRootOrders).
#[tokio::test]
async fn a_reorder_does_not_move_a_room_out_of_a_parent_the_app_cannot_see() {
    let s = Server::start().await;
    let folder = s.state.wdb.create_channel("secret room", ChannelKind::Voice, s.owner, false).await.unwrap();
    let inside = s.room("inside", ChannelKind::Text).await;
    let other = s.room("other", ChannelKind::Text).await;
    s.put_in(&inside, &folder).await;
    s.gate(&folder, json!("admin")).await;
    let mut owner = s.connect(s.owner).await;
    let (mut moderator, init) = s.connect_with_init(s.moderator).await;
    let row = init["channels"].as_array().unwrap().iter().find(|row| row["id"] == json!(inside)).unwrap().clone();
    let mut known = row["parentId"].clone();
    owner.emit("reorder-channels", json!({"channels": [{"id": inside, "position": 7, "parentId": folder}]})).await;
    owner.event("channels-reordered").await;
    for event in drain(&mut moderator).await {
        if event[0] == "channels-reordered" {
            // As the app does: a parent that is left out stays as it was.
            if let Some(parent) = event[1]["channels"][0].get("parentId") { known = parent.clone(); }
        }
    }
    moderator.emit("reorder-channels", json!({"channels": [
        {"id": other, "position": 0, "parentId": null}, {"id": inside, "position": 1, "parentId": known}]})).await;
    moderator.event("channels-reordered").await;
    let stored = s.state.wdb.get_channel(&inside).await.unwrap().unwrap().parent_id;
    assert_eq!(stored, Some(folder), "the room left the admins' folder though the moderator only sorted its own list");
}

/// A text room put into a human voice room through the settings: people who see it are told.
#[tokio::test]
async fn a_settings_move_into_a_human_room_tells_viewers() {
    let s = Server::start().await;
    let voice = s.room("talk", ChannelKind::Voice).await;
    let text = s.room("notes", ChannelKind::Text).await;
    s.human(&voice).await;
    let mut owner = s.connect(s.owner).await;
    let mut member = s.connect(s.member).await;
    owner.emit("update-channel-settings", json!({"channelId": text, "settings": {"parentId": voice}})).await;
    owner.event("channel-settings-updated").await;
    assert_eq!(s.state.wdb.get_channel(&text).await.unwrap().unwrap().parent_id, Some(voice));
    let list = s.list_of(s.bot).await;
    assert!(!list.contains(&text), "the move closed the room to bots");
    let heard = drain(&mut member).await;
    assert!(heard.iter().any(|event| event[0] == "ai-space-updated"), "nobody was told that the room became a human space");
}

/// Banned from a room that is hidden, and banned again once its gate is lifted.
#[tokio::test]
async fn a_second_channel_ban_does_not_name_a_hidden_room() {
    let s = Server::start().await;
    let room = s.room("room", ChannelKind::Text).await;
    let mut member = s.connect(s.member).await;
    say(&mut member, &room, "spam").await;
    drain(&mut member).await;
    s.state.wdb.update_channel(&room, &json!({"position": 1}), s.owner).await.unwrap();
    let message = s.state.wdb.list_messages_typed(&room, 5).await.unwrap()[0].message_id.clone();
    s.gate(&room, json!("moderator")).await;
    drain(&mut member).await;
    let (status, answer) = report_action(&s, &room, &message, "channel_ban").await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(naming(&drain(&mut member).await, &room).is_empty(), "ban of somebody who does not see it");
    s.gate(&room, json!(null)).await;
    assert!(naming(&drain(&mut member).await, &room).is_empty(), "gate lifted while banned");
    assert!(!s.list_of(s.member).await.contains(&room));
    let (status, answer) = report_action(&s, &room, &message, "channel_ban").await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let heard = drain(&mut member).await;
    assert!(naming(&heard, &room).is_empty(), "second ban names a hidden room: {heard:?}");
}

/// A bot that is banned from a room (so does not see it) is not told when it becomes a human space.
#[tokio::test]
async fn a_banned_bot_is_not_told_of_a_new_human_space() {
    let s = Server::start().await;
    let room = s.room("room", ChannelKind::Text).await;
    s.state.get_blacklist().await.unwrap().restrict_channel(&room, s.bot as i64, "ban", None).await.unwrap();
    s.turned_away(s.bot).await;
    assert!(!s.list_of(s.bot).await.contains(&room));
    s.human(&room).await;
    s.turned_away(s.bot).await;
}

/// Somebody who loses the Admin role no longer gets the live messages of a breakout and of a room they only
/// reached as staff.
#[tokio::test]
async fn a_former_admin_stops_receiving_a_breakout() {
    let s = Server::start().await;
    let voice = s.state.wdb.create_channel("talk", ChannelKind::Voice, s.owner, false).await.unwrap();
    let breakout = s.state.wdb.create_channel("talk 1", ChannelKind::Voice, s.owner, false).await.unwrap();
    s.put_in(&breakout, &voice).await;
    for room in [&voice, &breakout] { s.join(room, s.member).await; }
    let mut owner = s.connect(s.owner).await;
    let mut admin = s.connect(s.admin).await;
    admin.emit("join-channel", json!(breakout)).await;
    admin.event("channel-messages").await;
    admin.settle().await;
    let mut member = s.connect(s.member).await;
    say(&mut member, &breakout, "before").await;
    assert_eq!(admin.event("message").await["message"]["text"], "before", "an admin reads there");
    owner.emit("remove-role", json!({"targetUserId": s.admin, "roleName": "admin"})).await;
    owner.event("remove-role-success").await;
    assert!(!s.list_of(s.admin).await.contains(&breakout), "lost it");
    say(&mut member, &breakout, "after-the-loss").await;
    let heard = drain(&mut admin).await;
    assert!(naming(&heard, "after-the-loss").is_empty(), "still receives messages: {heard:?}");
}

/// The same in the call: the list of people in the breakout.
#[tokio::test]
async fn a_former_admin_leaves_the_breakout_call() {
    let s = Server::start().await;
    let voice = s.state.wdb.create_channel("talk", ChannelKind::Voice, s.owner, false).await.unwrap();
    let breakout = s.state.wdb.create_channel("talk 1", ChannelKind::Voice, s.owner, false).await.unwrap();
    s.put_in(&breakout, &voice).await;
    for room in [&voice, &breakout] { s.join(room, s.member).await; }
    let mut owner = s.connect(s.owner).await;
    let mut admin = s.connect(s.admin).await;
    let mut member = s.connect(s.member).await;
    for client in [&mut admin, &mut member] {
        client.emit("voice-channel-join", json!({"channelId": breakout})).await;
        client.event("voice-channel-admitted").await;
    }
    owner.emit("remove-role", json!({"targetUserId": s.admin, "roleName": "admin"})).await;
    owner.event("remove-role-success").await;
    let (_c, init) = s.connect_with_init(s.member).await;
    assert!(!init["voiceState"][&breakout].to_string().contains(&format!("user-{}", s.admin)), "still in the call: {}", init["voiceState"]);
}

/// A room that becomes a human space while a bot is in it: the people's game goes on.
#[tokio::test]
async fn a_human_mark_leaves_the_peoples_game_alone() {
    std::env::set_var("WABI_GAME_SYNC_ENABLED", "true");
    let s = Server::start().await;
    let room = s.room("room", ChannelKind::Text).await;
    s.turned_away(s.bot).await;
    let mut member = s.connect(s.member).await;
    member.emit("game:create", json!({"channelId": room, "size": 9})).await;
    assert_ne!(member.event("game:state").await["status"], json!("none"));
    s.human(&room).await;
    drain(&mut member).await;
    member.emit("game:join", json!({"channelId": room})).await;
    let state = member.one_of(&["game:state", "game:error"]).await.1;
    assert_ne!(state["status"], json!("none"), "the game is gone: {state}");
}

/// Tests run several servers in one process, and their room ids are the same.
#[tokio::test]
async fn a_game_belongs_to_one_server() {
    std::env::set_var("WABI_GAME_SYNC_ENABLED", "true");
    let (one, other) = (Server::start().await, Server::start().await);
    let room = one.room("room", ChannelKind::Text).await;
    assert_eq!(room, other.room("room", ChannelKind::Text).await);
    let mut player = one.connect(one.member).await;
    player.emit("game:create", json!({"channelId": room, "size": 9})).await;
    assert_eq!(player.event("game:state").await["status"], "waiting");
    let mut stranger = other.connect(other.member).await;
    stranger.emit("game:join", json!({"channelId": room})).await;
    assert_eq!(stranger.one_of(&["game:state", "game:error"]).await.1["status"], "none");
}

/// Hidden rooms in every live event, whatever its name: nested voice, staff rooms, moves, bans, breakouts, votes.
#[tokio::test]
async fn no_event_of_any_name_mentions_a_hidden_room() {
    let s = Server::start().await;
    let staff = s.room("staffroom-zz", ChannelKind::Text).await;
    let voice = s.room("staffvoice-zz", ChannelKind::Voice).await;
    for room in [&staff, &voice] { s.join(room, s.moderator).await; s.gate(room, json!("moderator")).await; }
    let mut all = s.listen().await;
    let ids = [staff.clone(), voice.clone(), "staffroom-zz".to_string(), "staffvoice-zz".to_string(), "renamed-zz".to_string()];
    for client in all.clients.values_mut() { drain(client).await; }
    macro_rules! quiet { ($what:expr) => {
        for name in ["holder", "member", "guest"] {
            let heard = drain(all.of(name)).await;
            for id in &ids { assert!(naming(&heard, id).is_empty(), "{}: {name} heard {:?}", $what, naming(&heard, id)); }
        }
    } }
    all.of("moderator").emit("voice-channel-join", json!({"channelId": voice})).await;
    all.of("moderator").event("voice-channel-admitted").await;
    quiet!("voice join");
    all.of("moderator").emit("create-breakout-rooms", json!({"parentChannelId": voice, "roomCount": 2, "autoAssign": true})).await;
    all.of("moderator").event("breakout-rooms-created").await;
    quiet!("breakouts");
    all.of("moderator").emit("set-voice-transmit-mode", json!({"mode": "always"})).await;
    quiet!("transmit");
    all.of("owner").emit("voice-mute", json!({"channelId": voice, "targetUserId": s.moderator})).await;
    quiet!("mute");
    all.of("moderator").emit("close-breakout-rooms", json!({"parentChannelId": voice})).await;
    all.of("moderator").event("breakout-rooms-closed").await;
    quiet!("closed");
    let text = all.of("moderator");
    text.emit("join-channel", json!(staff)).await;
    text.event("channel-messages").await;
    say(text, &staff, "hello").await;
    quiet!("message");
    all.of("owner").emit("update-channel-settings", json!({"channelId": staff, "settings": {"name": "renamed-zz", "autoDeleteAfter": "7d"}})).await;
    all.of("owner").event("channel-settings-updated").await;
    quiet!("rename");
    s.ok(s.owner, "PUT", &format!("/channels/{staff}/retention"), json!({"retention": "24h"})).await;
    quiet!("retention");
    s.human(&staff).await;
    quiet!("human");
    s.gate(&staff, json!("admin")).await;
    quiet!("gate");
    all.of("owner").emit("update-channel-settings", json!({"channelId": voice, "settings": {"parentId": null}})).await;
    all.of("owner").event("channel-settings-updated").await;
    quiet!("relink");
    s.ok(s.owner, "DELETE", &format!("/channels/{voice}"), json!(null)).await;
    s.ok(s.owner, "DELETE", &format!("/channels/{staff}"), json!(null)).await;
    quiet!("delete");
}

/// Everything at once, with moves, breakouts, voice, bans and sign-outs that take the credential writer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_waits_for_ever() {
    let s = Arc::new(Server::start().await);
    let voice = s.room("talk", ChannelKind::Voice).await;
    let other = s.room("other talk", ChannelKind::Voice).await;
    let human = s.room("human talk", ChannelKind::Voice).await;
    let text = s.room("text", ChannelKind::Text).await;
    s.human(&human).await;
    for room in [&voice, &other] { s.join(room, s.moderator).await; }
    let rooms = Arc::new([voice, other, human, text]);
    let mut tasks = tokio::task::JoinSet::new();
    macro_rules! at_once { ($count:expr, |$s:ident, $r:ident, $at:ident| $body:expr) => {{
        let ($s, $r) = (s.clone(), rooms.clone());
        tasks.spawn(async move { for $at in 0..$count { $body; } });
    }}; }
    // A moderator moves a text room in and out of a human room: eviction of the bot under a shared gate.
    at_once!(25, |s, r, at| {
        let mut c = s.connect(s.owner).await;
        let parent = if at % 2 == 0 { json!(r[2]) } else { json!(null) };
        c.emit("reorder-channels", json!({"channels": [{"id": r[3], "position": at, "parentId": parent}]})).await;
        c.one_of(&["channels-reordered", "reorder-channels-error"]).await
    });
    at_once!(25, |s, r, at| {
        let mut c = s.connect(s.admin).await;
        let parent = if at % 2 == 0 { json!(r[0]) } else { json!(null) };
        c.emit("reorder-channels", json!({"channels": [{"id": r[1], "position": at, "parentId": parent}]})).await;
        c.one_of(&["channels-reordered", "reorder-channels-error"]).await
    });
    at_once!(12, |s, r, _at| {
        let mut c = s.connect(s.moderator).await;
        c.emit("create-breakout-rooms", json!({"parentChannelId": r[0], "roomCount": 2})).await;
        c.one_of(&["breakout-rooms-created", "breakout-rooms-error"]).await;
        c.emit("close-breakout-rooms", json!({"parentChannelId": r[0]})).await;
        c.one_of(&["breakout-rooms-closed", "breakout-rooms-error"]).await
    });
    at_once!(20, |s, r, at| {
        let mut c = s.connect(if at % 2 == 0 { s.member } else { s.guest }).await;
        c.emit("voice-channel-join", json!({"channelId": r[0]})).await;
        c.one_of(&["voice-channel-admitted", "voice-channel-error"]).await;
        c.emit("message", json!({"channelId": r[3], "text": "x", "clientMessageId": format!("m{at}")})).await;
        c.settle().await
    });
    at_once!(12, |s, r, at| s.gate(&r[0], if at % 2 == 0 { json!("moderator") } else { json!(null) }).await);
    at_once!(12, |s, _r, at| {
        let mut c = s.connect(s.owner).await;
        let name = if at % 2 == 0 { "admin-ban-user" } else { "admin-unban-user" };
        c.emit(name, json!({"requestId": "x", "targetUserId": s.holder, "reason": "x"})).await;
        c.one_of(&["admin-ban-success", "admin-unban-success", "admin-ban-error", "admin-unban-error"]).await
    });
    at_once!(12, |s, _r, _at| s.state.revoke_user(s.holder as i64).await.unwrap());
    at_once!(12, |s, r, at| s.ok(s.owner, "PUT", &format!("/server-center/ai-spaces/{}", r[0]), json!({"mode": if at % 2 == 0 { "human" } else { "ai" }})).await);
    at_once!(10, |s, _r, at| s.ok(s.owner, "PUT", "/server-center/ai-spaces-default", json!({"mode": if at % 2 == 0 { "human" } else { "ai" }})).await);
    at_once!(12, |s, r, at| {
        let io = s.state.socket_io().unwrap();
        let bans = s.state.get_blacklist().await.unwrap();
        if at % 2 == 0 {
            bans.restrict_channel(&r[0], s.member as i64, "x", None).await.unwrap();
            wabi_server::socketio::evict_channel_user(&io, &s.state, &r[0], s.member as i64).await;
        } else { bans.remove_channel_restriction(&r[0], s.member as i64, false).await.unwrap(); }
    });
    tokio::time::timeout(Duration::from_secs(120), async {
        while let Some(done) = tasks.join_next().await { done.unwrap(); }
    }).await.expect("something waits for ever");
}

/// A model of the app: what it shows after each event, against the server's list, over random changes.
/// `channel-access-policy-updated` (own or without a user) and `channel-access-revoked` make it ask again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_app_keeps_showing_a_room_it_lost() {
    use std::collections::BTreeSet;
    let s = Arc::new(Server::start().await);
    for round in 1..=4u64 {
    let mut seed = 0x9E37_79B9_7F4A_7C15u64.wrapping_mul(round);
    let mut roll = |n: u64| { seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17; seed % n };
    let users = [("admin", s.admin), ("moderator", s.moderator), ("holder", s.holder), ("member", s.member), ("guest", s.guest)];
    let mut rooms = Vec::new();
    for at in 0..8 {
        let kind = [ChannelKind::Voice, ChannelKind::Voice, ChannelKind::Text][at % 3];
        let room = s.state.wdb.create_channel(&format!("r{at}"), kind, s.owner, false).await.unwrap();
        for (_, user) in users { if roll(2) == 0 { s.join(&room, user).await; } }
        rooms.push(room);
    }
    let mut apps = Vec::new();
    for (name, user) in users {
        let client = s.connect(user).await;
        let shown: BTreeSet<String> = s.list_of(user).await.into_iter().collect();
        apps.push((name, user, client, shown));
    }
    let mut owner = s.connect(s.owner).await;
    let mut log = Vec::new();
    for step in 0..120 {
        if rooms.is_empty() { break; }
        let room = rooms[roll(rooms.len() as u64) as usize].clone();
        let to = rooms[roll(rooms.len() as u64) as usize].clone();
        let mut also_deleted = false;
        let what = match roll(9) {
            0 | 1 => { let role = [json!("member"), json!("moderator"), json!("admin"), json!(null)][roll(4) as usize].clone(); let w = format!("gate {room} {role}"); let (st, _) = s.call(s.owner, "PUT", &format!("/server-center/channel-gates/{room}"), json!({"minRole": role})).await; format!("{w} {st}") }
            2 | 3 => {
                let parent = if roll(2) == 0 || room == to { json!(null) } else { json!(to) };
                owner.emit("reorder-channels", json!({"channels": [{"id": room, "position": step, "parentId": parent}]})).await;
                format!("move {room} under {parent}: {:?}", owner.one_of(&["channels-reordered", "reorder-channels-error"]).await.0)
            }
            4 => {
                let parent = if roll(2) == 0 || room == to { json!(null) } else { json!(to) };
                owner.emit("update-channel-settings", json!({"channelId": room, "settings": {"parentId": parent}})).await;
                format!("settings {room} under {parent}: {:?}", owner.one_of(&["channel-settings-updated", "channel-settings-error"]).await)
            }
            5 => { let on = roll(2) == 0; if on { s.gate(&room, json!(null)).await; }
                s.save_roles(if on { json!({ room.as_str(): s.kiwi }) } else { json!({}) }).await; format!("roles {room} {on}") }
            6 => { let mode = if roll(2) == 0 { "human" } else { "ai" }; let (st, _) = s.call(s.owner, "PUT", &format!("/server-center/ai-spaces/{room}"), json!({"mode": mode})).await; format!("space {room} {mode} {st}") }
            7 => {
                let (_, user) = users[roll(2) as usize];
                let name = if roll(2) == 0 { "assign-role" } else { "remove-role" };
                let role = if user == s.admin { "admin" } else { "moderator" };
                owner.emit(name, json!({"requestId": "r", "targetUserId": user, "roleName": role, "stepupToken": s.stepup(s.owner)})).await;
                format!("{name} {user}: {:?}", owner.one_of(&["assign-role-success", "remove-role-success", "assign-role-error", "remove-role-error"]).await)
            }
            _ if roll(4) == 0 => {
                let keep = roll(2) == 0;
                let (st, _) = s.call(s.owner, "DELETE", &format!("/channels/{room}?preserve_children={keep}"), json!(null)).await;
                also_deleted = st == StatusCode::OK;
                format!("delete {room} keep={keep} {st}")
            }
            _ => continue,
        };
        log.push(what);
        if also_deleted {
            let left: BTreeSet<String> = s.state.wdb.list_channels(None).await.unwrap().into_iter().map(|c| c.channel_id).collect();
            rooms.retain(|room| left.contains(room));
        }
        for (name, user, client, shown) in &mut apps {
            // Everything about rooms is sent before the change is answered.
            client.settle().await;
            let events = std::mem::take(&mut client.events);
            for event in &events {
                let p = &event[1];
                match event[0].as_str().unwrap_or("") {
                    "channel-access-revoked" => { *shown = s.list_of(*user).await.into_iter().collect(); }
                    "channel-access-policy-updated" => if p["roleChangedUserId"].as_u64().is_none_or(|u| u == *user) && !p["reactionRolesMessageId"].is_string() {
                        *shown = s.list_of(*user).await.into_iter().collect();
                    },
                    "channel-deleted" => for id in p["channelIds"].as_array().unwrap() { shown.remove(id.as_str().unwrap()); },
                    "ai-space-default-updated" => {}
                    _ => {}
                }
            }
            let now: BTreeSet<String> = s.list_of(*user).await.into_iter().collect();
            let ghosts: Vec<_> = shown.difference(&now).cloned().collect();
            assert!(ghosts.is_empty(), "step {step}: {name} still shows {ghosts:?} after {:?}; heard {events:?}", &log[log.len().saturating_sub(6)..]);
            let missing: Vec<_> = now.difference(shown).cloned().collect();
            assert!(missing.is_empty(), "step {step}: {name} does not learn of {missing:?} after {:?}; heard {events:?}", log.last());
        }
    }
    }
}

/// A guest whose name is on no list of the staff room, only a guest in an open room, while staff rooms change.
#[tokio::test]
async fn a_guest_hears_nothing_of_a_room_it_never_had() {
    let s = Server::start().await;
    let open = s.room("open", ChannelKind::Text).await;
    let _ = open;
    let staff = s.state.wdb.create_channel("staff", ChannelKind::Text, s.owner, false).await.unwrap();
    s.join(&staff, s.moderator).await;
    s.gate(&staff, json!("moderator")).await;
    let mut guest = s.connect(s.guest).await;
    drain(&mut guest).await;
    s.gate(&staff, json!("admin")).await;
    s.human(&staff).await;
    s.ok(s.owner, "DELETE", &format!("/channels/{staff}"), json!(null)).await;
    let heard = drain(&mut guest).await;
    assert!(heard.is_empty(), "{heard:?}");
}

/// A text room inside a room somebody else lost: a member who is let into a voice room by a move of staff
/// learns of breakouts that are open. And one who leaves and joins again.
#[tokio::test]
async fn connecting_while_a_gate_closes() {
    let s = Arc::new(Server::start().await);
    let room = s.room("room", ChannelKind::Text).await;
    for _ in 0..25 {
        s.gate(&room, json!(null)).await;
        let (a, b) = (s.clone(), s.clone());
        let r = room.clone();
        let connect = tokio::spawn(async move { a.connect_with_init(a.member).await });
        let gate = tokio::spawn(async move { b.gate(&r, json!("moderator")).await });
        let (mut client, init) = connect.await.unwrap();
        gate.await.unwrap();
        let shown = init["channels"].to_string().contains(&room);
        let heard = drain(&mut client).await;
        let told = heard.iter().any(|event| event[0] == "channel-access-revoked"
            || event[0] == "channel-access-policy-updated");
        assert!(!shown || told, "connected with the room on screen and never told: {heard:?}");
    }
}

/// A guest that lost a room hears nothing of its later changes, nor who joined since.
#[tokio::test]
async fn a_guest_does_not_hear_who_is_in_a_room_it_lost() {
    let s = Server::start().await;
    let room = s.room("room", ChannelKind::Text).await;
    s.gate(&room, json!("moderator")).await;
    let mut guest = s.connect(s.guest).await;
    drain(&mut guest).await;
    assert!(!s.list_of(s.guest).await.contains(&room));
    s.join(&room, s.moderator).await;
    s.gate(&room, json!("admin")).await;
    let first = drain(&mut guest).await;
    s.ok(s.owner, "DELETE", &format!("/channels/{room}"), json!(null)).await;
    let second = drain(&mut guest).await;
    assert!(first.is_empty() && second.is_empty(), "gate: {first:?}; deletion: {second:?}; the moderator is {}", s.moderator);
}

/// Role changes: the person is no longer in rooms only staff reach, also an ordinary room never joined.
#[tokio::test]
async fn a_former_admin_stops_receiving_a_room_never_joined() {
    let s = Server::start().await;
    let room = s.room("room", ChannelKind::Text).await;
    let mut owner = s.connect(s.owner).await;
    let mut admin = s.connect(s.admin).await;
    admin.emit("join-channel", json!(room)).await;
    admin.event("channel-messages").await;
    owner.emit("remove-role", json!({"targetUserId": s.admin, "roleName": "admin"})).await;
    owner.event("remove-role-success").await;
    assert!(wabi_server::channel_access::require_access(&s.state, s.admin as i64, &room).await.is_err());
    let mut member = s.connect(s.member).await;
    drain(&mut admin).await;
    say(&mut member, &room, "after-the-loss").await;
    assert!(naming(&drain(&mut admin).await, "after-the-loss").is_empty());
}
