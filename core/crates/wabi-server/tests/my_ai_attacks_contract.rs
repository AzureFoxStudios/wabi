//! Attacks of an independent review on the page "My AI" and the wake rules. A test that fails
//! proves a defect; one that passes shows that a defence holds.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use std::{collections::BTreeSet, time::Duration};

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabi_server::{
    ai_spaces::{self, SpaceMode},
    member_ai_wake::{NOT_THE_OWNERS, NOT_THEIR_PAID_BOT},
};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const SETTING: &str = "/admin/policies/bot_wake";

async fn rooms(w: &World, who: &str, bot: u64) -> (u16, Value) {
    w.call(Method::GET, &format!("/bot/member-ai/rooms?botUserId={bot}"), who, Value::Null).await
}

fn row<'a>(answer: &'a Value, id: &str) -> Option<&'a Value> {
    answer["rooms"].as_array().unwrap().iter().find(|room| room["channelId"] == id)
}

async fn place(w: &World, who: u64, bot: &Bot, room: &str, allow: bool) -> (u16, Value) {
    post(w, &w.person(who), "/bot/member-ai/channel-access", None, json!({"botUserId": bot.id, "channelId": room, "allow": allow})).await
}

async fn save(w: &World, body: Value) -> u16 {
    w.call(Method::POST, SETTING, &w.person(w.owner), body).await.0
}

async fn policy(w: &World) -> (bool, bool) {
    let talk = w.state.ai_talk_policy().await;
    (talk.on, talk.members_call_owners)
}

async fn space(w: &World, room: &str, mode: SpaceMode) {
    ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(room, &[], Some(mode), w.owner as i64, 1)).unwrap();
}

/// What may-answer says, which must be what the real post gets.
async fn answers_to(w: &World, room: &str, message: &str, bot: &Bot) -> Result<String, String> {
    let (_, asked) = w.call(Method::GET, &format!("/bot/may-answer?channelId={room}&replyTo={message}"), &bot.key, Value::Null).await;
    let (status, sent) = w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": "Hello.", "replyTo": message})).await;
    assert_eq!(asked["allowed"], json!(status == 200), "{asked} / {sent}");
    if status == 200 {
        return Ok(sent["messageId"].as_str().unwrap().to_owned());
    }
    assert_eq!(asked["reason"], sent["error"]);
    Err(sent["error"].as_str().unwrap().to_owned())
}

// ------------------------------------------------------------------ the owner's two switches

