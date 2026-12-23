//! Who learns whose AI is in a room: GET /api/channels/{id}/ai-accounts, and what
//! each room is for AI accounts: GET /api/channels/ai-states.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use std::time::Duration;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

async fn list(w: &World, who: &str, room: &str) -> (u16, Value) {
    w.call(Method::GET, &format!("/channels/{room}/ai-accounts"), who, Value::Null).await
}

fn row<'a>(answer: &'a Value, bot: &Bot) -> &'a Value {
    answer["accounts"].as_array().unwrap().iter().find(|row| row["id"] == bot.id).unwrap_or_else(|| panic!("{answer}"))
}

async fn mark(w: &World, room: &str, mode: &str) {
    let (status, answer) = w.call(Method::PUT, &format!("/server-center/ai-spaces/{room}"), &w.person(w.owner), json!({"mode": mode})).await;
    assert_eq!(status, 200, "{answer}");
}

#[tokio::test]
async fn members_learn_whose_ai_it_is_and_guests_and_ais_do_not() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana, w.owner]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let (plain, paid) = (w.bot("helper", &[&room]).await, w.bot("wren", &[&room]).await);
    // Milo pays for one of the owner's AIs. That is nobody's business here.
    assert_eq!(w.mark(&paid, Some(w.milo)).await.0, 200);

    let (status, seen) = list(&w, &w.person(w.hana), &room).await;
    assert_eq!(status, 200, "{seen}");
    assert_eq!((&seen["state"], &seen["source"], &seen["channelId"]), (&json!("ai_space"), &json!("server"), &json!(room)));
    assert_eq!(seen["accounts"].as_array().unwrap().len(), 3, "only AI accounts: {seen}");
    assert_eq!(row(&seen, &hers), &json!({"id": hers.id, "name": "robin", "kind": "member_ai", "blocked": false, "keeperId": w.hana, "keeperName": "hana"}));
    for bot in [&plain, &paid] {
        assert_eq!((&row(&seen, bot)["kind"], row(&seen, bot).get("keeperId"), row(&seen, bot).get("keeperName")), (&json!("server_ai"), None, None));
    }
    assert!(!seen.to_string().contains("milo"), "{seen}");

    // A guest who shares the room with the keeper, too. The account row counts, not only
    // what the token says.
    let guest = w.guest("visitor", &room).await;
    for who in [w.as_guest(guest), w.person(guest), hers.key.clone(), plain.key.clone()] {
        let (status, seen) = list(&w, &who, &room).await;
        assert_eq!(status, 200, "{seen}");
        assert_eq!(row(&seen, &hers), &json!({"id": hers.id, "name": "robin", "kind": "member_ai", "blocked": false}));
        assert!(!seen.to_string().contains("hana"), "{seen}");
    }

    // A keeper who deleted their account has no name.
    w.state.wdb.delete_user(w.hana).await.unwrap();
    let (_, seen) = list(&w, &w.person(w.owner), &room).await;
    assert_eq!((&row(&seen, &hers)["kind"], row(&seen, &hers).get("keeperName")), (&json!("member_ai"), None));
}

#[tokio::test]
async fn who_cannot_open_the_room_gets_the_answer_of_the_room() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    let _hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let refused = list(&w, &w.person(w.milo), &room).await;
    assert_eq!(refused, w.call(Method::GET, &format!("/server-center/ai-spaces/{room}"), &w.person(w.milo), Value::Null).await);
    assert_eq!(refused.0, 403);
    assert_eq!(list(&w, &w.person(w.milo), "no-such-room").await.0, 404);
    assert_eq!(list(&w, "Bearer nonsense", &room).await.0, 401);
    // A DM that is not theirs and one that does not exist answer alike.
    let dm = w.room("dm", ChannelKind::Dm, &[w.hana, w.owner]).await;
    assert_eq!(list(&w, &w.person(w.milo), &dm).await.0, 403);
    assert_eq!(list(&w, &w.person(w.milo), "dm-1-2").await.0, 403);
    let (status, mine) = list(&w, &w.person(w.hana), &dm).await;
    assert_eq!((status, &mine["state"]), (200, &json!("private_chat")));
}

