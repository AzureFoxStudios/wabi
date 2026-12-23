//! A keeper chooses the rooms of their AI, as far as the owner lets members do that.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const SETTING: &str = "/admin/policies/member_ai_placement";

async fn place(w: &World, who: &str, bot: &Bot, room: &str, allow: bool) -> (u16, Value) {
    post(w, who, "/bot/member-ai/channel-access", None, json!({"botUserId": bot.id, "channelId": room, "allow": allow})).await
}

async fn inside(w: &World, bot: &Bot, room: &str) -> bool {
    wabi_server::channel_access::is_member(&w.state, bot.id as i64, room).await.unwrap()
}

async fn save(w: &World, who: u64, body: Value) -> u16 {
    w.call(Method::POST, SETTING, &w.person(who), body).await.0
}

#[tokio::test]
async fn placement_setting() {
    let w = world().await;
    assert!(w.state.member_ai_placement_allowed().await);
    let (status, shown) = w.call(Method::GET, SETTING, &w.person(w.owner), Value::Null).await;
    assert!(status == 200 && shown.to_string().contains(r#""membersMayPlace":true"#), "{shown}");
    let (on, off) = (json!({"membersMayPlace": true}), json!({"membersMayPlace": false}));
    for who in [w.admin, w.hana] {
        assert_eq!(save(&w, who, off.clone()).await, 403);
    }
    assert_eq!(save(&w, w.owner, on.clone()).await, 200, "nothing changes, so no password");
    assert_eq!(save(&w, w.owner, off).await, 200);
    assert!(!w.state.member_ai_placement_allowed().await);
    assert_eq!(save(&w, w.owner, on.clone()).await, 401);
    assert_eq!(w.proven(Method::POST, SETTING, on).await.0, 200);
    assert!(w.state.member_ai_placement_allowed().await);
    assert_eq!(save(&w, w.owner, json!({"membersMayPlace": true, "more": 1})).await, 400);
    for bad in ["not json", r#"{"member_ai_placement": {"membersMayPlace": "yes"}}"#] {
        std::fs::write(w.file("admin_policies.json"), bad).unwrap();
        assert!(!w.state.member_ai_placement_allowed().await, "{bad}");
    }
}

#[tokio::test]
async fn keeper_places_ai() {
    let w = world().await;
    let keeper = w.person(w.hana);
    let room = chat_room(&w, "Chat", &[w.hana, w.milo]).await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    assert_eq!(place(&w, &keeper, &hers, &room, true).await.0, 200);
    assert_eq!(reads(&w, &hers.key, &room).await, 200);
    assert_eq!(place(&w, &keeper, &hers, &room, true).await.0, 200, "again changes nothing");

    // Not where she is not, not where she may not write.
    let without_her = chat_room(&w, "Without", &[w.milo]).await;
    assert_eq!(place(&w, &keeper, &hers, &without_her, true).await.0, 403);
    assert_eq!(place(&w, &keeper, &hers, "ch_nothing", true).await.0, 404);
    let timed_out = chat_room(&w, "Timed", &[w.hana]).await;
    let list = w.state.get_blacklist().await.unwrap();
    list.restrict_channel(&timed_out, w.hana as i64, "test", None).await.unwrap();
    assert_eq!(place(&w, &keeper, &hers, &timed_out, true).await.0, 403);

    // A room with a role that the AI does not have.
    let gated = chat_room(&w, "Gated", &[w.hana, w.moderator]).await;
    let theirs = ai_of(&w, w.moderator, "wren", &[]).await;
    assert_eq!(w.call(Method::PUT, &format!("/server-center/channel-gates/{gated}"), &w.person(w.owner), json!({"minRole": "moderator"})).await.0, 200);
    assert_eq!(place(&w, &w.person(w.moderator), &theirs, &gated, true).await.0, 403);

    // Banned from the room itself.
    let banned = chat_room(&w, "Banned", &[w.hana]).await;
    list.restrict_channel(&banned, hers.id as i64, "test", None).await.unwrap();
    let (status, why) = place(&w, &keeper, &hers, &banned, true).await;
    assert!(status == 403 && why.to_string().contains("Your AI cannot open"), "{why}");

    // An admin sees every room; that is not being in it.
    let als = ai_of(&w, w.admin, "finch", &[]).await;
    let (status, why) = place(&w, &w.person(w.admin), &als, &room, true).await;
    assert!(status == 403 && why.to_string().contains("Join this room"), "{why}");

    // Somebody else's AI, one of the owner, and none at all.
    let plain = w.bot("helper", &[&room]).await;
    let guest = w.guest("Guest_x", &room).await;
    for who in [w.milo, w.admin, w.owner] {
        for allow in [true, false] {
            assert_eq!(place(&w, &w.person(who), &hers, &room, allow).await.0, 404);
            assert_eq!(place(&w, &w.person(who), &plain, &room, allow).await.0, 404);
        }
    }
    for who in [w.as_guest(guest), hers.key.clone()] {
        assert_eq!(place(&w, &who, &hers, &room, true).await.0, 403);
    }
    assert!(inside(&w, &hers, &room).await && inside(&w, &plain, &room).await);
    for (wrong, right) in [(&without_her, false), (&gated, false), (&banned, false), (&timed_out, false)] {
        assert_eq!(inside(&w, &hers, wrong).await, right);
    }
    let lines: Vec<_> = w.log(hers.id).await.into_iter().filter(|line| line["event"] == "channel_granted").collect();
    assert_eq!((lines.len(), &lines[0]["actorUserId"]), (1, &json!(w.hana)));
}

#[tokio::test]
async fn never_into_a_human_space_and_always_out_again() {
    let w = world().await;
    let keeper = w.person(w.hana);
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let mark = async |room: &str, mode: &str| {
        let (status, answer) = w.call(Method::PUT, &format!("/server-center/ai-spaces/{room}"), &w.person(w.owner), json!({"mode": mode})).await;
        assert_eq!(status, 200, "{answer}");
    };
    let human = chat_room(&w, "People", &[w.hana]).await;
    mark(&human, "human").await;
    let (status, why) = place(&w, &keeper, &hers, &human, true).await;
    assert!(status == 400 && why.to_string().contains("human space"), "{why}");
    assert_eq!(grant(&w, &w.bot("helper", &[]).await, &human).await.0, 400, "nor by the owner");

    let room = chat_room(&w, "Chat", &[w.hana]).await;
    assert_eq!(place(&w, &keeper, &hers, &room, true).await.0, 200);
    mark(&room, "human").await;
    assert_eq!(save(&w, w.owner, json!({"membersMayPlace": false})).await, 200);
    assert!(inside(&w, &hers, &room).await, "neither takes it out");
    assert_eq!(place(&w, &keeper, &hers, &room, false).await.0, 200);
    assert!(!inside(&w, &hers, &room).await);
    let other = chat_room(&w, "Other", &[w.hana]).await;
    let (status, why) = place(&w, &keeper, &hers, &other, true).await;
    assert!(status == 403 && why.to_string().contains("owner has turned off"), "{why}");
    assert_eq!(grant(&w, &hers, &other).await.0, 200, "the owner still can");

    // Out of a room she left as well.
    w.leave(&other, w.hana).await;
    assert_eq!(reads(&w, &hers.key, &other).await, 403);
    assert_eq!(place(&w, &keeper, &hers, &other, false).await.0, 200);
    assert!(!inside(&w, &hers, &other).await);

    std::fs::write(w.file("ai_spaces.json"), "{broken").unwrap();
    assert_eq!(w.proven(Method::POST, SETTING, json!({"membersMayPlace": true})).await.0, 200);
    assert_eq!(place(&w, &keeper, &hers, &other, true).await.0, 403);
    w.join(&other, w.hana).await;
    assert_eq!(place(&w, &keeper, &hers, &other, true).await.0, 409, "it cannot be told what is a human space");
}

#[tokio::test]
async fn private_chats_announcements_and_a_retired_ai() {
    let w = world().await;
    let keeper = w.person(w.hana);
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    w.state.wdb.create_group("group-x", "Them", w.milo, &[w.milo, w.admin]).await.unwrap();
    w.state.wdb.create_group("group-y", "Us", w.milo, &[w.milo, w.hana]).await.unwrap();
    let (one, two) = (format!("dm-user-{}-user-{}", w.hana, w.milo), format!("dm-user-{}-user-{}", w.admin, w.milo));
    let mut people = [w.hana, w.milo].map(|id| format!("user-{id}"));
    people.sort();
    w.state.wdb.create_dm_channel(&one, "Us", Some(&people), w.hana as i64).await.unwrap();
    // Hers or not, there or not: one answer.
    let first = place(&w, &keeper, &hers, "group-x", true).await;
    assert_eq!(first.0, 400);
    for room in ["group-y", one.as_str(), two.as_str()] {
        for allow in [true, false] {
            assert_eq!(place(&w, &keeper, &hers, room, allow).await, first, "{room}");
        }
    }
    assert!(!inside(&w, &hers, "group-x").await && !inside(&w, &hers, "group-y").await && !inside(&w, &hers, &one).await);

    // It reads announcements and cannot post there, whatever its keeper may.
    let news = w.room("News", ChannelKind::Announcement, &[w.hana, w.moderator]).await;
    let theirs = ai_of(&w, w.moderator, "wren", &[]).await;
    assert_eq!(place(&w, &w.person(w.moderator), &theirs, &news, true).await.0, 200);
    assert_eq!(reads(&w, &theirs.key, &news).await, 200);
    let (status, why) = answers(&w, &theirs, "wren", w.moderator, &news).await;
    assert!(status == 403 && why.to_string().contains("announcement"), "{why}");

    assert_eq!(retire(&w, w.owner, &hers).await.0, 200);
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    assert_eq!(place(&w, &keeper, &hers, &room, true).await.0, 409);
    std::fs::write(w.file(FILE), "{").unwrap();
    assert_eq!(place(&w, &keeper, &hers, &room, true).await.0, 503);
}

/// The log for the keeper: their AI's lines and nothing about rooms closed to them.
#[tokio::test]
async fn keeper_reads_only_own_masked_log() {
    use wabi_server::bot_policy::AuditEvent;
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    let secret = chat_room(&w, "Secret", &[w.admin]).await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let his = ai_of(&w, w.milo, "wren", &[]).await;
    let dm = format!("dm-user-{}-user-{}", w.hana, hers.id);
    w.state.wdb.create_dm_channel(&dm, "Us", Some(&[format!("user-{}", w.hana), format!("user-{}", hers.id)]), w.hana as i64).await.unwrap();
    let hidden = w.state.wdb.send_message(&secret, w.admin, "hello", false, &[]).await.unwrap();
    // The owner may keep the ids for themselves; that changes nothing here.
    assert_eq!(w.call(Method::POST, "/admin/policies/bot_activity_log", &w.person(w.owner), json!({"keepPrivateChatIds": true})).await.0, 200);
    let log = |event: &'static str| AuditEvent::new(hers.id, event);
    for line in [
        log("post").channel(&room),
        log("post").channel(&dm).actor(w.hana as i64),
        log("post_refused").channel(&secret).reason(&format!("{secret} is closed")).reply_to(Some(&hidden)),
        log("channel_revoked").channel(&secret).actor(w.admin as i64).reason("rude"),
        log("post_refused").channel(&room).reply_to(Some(&hidden)),
        AuditEvent::new(his.id, "post").channel(&room),
    ] {
        w.state.bot_policy.record(line).await;
    }
    let read = async |who: &str, bot: u64| w.call(Method::GET, &format!("/bot/member-ai/audit?botUserId={bot}&limit=5"), who, Value::Null).await;
    let (status, answer) = read(&w.person(w.hana), hers.id).await;
    assert_eq!(status, 200, "{answer}");
    let lines = answer["entries"].as_array().unwrap();
    assert_eq!(lines.len(), 5);
    assert_eq!(lines[0]["channelId"], json!(room));
    assert_eq!((&lines[1]["privateChat"], &lines[1]["channelId"], &lines[1]["actorUserId"]), (&json!(true), &Value::Null, &Value::Null));
    assert_eq!((&lines[2]["hiddenRoom"], &lines[2]["reason"]), (&json!(true), &json!("a room you cannot open is closed")));
    assert_eq!((&lines[3]["hiddenRoom"], &lines[3]["actorUserId"], &lines[3]["reason"]), (&json!(true), &Value::Null, &Value::Null));
    assert_eq!((&lines[4]["channelId"], &lines[4]["replyTo"]), (&json!(room), &Value::Null));
    for id in [&secret, &dm, &hidden] {
        assert!(!answer.to_string().contains(id.as_str()), "{id} in {answer}");
    }
    for who in [w.milo, w.moderator, w.admin, w.owner] {
        assert_eq!(read(&w.person(who), hers.id).await.0, 404);
    }
    assert_eq!(read(&hers.key, hers.id).await.0, 403);
    let last = async || w.call(Method::GET, "/bot/member-ai/mine", &w.person(w.hana), Value::Null).await.1["requests"][0]["lastUsedAt"].clone();
    assert_eq!(read(&w.person(w.hana), hers.id).await.0, 200);
    assert!(last().await.is_i64(), "a program used it a moment ago");
    let fresh = ai_of(&w, w.owner, "finch", &[]).await;
    let (_, own) = w.call(Method::GET, "/bot/member-ai/mine", &w.person(w.owner), Value::Null).await;
    assert!(own["requests"][0]["lastUsedAt"].is_null(), "{own}");
    reads(&w, &fresh.key, &room).await;
    assert_eq!(retire(&w, w.owner, &hers).await.0, 200);
    assert_eq!(read(&w.person(w.hana), hers.id).await.0, 200, "also after it was retired");
}
