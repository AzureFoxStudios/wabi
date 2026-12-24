//! Who may call a member's AI in chat, and who decides that.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabi_server::{
    ai_spaces::{self, SpaceMode},
    bot_conversation::TOO_LONG,
    member_ai_wake::{Wake, NOT_FOR_PEOPLE, NOT_FOR_THAT_AI, NOT_THE_OWNERS},
};
use wabidb::engine::wabi_store::WabiStore;

async fn set(w: &World, who: &str, bot: &Bot, own: bool, people: bool, others: bool) -> (u16, Value) {
    post(w, who, "/bot/member-ai/wake", None, json!({"botUserId": bot.id, "myOtherAis": own, "people": people, "otherMembersAis": others})).await
}

fn wake(w: &World, bot: &Bot) -> Wake {
    w.state.member_ais.of(bot.id).unwrap().unwrap().wake
}

/// `caller` names the AI and the AI answers. The refusal, if there is one.
async fn called(w: &World, room: &str, bot: &Bot, name: &str, caller: u64) -> Result<String, String> {
    let message = w.state.wdb.send_message(room, caller, &format!("@{name} hello"), false, &[]).await.unwrap();
    answer(w, room, bot, &message, "Hello.").await
}

async fn answer(w: &World, room: &str, bot: &Bot, to: &str, text: &str) -> Result<String, String> {
    // Asking first says the same as answering.
    let (_, asked) = w.call(Method::GET, &format!("/bot/may-answer?channelId={room}&replyTo={to}"), &bot.key, Value::Null).await;
    let (status, sent) = w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": text, "replyTo": to})).await;
    if status == 200 {
        assert_eq!(asked["allowed"], true, "{asked}");
        return Ok(sent["messageId"].as_str().unwrap().to_owned());
    }
    assert_eq!(status, 403, "{sent}");
    let why = sent["error"].as_str().unwrap().to_owned();
    assert_eq!((&asked["allowed"], &asked["reason"]), (&json!(false), &json!(why)));
    Err(why)
}

fn ai_space(w: &World, room: &str) {
    ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(room, &[], Some(SpaceMode::Ai), w.owner as i64, 1)).unwrap();
}

#[tokio::test]
async fn keeper_opens_and_closes_and_the_owner_only_closes() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let plain = w.bot("helper", &[]).await;
    assert_eq!(wake(&w, &hers), Wake { my_other_ais: true, people: false, other_members_ais: false });
    assert!(!std::fs::read_to_string(w.file(FILE)).unwrap().contains("wake"), "an older server can read the file");

    assert_eq!(set(&w, &w.person(w.hana), &hers, false, true, false).await.0, 200);
    assert_eq!(wake(&w, &hers), Wake { my_other_ais: false, people: true, other_members_ais: false });
    let (_, mine) = w.call(Method::GET, "/bot/member-ai/mine", &w.person(w.hana), Value::Null).await;
    assert_eq!(mine["requests"][0]["wake"], json!({"myOtherAis": false, "people": true, "otherMembersAis": false}));

    // The owner closes, and is refused as soon as one of the three would open.
    let owner = w.person(w.owner);
    assert_eq!(set(&w, &owner, &hers, false, true, true).await.0, 403);
    assert_eq!(set(&w, &owner, &hers, false, false, false).await.0, 200);
    for (own, people, others) in [(true, false, false), (false, true, false), (false, false, true)] {
        assert_eq!(set(&w, &owner, &hers, own, people, others).await.0, 403);
    }
    assert_eq!(wake(&w, &hers), Wake { my_other_ais: false, people: false, other_members_ais: false });

    // For everybody else, staff too, there is no such AI.
    for who in [w.milo, w.moderator, w.admin] {
        assert_eq!(set(&w, &w.person(who), &hers, false, false, false).await.0, 404);
    }
    assert_eq!(set(&w, &owner, &plain, false, false, false).await.0, 404, "an AI of the owner has no such switches");
    let guest = w.guest("Guest_x", &w.project).await;
    for who in [w.as_guest(guest), hers.key.clone()] {
        assert_eq!(set(&w, &who, &hers, false, false, false).await.0, 403);
    }
    let odd = json!({"botUserId": hers.id, "myOtherAis": true, "people": true, "otherMembersAis": true, "guests": true});
    assert!(w.call(Method::POST, "/bot/member-ai/wake", &w.person(w.hana), odd).await.0 >= 400);
    let actors: Vec<_> = w.log(hers.id).await.into_iter().filter(|line| line["event"] == "wake_settings_changed").map(|line| line["actorUserId"].as_u64().unwrap()).collect();
    assert_eq!(actors, [w.hana, w.owner]);

    // Saved again with the usual values the field is gone from the file.
    assert_eq!(set(&w, &w.person(w.hana), &hers, true, false, false).await.0, 200);
    assert!(!std::fs::read_to_string(w.file(FILE)).unwrap().contains("wake"));

    let before = b"{".to_vec();
    std::fs::write(w.file(FILE), &before).unwrap();
    assert_eq!(set(&w, &w.person(w.hana), &hers, true, true, true).await.0, 503);
    assert_eq!(std::fs::read(w.file(FILE)).unwrap(), before);
}