#[tokio::test]
async fn the_state_of_the_room_and_files_that_cannot_be_read() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    let (hers, plain) = (ai_of(&w, w.hana, "robin", &[&room]).await, w.bot("helper", &[&room]).await);
    let me = w.person(w.hana);
    mark(&w, &room, "human").await;
    let (_, seen) = list(&w, &me, &room).await;
    assert_eq!((&seen["state"], &seen["source"]), (&json!("human_space"), &json!("room")));
    assert!(seen["accounts"].as_array().unwrap().iter().all(|row| row["blocked"] == true), "{seen}");
    assert_eq!(list(&w, &hers.key, &room).await.0, 403);

    std::fs::write(w.file("ai_spaces.json"), "not json").unwrap();
    let (_, seen) = list(&w, &me, &room).await;
    assert_eq!(seen["state"], "unreadable");
    assert!(seen["accounts"].as_array().unwrap().iter().all(|row| row["blocked"] == true), "{seen}");

    // It is not known whose the member's AI is: never "the server's".
    std::fs::write(w.file(FILE), "not json").unwrap();
    let (status, seen) = list(&w, &me, &room).await;
    assert_eq!(status, 200);
    assert_eq!((&row(&seen, &hers)["kind"], row(&seen, &hers).get("keeperId")), (&json!("unknown"), None));
    assert_eq!(row(&seen, &plain)["kind"], "server_ai");
}

/// `canRemove` says what the route would answer: tried on it, for everybody.
#[tokio::test]
async fn staff_are_offered_only_what_the_server_allows() {
    let w = world().await;
    let everybody = [w.owner, w.admin, w.moderator, w.hana, w.milo];
    let room = chat_room(&w, "Chat", &everybody).await;
    let mut bots = vec![w.bot("helper", &[&room]).await];
    for (keeper, name) in [(w.owner, "ai-o"), (w.admin, "ai-a"), (w.moderator, "ai-m"), (w.hana, "ai-h")] {
        bots.push(ai_of(&w, keeper, name, &[&room]).await);
    }
    let mut offered = 0;
    for who in everybody {
        for bot in &bots {
            let (_, seen) = list(&w, &w.person(who), &room).await;
            let offer = row(&seen, bot).get("canRemove").cloned();
            assert_eq!(offer.is_some(), who != w.hana && who != w.milo, "only staff are told");
            let path = format!("/server-center/ai-accounts/{}/remove-from-room", bot.id);
            let (status, answer) = w.call(Method::POST, &path, &w.person(who), json!({"channelId": room, "reason": "test"})).await;
            assert_eq!(status == 200, offer == Some(json!(true)), "{who} {} {answer}", bot.id);
            if status == 200 {
                offered += 1;
                w.join(&room, bot.id).await;
            }
        }
    }
    // The owner on all five, the admin on two, the moderator on one.
    assert_eq!(offered, 8);
    std::fs::write(w.file(FILE), "not json").unwrap();
    let (_, seen) = list(&w, &w.person(w.moderator), &room).await;
    assert_eq!(row(&seen, &bots[4])["canRemove"], false);
    // In a private chat staff have no power, so nothing is offered.
    let dm = w.room("group", ChannelKind::GroupDm, &[w.owner, w.hana]).await;
    w.join(&dm, bots[4].id).await;
    let (_, seen) = list(&w, &w.person(w.owner), &dm).await;
    assert_eq!(row(&seen, &bots[4]).get("canRemove"), None);
}