/// The second switch reads as off while the first is damaged. The owner, who sees "off", repairs
/// the first one alone; nobody has switched the second on.
#[tokio::test]
async fn repairing_the_first_switch_does_not_turn_the_second_on() {
    for damaged in [r#"{"memberAisWakeOwnerBots": true}"#, r#"{"ownerBotsWakeEachOther": "yes", "memberAisWakeOwnerBots": true}"#] {
        let w = world().await;
        std::fs::write(w.file("admin_policies.json"), format!(r#"{{"bot_wake": {damaged}}}"#)).unwrap();
        let w = w.restart().await;
        assert_eq!(policy(&w).await, (false, false), "damaged is off: {damaged}");
        assert_eq!(save(&w, json!({"ownerBotsWakeEachOther": true})).await, 200);
        assert_eq!(policy(&w).await, (true, false), "only the first was switched on: {damaged}");
    }
}

/// A damaged second switch is off by itself; a damaged first one takes both along (the test above).
#[tokio::test]
async fn a_damaged_second_switch_is_off_and_leaves_the_first() {
    let w = world().await;
    std::fs::write(w.file("admin_policies.json"), r#"{"bot_wake": {"ownerBotsWakeEachOther": true, "memberAisWakeOwnerBots": "yes"}}"#).unwrap();
    assert_eq!(policy(&w).await, (true, false));
}

#[tokio::test]
async fn saves_at_the_same_moment_do_not_undo_each_other() {
    let w = world().await;
    for round in 0..20 {
        let on = round % 2 == 0;
        let (one, two) = tokio::join!(save(&w, json!({"ownerBotsWakeEachOther": on})), save(&w, json!({"memberAisWakeOwnerBots": on})));
        assert_eq!((one, two), (200, 200));
        assert_eq!(policy(&w).await, (on, on), "{round}");
    }
}

#[tokio::test]
async fn whatever_is_damaged_the_owner_gets_out_and_nothing_goes_on() {
    for saved in ["null", "[]", "1", r#""on""#, "{}", r#"{"ownerBotsWakeEachOther": null, "memberAisWakeOwnerBots": null}"#] {
        let w = world().await;
        std::fs::write(w.file("admin_policies.json"), format!(r#"{{"bot_wake": {saved}}}"#)).unwrap();
        let w = w.restart().await;
        assert_eq!(policy(&w).await, (false, false), "{saved}");
        assert_eq!(w.call(Method::GET, SETTING, &w.person(w.owner), Value::Null).await.0, 200, "{saved}");
        assert_eq!(save(&w, json!({"memberAisWakeOwnerBots": false})).await, 200, "{saved}");
        assert_eq!(policy(&w).await, (false, false), "{saved}");
        assert_eq!(save(&w, json!({"ownerBotsWakeEachOther": true, "memberAisWakeOwnerBots": true})).await, 200, "{saved}");
        assert_eq!(policy(&w).await, (true, true), "{saved}");
    }
}

// ------------------------------------------------------------------ the list of rooms

/// An AI that the owner put into the Welcome room works there. Its keeper's page must say so and
/// let them take it out, as every other room it is in.
#[tokio::test]
async fn every_room_the_ai_works_in_is_on_the_page() {
    let w = world().await;
    let welcome = w.room("Welcome", ChannelKind::Reception, &[w.owner, w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    assert_eq!(grant(&w, &hers, &welcome).await.0, 200);
    assert_eq!(reads(&w, &hers.key, &welcome).await, 200, "it reads there");
    let answer = rooms(&w, &w.person(w.hana), hers.id).await.1;
    assert_eq!(row(&answer, &welcome).map(|room| room["here"].clone()), Some(json!(true)), "{answer}");
}

/// "It asks the function that letting it in asks, so the two cannot differ": a room the page does not
/// list is one the route refuses.
#[tokio::test]
async fn no_room_can_be_entered_that_the_page_does_not_offer() {
    let w = world().await;
    let welcome = w.room("Welcome", ChannelKind::Reception, &[w.hana]).await;
    let folder = w.room("Folder", ChannelKind::Category, &[w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let answer = rooms(&w, &w.person(w.hana), hers.id).await.1;
    let mut entered = Vec::new();
    for (name, room) in [("welcome", &welcome), ("folder", &folder)] {
        if row(&answer, room).is_none() && place(&w, w.hana, &hers, room, true).await.0 == 200 {
            entered.push(name);
        }
    }
    assert!(entered.is_empty(), "let in although not offered: {entered:?}");
}

/// Every keeper and every kind of room: nothing is named that is not in the keeper's own room list,
/// and "no reason" is exactly what the route lets in. Breakouts, gates, bans, a mute and staff.
#[tokio::test]
async fn the_page_names_no_room_beyond_the_keepers_list_and_never_differs_from_the_route() {
    let w = world().await;
    let all = [w.owner, w.admin, w.moderator, w.hana, w.milo];
    let mut made: Vec<String> = Vec::new();
    for kind in [ChannelKind::Text, ChannelKind::Voice, ChannelKind::Announcement, ChannelKind::Whiteboard, ChannelKind::Wiki, ChannelKind::Forum, ChannelKind::Incident, ChannelKind::Gallery, ChannelKind::Lore, ChannelKind::Planning] {
        made.push(w.room(&format!("all {kind:?}"), kind, &all).await);
        made.push(w.room(&format!("milo {kind:?}"), kind, &[w.milo]).await);
    }
    // Breakouts: under an open voice room, under one that nobody but Milo is in, under a gated one, and a loop.
    let mut child = async |name: &str, parent: &str| {
        let id = w.room(name, ChannelKind::Voice, &all).await;
        w.state.wdb.update_channel(&id, &json!({"parent_id": parent}), w.owner).await.unwrap();
        made.push(id.clone());
        id
    };
    let lobby = w.room("lobby", ChannelKind::Voice, &all).await;
    let his = w.room("his lobby", ChannelKind::Voice, &[w.milo]).await;
    let staff = w.room("staff lobby", ChannelKind::Voice, &all).await;
    let open_breakout = child("breakout open", &lobby).await;
    child("breakout his", &his).await;
    child("breakout staff", &staff).await;
    child("breakout deep", &open_breakout).await;
    let gated = w.room("gated", ChannelKind::Text, &all).await;
    for room in [&staff, &gated] {
        assert_eq!(w.call(Method::PUT, &format!("/server-center/channel-gates/{room}"), &w.person(w.owner), json!({"minRole": "moderator"})).await.0, 200);
    }
    let human = w.room("human", ChannelKind::Text, &all).await;
    space(&w, &human, SpaceMode::Human).await;
    let banned = w.room("hana banned", ChannelKind::Text, &all).await;
    w.state.get_blacklist().await.unwrap().restrict_channel(&banned, w.hana as i64, "test", None).await.unwrap();
    w.state.wdb.create_group("group-x", "Hana's group", w.hana, &[w.hana, w.milo]).await.unwrap();

    for (keeper, name) in [(w.owner, "ai_o"), (w.admin, "ai_a"), (w.moderator, "ai_m"), (w.hana, "ai_h"), (w.milo, "ai_l")] {
        let bot = ai_of(&w, keeper, name, &[]).await;
        let who = w.person(keeper);
        let list: BTreeSet<String> = w.call(Method::GET, "/channels", &who, Value::Null).await.1["channels"].as_array().unwrap().iter().map(|room| room["id"].as_str().unwrap().to_owned()).collect();
        let (status, answer) = rooms(&w, &who, bot.id).await;
        assert_eq!(status, 200, "{answer}");
        assert!(!answer.to_string().contains("group"), "{answer}");
        for room in answer["rooms"].as_array().unwrap() {
            let id = room["channelId"].as_str().unwrap();
            assert!(list.contains(id), "{name} is told of {room}");
            assert_eq!(room.as_object().unwrap().len(), 5, "nothing else is said: {room}");
        }
        if keeper == w.hana {
            for hidden in [&banned, &gated, &staff] {
                assert!(row(&answer, hidden).is_none(), "{answer}");
            }
            assert!(!answer.to_string().contains("breakout his") && !answer.to_string().contains("breakout staff"), "{answer}");
        }
        // One at a time and out again: a breakout asks whether the AI is in the room around it.
        for room in answer["rooms"].as_array().unwrap() {
            let id = room["channelId"].as_str().unwrap();
            let (status, why) = place(&w, keeper, &bot, id, true).await;
            assert_eq!(status == 200, room["why"].is_null(), "{name} {room}: {status} {why}");
            if status == 200 {
                assert_eq!(place(&w, keeper, &bot, id, false).await.0, 200);
            }
        }
    }
}

#[tokio::test]
async fn a_keeper_who_was_stopped_and_everybody_else_learns_nothing() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    let old = w.person(w.hana);
    let guest = w.guest("Guest_x", &w.project).await;
    let absent = rooms(&w, &w.person(w.milo), 999_999).await;
    for who in [w.milo, w.moderator, w.admin, w.owner] {
        assert_eq!(rooms(&w, &w.person(who), hers.id).await, absent, "one answer for every AI that is not theirs");
    }
    for who in [w.as_guest(guest), w.person(guest), hers.key.clone()] {
        let (status, answer) = rooms(&w, &who, hers.id).await;
        assert!(status == 403 && answer["rooms"].is_null(), "{status} {answer}");
    }
    for path in ["rooms?botUserId=-1", "rooms?botUserId=x", "rooms"] {
        assert!(w.call(Method::GET, &format!("/bot/member-ai/{path}"), &old, Value::Null).await.0 >= 400);
    }
    ban(&w, w.hana).await;
    for path in [format!("rooms?botUserId={}", hers.id), "mine".into(), format!("audit?botUserId={}", hers.id)] {
        let (status, answer) = w.call(Method::GET, &format!("/bot/member-ai/{path}"), &old, Value::Null).await;
        assert!([401, 403].contains(&status), "{path}: {status} {answer}");
    }
    unban(&w, w.hana).await;
    assert_eq!(rooms(&w, &old, hers.id).await.0, 200);
    w.state.wdb.delete_user(w.hana).await.unwrap();
    assert!([401, 403].contains(&rooms(&w, &old, hers.id).await.0));
}

/// The refusals of letting an AI in, in the order and with the codes they had before the check was split.
#[tokio::test]
async fn the_refusals_of_letting_in_are_those_of_before() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let als = ai_of(&w, w.admin, "finch", &[]).await;
    let room = chat_room(&w, "Chat", &[w.hana, w.admin]).await;
    let away = chat_room(&w, "Away", &[w.milo]).await;
    space(&w, &away, SpaceMode::Human).await;
    let says = async |who: u64, bot: &Bot, room: &str, status: u16, words: &str| {
        let (got, why) = place(&w, who, bot, room, true).await;
        assert!(got == status && why.to_string().contains(words), "{room}: {got} {why}, not {status} {words}");
    };
    says(w.hana, &hers, "ch_nothing", 404, "Channel not found").await;
    says(w.hana, &hers, &format!("dm-user-{}-user-{}", w.hana, w.milo), 400, "from the chat itself").await;
    says(w.hana, &hers, "group-nothing", 400, "from the chat itself").await;
    says(w.hana, &hers, &away, 403, "Channel access denied").await;
    says(w.admin, &als, &away, 403, "Join this room").await;
    // A mute and a timeout keep their own code, so that the app can say until when.
    w.state.wdb.mute_user(&room, w.owner, w.hana, i64::MAX).await.unwrap();
    says(w.hana, &hers, &room, 403, "\"muted\"").await;
    let until = chrono::Utc::now().timestamp() as u64 + 600;
    w.state.get_blacklist().await.unwrap().restrict_channel(&w.project, w.admin as i64, "test", Some(until)).await.unwrap();
    says(w.admin, &als, &room, 403, "\"timed_out\"").await;
    says(w.admin, &als, &away, 403, "\"timed_out\"").await;
    // The owner's switch comes before everything, also before "no such room".
    assert_eq!(w.call(Method::POST, "/admin/policies/member_ai_placement", &w.person(w.owner), json!({"membersMayPlace": false})).await.0, 200);
    for id in ["ch_nothing", "group-nothing", &room] {
        says(w.hana, &hers, id, 403, "turned off").await;
    }
    assert_eq!(retire(&w, w.owner, &hers).await.0, 200);
    says(w.hana, &hers, &room, 409, "retired").await;
}

// ------------------------------------------------------------------ who may call which AI

/// Every target and every caller, with both switches, and with and without the permission to post
/// without a call, against the rules as the documents write them.
#[tokio::test]
async fn every_caller_and_every_ai_in_every_setting() {
    let w = world().await;
    let guest_name = "Guest_x";
    let wide = json!({"chainDepth": 100, "floorPosts": 100, "roomPostsPerMinute": 600, "serverPostsPerMinute": 600});
    assert_eq!(w.call(Method::POST, "/admin/policies/ai_conversation_limits", &w.person(w.owner), wide).await.0, 200);
    let room = chat_room(&w, "Talk", &[w.owner, w.hana, w.milo]).await;
    space(&w, &room, SpaceMode::Ai).await;
    let guest = w.guest(guest_name, &room).await;
    let gone = w.state.wdb.create_user("gone", None, "x").await.unwrap();
    w.join(&room, gone).await;
    // name, whose: None the server's, Some(member) paid for or kept by them; kept?
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let hers_too = ai_of(&w, w.hana, "finch", &[&room]).await;
    let his = ai_of(&w, w.milo, "wren", &[&room]).await;
    let plain = w.bot("helper", &[&room]).await;
    let plain_too = w.bot("second", &[&room]).await;
    let paid = w.bot("paid", &[&room]).await;
    let paid_too = w.bot("alsopaid", &[&room]).await;
    let paid_his = w.bot("paidhis", &[&room]).await;
    for (bot, member) in [(&paid, w.hana), (&paid_too, w.hana), (&paid_his, w.milo)] {
        assert_eq!(w.mark(bot, Some(member)).await.0, 200);
    }
    let ais: Vec<(&Bot, &str, Option<u64>, bool)> = vec![
        (&hers, "robin", Some(w.hana), true), (&hers_too, "finch", Some(w.hana), true), (&his, "wren", Some(w.milo), true),
        (&plain, "helper", None, false), (&plain_too, "second", None, false),
        (&paid, "paid", Some(w.hana), false), (&paid_too, "alsopaid", Some(w.hana), false), (&paid_his, "paidhis", Some(w.milo), false),
    ];
    let mut wrong = Vec::new();
    for unprompted in [false, true] {
        if unprompted {
            for (bot, ..) in &ais {
                let open = json!({"botUserId": bot.id, "channelId": room, "allow": true});
                assert_eq!(w.call(Method::POST, "/bot/unprompted", &w.person(w.owner), open).await.0, 200);
            }
        }
        for members_call in [false, true] {
            assert_eq!(save(&w, json!({"memberAisWakeOwnerBots": members_call})).await, 200);
            for (bot, name, whose, kept) in &ais {
                for person in [w.owner, w.hana, w.milo, guest] {
                    let message = w.state.wdb.send_message(&room, person, &format!("@{name} hello"), false, &[]).await.unwrap();
                    let right = match (whose, kept) {
                        (Some(member), _) => *member == person,
                        // With the exception the owner's bot may answer anybody, as before.
                        (None, _) => person != guest || unprompted,
                    };
                    if answers_to(&w, &room, &message, bot).await.is_ok() != right {
                        wrong.push(format!("person {person} -> {name}, unprompted {unprompted}: not {right}"));
                    }
                }
                for (from, from_name, from_whose, from_kept) in &ais {
                    if from.id == bot.id {
                        continue;
                    }
                    let start = w.state.wdb.send_message(&room, from_whose.unwrap_or(w.owner), &format!("@{from_name} ask"), false, &[]).await.unwrap();
                    let (status, sent) = w.call(Method::POST, "/bot/send-message", &from.key, json!({"channel_id": room, "content": format!("@{name} hello"), "replyTo": start})).await;
                    assert_eq!(status, 200, "{from_name}: {sent}");
                    let right = match (whose, kept) {
                        // At first only the same keeper's own AIs; a bot marked for them is not one.
                        (Some(member), true) => *from_kept && *from_whose == Some(*member),
                        (Some(member), false) => *from_whose == Some(*member),
                        (None, _) => !from_kept || members_call,
                    };
                    let got = answers_to(&w, &room, sent["messageId"].as_str().unwrap(), bot).await;
                    if got.is_ok() != right {
                        wrong.push(format!("{from_name} -> {name}, unprompted {unprompted}, members {members_call}: {got:?}, not {right}"));
                    }
                }
            }
        }
    }
    // An account that is gone calls nobody's paid AI, whatever is allowed.
    for (bot, name, whose, _) in &ais {
        let message = w.state.wdb.send_message(&room, gone, &format!("@{name} hello"), false, &[]).await.unwrap();
        if name == &"robin" {
            w.state.wdb.delete_user(gone).await.unwrap();
        }
        if whose.is_some() && answers_to(&w, &room, &message, bot).await.is_ok() {
            wrong.push(format!("deleted account -> {name}"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// The reason an AI gets, and its owner reads in the log, is the true one: the owner did switch it on.
#[tokio::test]
async fn the_refusal_does_not_blame_a_switch_that_is_on() {
    let w = world().await;
    let room = chat_room(&w, "Not marked", &[w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let plain = w.bot("helper", &[&room]).await;
    assert_eq!(save(&w, json!({"memberAisWakeOwnerBots": true})).await, 200);
    let open = json!({"botUserId": plain.id, "channelId": room, "allow": true});
    assert_eq!(w.call(Method::POST, "/bot/unprompted", &w.person(w.owner), open).await.0, 200);
    let message = w.state.wdb.send_message(&room, hers.id, "@helper hello", false, &[]).await.unwrap();
    let why = answers_to(&w, &room, &message, &plain).await.expect_err("not a marked room");
    assert_ne!(why, NOT_THE_OWNERS, "the switch is on; the room is what is missing");
}

/// Files that are gone or damaged, one at a time, across a restart.
#[tokio::test]
async fn missing_and_damaged_files_open_no_paid_ai() {
    let w = world().await;
    let room = chat_room(&w, "Talk", &[w.owner, w.hana, w.milo]).await;
    let paid = w.bot("paid", &[&room]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    assert_eq!(w.mark(&paid, Some(w.hana)).await.0, 200);
    let calls = async |w: &World, who: u64, bot: &Bot, name: &str| {
        let message = w.state.wdb.send_message(&room, who, &format!("@{name} hello"), false, &[]).await.unwrap();
        w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": "Hello.", "replyTo": message})).await.0
    };
    // Damaged while it runs: what was known holds.
    std::fs::write(w.file("bot_ai_sponsors.json"), "{").unwrap();
    assert_eq!((calls(&w, w.hana, &paid, "paid").await, calls(&w, w.milo, &paid, "paid").await), (200, 403));
    let sponsors = json!({"bots": {paid.id.to_string(): {"sponsorUserId": w.hana, "sharedProjects": {}, "changedBy": w.owner, "changedAt": 1}}}).to_string();
    std::fs::write(w.file("bot_ai_sponsors.json"), &sponsors).unwrap();
    let requests = std::fs::read(w.file(FILE)).unwrap();
    std::fs::write(w.file(FILE), "{").unwrap();
    let w = w.restart().await;
    for (who, bot, name) in [(w.hana, &paid, "paid"), (w.milo, &paid, "paid"), (w.hana, &hers, "robin"), (w.milo, &hers, "robin")] {
        assert_ne!(calls(&w, who, bot, name).await, 200, "{name} {who}: nobody knows whose AI it is");
    }
    assert_eq!(rooms(&w, &w.person(w.hana), hers.id).await.0, 503);
    std::fs::write(w.file(FILE), requests).unwrap();
    std::fs::write(w.file("admin_policies.json"), "{").unwrap();
    let w = w.restart().await;
    assert_ne!(calls(&w, w.milo, &paid, "paid").await, 200);
    assert_ne!(calls(&w, w.milo, &hers, "robin").await, 200);
}

/// A mark is about chat in groups too: whoever brought the bot in.
#[tokio::test]
async fn a_marked_bot_in_a_group_answers_only_its_member() {
    let w = world().await;
    let paid = w.bot("paid", &[]).await;
    w.state.wdb.create_group("group-x", "Us", w.milo, &[w.milo, w.hana, paid.id]).await.unwrap();
    assert_eq!(w.mark(&paid, Some(w.hana)).await.0, 200);
    let ask = async |who: u64| {
        let message = w.state.wdb.send_message("group-x", who, "@paid hello", false, &[]).await.unwrap();
        w.call(Method::POST, "/bot/send-message", &paid.key, json!({"channel_id": "group-x", "content": "Hello.", "replyTo": message})).await
    };
    let (status, why) = ask(w.milo).await;
    assert_eq!((status, &why["error"]), (403, &json!(NOT_THEIR_PAID_BOT)));
    let (status, why) = ask(w.hana).await;
    assert!(status == 200 || why["error"] != NOT_THEIR_PAID_BOT, "{status} {why}");
}

// ------------------------------------------------------------------ a pause, the log, locks

#[tokio::test]
async fn the_member_cannot_lift_what_the_owner_stopped() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    assert_eq!(pause(&w, w.owner, &hers, true).await.0, 200);
    assert_eq!(pause(&w, w.hana, &hers, true).await.0, 200);
    assert_eq!(pause(&w, w.hana, &hers, false).await.0, 200, "her own pause");
    let mine = w.call(Method::GET, "/bot/member-ai/mine", &w.person(w.hana), Value::Null).await.1;
    assert_eq!((&mine["requests"][0]["pausedByOwner"], &mine["requests"][0]["pausedByKeeper"]), (&json!(true), &json!(false)));
    assert_ne!(answers(&w, &hers, "robin", w.hana, &room).await.0, 200);
    // Nor by who may call it, or by another room.
    open_to_people(&w, w.hana, &hers).await;
    place(&w, w.hana, &hers, &w.project, true).await;
    assert_ne!(answers(&w, &hers, "robin", w.hana, &w.project).await.0, 200);
    assert_ne!(reads(&w, &hers.key, &room).await, 200);
}

/// Who changed the switches last is found behind many lines, and the limit still limits.
#[tokio::test]
async fn the_log_says_who_closed_it_and_keeps_its_limit() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let closed = json!({"botUserId": hers.id, "myOtherAis": false, "people": false, "otherMembersAis": false});
    assert_eq!(post(&w, &w.person(w.owner), "/bot/member-ai/wake", None, closed).await.0, 200);
    for _ in 0..30 {
        place(&w, w.hana, &hers, &w.project, true).await;
        place(&w, w.hana, &hers, &w.project, false).await;
    }
    for (limit, lines) in [("0", 1), ("1", 1), ("7", 7), ("100000", 62)] {
        let answer = w.call(Method::GET, &format!("/bot/member-ai/audit?botUserId={}&limit={limit}", hers.id), &w.person(w.hana), Value::Null).await.1;
        assert_eq!(answer["wakeSetByOwner"], true, "{limit}");
        let got = answer["entries"].as_array().unwrap().len();
        assert!(got == lines || limit == "100000" && got >= 60, "{limit}: {got}");
    }
}

/// Reading the page while keys turn, people sign out, rooms and switches change: nothing hangs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_waits_for_ever() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    let paid = w.bot("paid", &[&w.project]).await;
    assert_eq!(w.mark(&paid, Some(w.hana)).await.0, 200);
    let message = w.state.wdb.send_message(&w.project, w.hana, "@paid hello", false, &[]).await.unwrap();
    let hana = w.person(w.hana);
    let turns = 0..40;
    let read = async { for _ in turns.clone() { assert_eq!(rooms(&w, &hana, hers.id).await.0, 200); } };
    let mine = async { for _ in turns.clone() { assert_eq!(w.call(Method::GET, "/bot/member-ai/mine", &hana, Value::Null).await.0, 200); } };
    let turn = async { for _ in turns.clone() { w.state.bot_registry.rotate(hers.id).await.unwrap(); } };
    let revoke = async { for n in turns.clone() { w.state.revocations.write().await; let _ = w.call(Method::POST, "/auth/logout", &w.person(w.milo), json!({"n": n})).await; } };
    let change = async { for n in turns.clone() { save(&w, json!({"memberAisWakeOwnerBots": n % 2 == 0})).await; } };
    let put = async { for n in turns.clone() { place(&w, w.hana, &hers, &w.other, n % 2 == 0).await; } };
    let post = async { for _ in turns.clone() { answers_or_not(&w, &paid, &message).await; } };
    tokio::time::timeout(Duration::from_secs(90), async { tokio::join!(read, mine, turn, revoke, change, put, post) }).await.expect("a lock is held for ever");
}

async fn answers_or_not(w: &World, bot: &Bot, message: &str) {
    w.call(Method::GET, &format!("/bot/may-answer?channelId={}&replyTo={message}", w.project), &bot.key, Value::Null).await;
}