#[tokio::test]
async fn a_retired_ai_has_no_switches_and_the_choice_survives_a_restart() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    assert_eq!(set(&w, &w.person(w.hana), &hers, true, true, false).await.0, 200);
    let w = w.restart().await;
    assert!(wake(&w, &hers).people);
    assert_eq!(retire(&w, w.owner, &hers).await.0, 200);
    for who in [w.hana, w.owner] {
        assert_eq!(set(&w, &w.person(who), &hers, false, false, false).await.0, 404);
    }
}

#[tokio::test]
async fn at_first_only_the_keeper_calls_it() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.owner, w.admin, w.hana, w.milo]).await;
    let guest = w.guest("Guest_x", &room).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let plain = w.bot("helper", &[&room]).await;
    let by = |who: u64| called(&w, &room, &hers, "robin", who);
    assert!(by(w.hana).await.is_ok());
    for who in [w.milo, w.admin, w.owner] {
        assert_eq!(by(who).await.unwrap_err(), NOT_FOR_PEOPLE);
    }
    // An AI of the owner is called by everybody, as before.
    assert!(called(&w, &room, &plain, "helper", w.milo).await.is_ok());

    assert_eq!(set(&w, &w.person(w.hana), &hers, true, true, false).await.0, 200);
    assert!(by(w.milo).await.is_ok() && by(w.owner).await.is_ok() && by(w.hana).await.is_ok());
    assert!(by(guest).await.unwrap_err().contains("guest"), "never a guest");
    assert_eq!(set(&w, &w.person(w.owner), &hers, true, false, false).await.0, 200);
    assert_eq!(by(w.milo).await.unwrap_err(), NOT_FOR_PEOPLE, "the owner closed it");
}

/// The owner may let a bot post without a call. That does not hand out what a member pays for.
#[tokio::test]
async fn posting_without_a_call_does_not_open_it_to_others() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana, w.milo]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let open = json!({"botUserId": hers.id, "channelId": room, "allow": true});
    assert_eq!(w.call(Method::POST, "/bot/unprompted", &w.person(w.owner), open).await.0, 200);
    let plain = |who: u64| w.state.wdb.send_message(&room, who, "hello", false, &[]);
    let (from_milo, from_hana) = (plain(w.milo).await.unwrap(), plain(w.hana).await.unwrap());
    assert_eq!(answer(&w, &room, &hers, &from_milo, "Hello.").await.unwrap_err(), NOT_FOR_PEOPLE);
    let own = answer(&w, &room, &hers, &from_hana, "Hello.").await.unwrap();
    assert!(answer(&w, &room, &hers, &own, "And more.").await.is_ok());
    assert_eq!(w.call(Method::POST, "/bot/send-message", &hers.key, json!({"channel_id": room, "content": "News."})).await.0, 200);
}