/// Out of the room although a second file could not be written: that is said, and the
/// reason is in the log.
#[tokio::test]
async fn an_ai_that_was_taken_out_is_never_reported_as_still_there() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.moderator, w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let policy = w.file("bot_post_policy.json");
    let _ = std::fs::remove_file(&policy);
    std::fs::create_dir_all(policy.join("in-the-way")).unwrap();
    let path = format!("/server-center/ai-accounts/{}/remove-from-room", hers.id);
    let (status, answer) = w.call(Method::POST, &path, &w.person(w.moderator), json!({"channelId": room, "reason": "too many beans"})).await;
    assert_eq!((status, &answer), (200, &json!({"removed": true})));
    assert_eq!(list(&w, &w.person(w.hana), &room).await.1["accounts"], json!([]));
    assert!(w.log(hers.id).await.iter().any(|line| line.to_string().contains("too many beans")));
}

#[tokio::test]
async fn the_owner_reads_which_ai_is_switched_off() {
    let w = world().await;
    let (hers, his) = (ai_of(&w, w.hana, "robin", &[]).await, ai_of(&w, w.milo, "wren", &[]).await);
    let owner = w.person(w.owner);
    assert_eq!(w.call(Method::POST, "/bot/disable", &owner, json!({"botUserId": hers.id})).await.0, 200);
    let (_, all) = w.call(Method::GET, "/bot/member-ai/requests", &owner, Value::Null).await;
    for (bot, off) in [(&hers, true), (&his, false)] {
        let row = all["requests"].as_array().unwrap().iter().find(|row| row["botUserId"] == bot.id).unwrap();
        assert_eq!(row["switchedOff"], off);
    }
}

#[tokio::test]
async fn one_call_says_what_every_room_i_can_open_is() {
    let w = world().await;
    let (open, human) = (chat_room(&w, "Chat", &[w.hana]).await, chat_room(&w, "Quiet", &[w.hana]).await);
    let closed = chat_room(&w, "Staff", &[w.milo]).await;
    let dm = w.room("dm", ChannelKind::Dm, &[w.hana, w.milo]).await;
    let (folder, desk) = (w.room("Folder", ChannelKind::Category, &[w.hana]).await, w.room("Welcome", ChannelKind::Reception, &[w.hana]).await);
    mark(&w, &human, "human").await;
    let states = |who: String| { let w = &w; async move { w.call(Method::GET, "/channels/ai-states", &who, Value::Null).await } };
    let (status, seen) = states(w.person(w.hana)).await;
    assert_eq!(status, 200, "{seen}");
    let rooms = seen["rooms"].as_array().unwrap();
    assert!(rooms.contains(&json!({"channelId": open, "state": "ai_space", "source": "server"})), "{seen}");
    assert!(rooms.contains(&json!({"channelId": human, "state": "human_space", "source": "room"})), "{seen}");
    for hidden in [&closed, &dm, &folder, &desk] {
        assert!(!seen.to_string().contains(hidden.as_str()), "{seen}");
    }
    std::fs::write(w.file("ai_spaces.json"), "not json").unwrap();
    let (_, seen) = states(w.person(w.hana)).await;
    assert!(seen["rooms"].as_array().unwrap().iter().all(|room| room["state"] == "unreadable"), "{seen}");
}

/// A decision about an AI and a waiting change of a bot's key hold nobody up. The
/// stores' own locks cannot be held from a test.
#[tokio::test]
async fn the_list_answers_while_a_decision_is_made_and_a_key_changes() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let _deciding = w.state.member_ais.deciding.lock().await;
    let registry = w.state.bot_registry.clone();
    let turning = tokio::spawn(async move { for _ in 0..20 { registry.rotate(hers.id).await.unwrap(); } });
    for _ in 0..20 {
        let (status, _) = tokio::time::timeout(Duration::from_secs(2), list(&w, &w.person(w.hana), &room)).await.expect("answered");
        assert_eq!(status, 200);
    }
    tokio::time::timeout(Duration::from_secs(10), turning).await.expect("no lock is stuck").unwrap();
}