/// What ends it is the owner's limit for a conversation of AIs: ten answers after one call.
#[tokio::test]
async fn two_ais_of_one_keeper_talk_until_the_limit_and_not_where_it_is_closed() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana, w.milo]).await;
    let elsewhere = chat_room(&w, "Elsewhere", &[w.hana]).await;
    let one = ai_of(&w, w.hana, "robin", &[&room, &elsewhere]).await;
    let two = ai_of(&w, w.hana, "wren", &[&room, &elsewhere]).await;
    ai_space(&w, &room);
    let wide = json!({"chainDepth": 10, "floorPosts": 100, "roomPostsPerMinute": 600, "serverPostsPerMinute": 600});
    assert_eq!(w.call(Method::POST, "/admin/policies/ai_conversation_limits", &w.person(w.owner), wide).await.0, 200);

    let mut last = w.state.wdb.send_message(&room, w.hana, "@robin talk to @wren", false, &[]).await.unwrap();
    let mut posts = 0;
    let why = loop {
        let (speaks, other) = if posts % 2 == 0 { (&one, "wren") } else { (&two, "robin") };
        match answer(&w, &room, speaks, &last, &format!("@{other} and you?")).await {
            Ok(message) => last = message,
            Err(why) => break why,
        }
        posts += 1;
        assert!(posts < 50, "the two never stop");
    };
    assert_eq!((posts, why.as_str()), (10, TOO_LONG));

    let first = called(&w, &elsewhere, &one, "robin", w.hana).await.unwrap();
    assert!(answer(&w, &elsewhere, &two, &first, "Yes?").await.unwrap_err().contains("AI space"));

    // The one that is called decides; its keeper switched it off for the other.
    assert_eq!(set(&w, &w.person(w.hana), &two, false, false, false).await.0, 200);
    let start = w.state.wdb.send_message(&room, w.hana, "@robin talk to @wren", false, &[]).await.unwrap();
    let first = answer(&w, &room, &one, &start, "@wren and you?").await.unwrap();
    assert_eq!(answer(&w, &room, &two, &first, "Yes?").await.unwrap_err(), NOT_FOR_THAT_AI);
}

#[tokio::test]
async fn an_ai_of_somebody_else_calls_it_only_when_its_keeper_allows_that() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana, w.milo]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let his = ai_of(&w, w.milo, "wren", &[&room]).await;
    let plain = w.bot("helper", &[&room]).await;
    let second = w.bot("second", &[&room]).await;
    ai_space(&w, &room);
    let from_his = called(&w, &room, &his, "wren", w.milo).await.unwrap();
    // Any text of an AI: the calls below name whom they call themselves.
    let says = |id: u64, text: &'static str| w.state.wdb.send_message(&room, id, text, false, &[]);
    assert_eq!(answer(&w, &room, &hers, &from_his, "Yes?").await.unwrap_err(), NOT_FOR_THAT_AI);
    for caller in [his.id, plain.id] {
        assert_eq!(answer(&w, &room, &hers, &says(caller, "@robin hello").await.unwrap(), "Yes?").await.unwrap_err(), NOT_FOR_THAT_AI);
    }
    // Opening it to people is not opening it to their AIs.
    assert_eq!(set(&w, &w.person(w.hana), &hers, true, true, false).await.0, 200);
    assert_eq!(answer(&w, &room, &hers, &says(his.id, "@robin hello").await.unwrap(), "Yes?").await.unwrap_err(), NOT_FOR_THAT_AI);
    assert_eq!(set(&w, &w.person(w.hana), &hers, true, false, true).await.0, 200);
    let call = post(&w, &his.key, "/bot/send-message", None, json!({"channel_id": room, "content": "@robin hello",
        "replyTo": w.state.wdb.send_message(&room, w.milo, "@wren ask robin", false, &[]).await.unwrap()})).await.1;
    assert!(answer(&w, &room, &hers, call["messageId"].as_str().unwrap(), "Yes?").await.is_ok());

    // The other way round the owner has a switch, off at first (`bot_wake_rules_contract`); the owner's own AIs go on as before.
    assert_eq!(answer(&w, &room, &plain, &says(hers.id, "@helper hello").await.unwrap(), "Yes?").await.unwrap_err(), NOT_THE_OWNERS);
    let start = w.state.wdb.send_message(&room, w.milo, "@helper ask second", false, &[]).await.unwrap();
    let first = answer(&w, &room, &plain, &start, "@second hello").await.unwrap();
    assert!(answer(&w, &room, &second, &first, "Yes?").await.is_ok());
}

/// People in a group cannot use somebody's AI either, only because it is there.
#[tokio::test]
async fn in_a_group_the_same_rule_holds() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    w.state.wdb.create_group("group-x", "Us", w.hana, &[w.hana, w.milo, hers.id]).await.unwrap();
    assert_eq!(called(&w, "group-x", &hers, "robin", w.milo).await.unwrap_err(), NOT_FOR_PEOPLE);
    assert!(called(&w, "group-x", &hers, "robin", w.hana).await.is_ok());
}
