//! Which AI may call an AI of the server owner, and who may call one that a member pays for.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabi_server::{
    ai_spaces::{self, SpaceMode},
    member_ai_wake::{NOT_THEIR_PAID_BOT, NOT_THE_OWNERS, PAYER_UNKNOWN},
};
use wabidb::engine::wabi_store::WabiStore;

const SETTING: &str = "/admin/policies/bot_wake";

async fn save(w: &World, who: u64, body: Value) -> u16 {
    w.call(Method::POST, SETTING, &w.person(who), body).await.0
}

/// What the setting says: may AIs answer each other, may members' AIs call the owner's.
async fn says(w: &World) -> (Value, Value) {
    let config = w.call(Method::GET, SETTING, &w.person(w.admin), Value::Null).await.1["config"].clone();
    (config["ownerBotsWakeEachOther"].clone(), config["memberAisWakeOwnerBots"].clone())
}

fn holds(w: &World) -> impl std::future::Future<Output = (bool, bool)> + '_ {
    async { let talk = w.state.ai_talk_policy().await; (talk.on, talk.members_call_owners) }
}

async fn marked_room(w: &World, name: &str, people: &[u64]) -> String {
    let room = chat_room(w, name, people).await;
    ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(&room, &[], Some(SpaceMode::Ai), w.owner as i64, 1)).unwrap();
    room
}

/// `caller` writes a message that names the AI, and the AI answers it. Why not, if so.
async fn calls(w: &World, room: &str, caller: u64, bot: &Bot, name: &str) -> Result<(), String> {
    let message = w.state.wdb.send_message(room, caller, &format!("@{name} hello"), false, &[]).await.unwrap();
    answers_to(w, room, &message, bot).await
}

/// `person` calls the AI `from`, which calls the other in its answer. A message of an AI
/// that did not come this way belongs to no conversation, and is refused for that.
async fn ai_calls(w: &World, room: &str, person: u64, (from, its_name): (&Bot, &str), bot: &Bot, name: &str) -> Result<(), String> {
    let start = w.state.wdb.send_message(room, person, &format!("@{its_name} ask"), false, &[]).await.unwrap();
    let (status, sent) = w.call(Method::POST, "/bot/send-message", &from.key, json!({"channel_id": room, "content": format!("@{name} hello"), "replyTo": start})).await;
    assert_eq!(status, 200, "{sent}");
    answers_to(w, room, sent["messageId"].as_str().unwrap(), bot).await
}

async fn answers_to(w: &World, room: &str, message: &str, bot: &Bot) -> Result<(), String> {
    let (_, asked) = w.call(Method::GET, &format!("/bot/may-answer?channelId={room}&replyTo={message}"), &bot.key, Value::Null).await;
    let (status, sent) = w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": "Hello.", "replyTo": message})).await;
    if status == 200 {
        assert_eq!(asked["allowed"], true, "{asked}");
        return Ok(());
    }
    assert_eq!(status, 403, "{sent}");
    assert_eq!(asked["reason"], sent["error"], "asking first says the same");
    Err(sent["error"].as_str().unwrap().to_owned())
}

#[tokio::test]
async fn only_the_owner_changes_the_two_switches_and_each_is_saved_alone() {
    let w = world().await;
    assert_eq!((says(&w).await, holds(&w).await), ((json!(true), json!(false)), (true, false)), "nothing saved");
    for who in [w.admin, w.moderator, w.hana] {
        assert_eq!(save(&w, who, json!({"memberAisWakeOwnerBots": true})).await, 403);
    }
    // One at a time; the other stays as it was.
    assert_eq!(save(&w, w.owner, json!({"memberAisWakeOwnerBots": true})).await, 200);
    assert_eq!((says(&w).await, holds(&w).await), ((json!(true), json!(true)), (true, true)));
    assert_eq!(save(&w, w.owner, json!({"ownerBotsWakeEachOther": false})).await, 200);
    assert_eq!((says(&w).await, holds(&w).await), ((json!(false), json!(true)), (false, true)));
    assert_eq!(save(&w, w.owner, json!({"ownerBotsWakeEachOther": true, "memberAisWakeOwnerBots": false})).await, 200);
    assert_eq!(holds(&w).await, (true, false));
    for bad in [json!({}), json!({"memberAisWakeOwnerBots": "yes"}), json!({"memberAisWakeOwnerBots": null}), json!({"memberAisWakeOwnerBots": true, "guests": true})] {
        assert_eq!(save(&w, w.owner, bad.clone()).await, 400, "{bad}");
    }
    assert_eq!(holds(&w).await, (true, false), "a refusal changes nothing");
}

#[tokio::test]
async fn what_an_older_server_saved_and_what_is_damaged() {
    let w = world().await;
    let file = w.file("admin_policies.json");
    for (saved, holding) in [
        // As the server saved it before there was a second switch.
        (r#"{"bot_wake": {"ownerBotsWakeEachOther": true}}"#, (true, false)),
        (r#"{"bot_wake": {"ownerBotsWakeEachOther": false}}"#, (false, false)),
        (r#"{"bot_wake": {"ownerBotsWakeEachOther": true, "memberAisWakeOwnerBots": "true"}}"#, (true, false)),
        (r#"{"bot_wake": {"memberAisWakeOwnerBots": true}}"#, (false, false)),
        (r#"{"bot_wake": null}"#, (false, false)),
        ("not json", (false, false)),
        ("", (false, false)),
    ] {
        std::fs::write(&file, saved).unwrap();
        assert_eq!(holds(&w).await, holding, "{saved}");
    }
    // Saving one switch over a damaged other one does not turn that on.
    std::fs::write(&file, r#"{"bot_wake": {"ownerBotsWakeEachOther": true, "memberAisWakeOwnerBots": 1}}"#).unwrap();
    let w = w.restart().await;
    assert_eq!(save(&w, w.owner, json!({"ownerBotsWakeEachOther": true})).await, 200);
    assert_eq!((says(&w).await, holds(&w).await), ((json!(true), json!(false)), (true, false)));
    // And the owner's page says "off" for what an older server did not save.
    std::fs::write(&file, r#"{"bot_wake": {"ownerBotsWakeEachOther": true}}"#).unwrap();
    let w = w.restart().await;
    assert_eq!(says(&w).await, (json!(true), json!(false)));
}

#[tokio::test]
async fn a_members_ai_calls_an_ai_of_the_owner_only_after_the_owner_said_so() {
    let w = world().await;
    let room = marked_room(&w, "Talk", &[w.owner, w.hana, w.milo]).await;
    let plain_room = chat_room(&w, "Plain", &[w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room, &plain_room]).await;
    let plain = w.bot("helper", &[&room, &plain_room]).await;
    let second = w.bot("second", &[&room]).await;
    let wide = json!({"chainDepth": 100, "floorPosts": 100, "roomPostsPerMinute": 600, "serverPostsPerMinute": 600});
    assert_eq!(w.call(Method::POST, "/admin/policies/ai_conversation_limits", &w.person(w.owner), wide).await.0, 200);
    let from_hers = |room: String| { let (w, hers, plain) = (&w, &hers, &plain); async move { ai_calls(w, &room, w.hana, (hers, "robin"), plain, "helper").await } };
    assert_eq!(from_hers(room.clone()).await.unwrap_err(), NOT_THE_OWNERS);
    ai_calls(&w, &room, w.hana, (&second, "second"), &plain, "helper").await.expect("the owner's own AIs");
    assert_eq!(save(&w, w.owner, json!({"memberAisWakeOwnerBots": true})).await, 200);
    from_hers(room.clone()).await.expect("the owner said so");
    // Only where AIs may answer each other at all, and it opens nothing the other way round.
    assert!(from_hers(plain_room.clone()).await.unwrap_err().contains("AI space"));
    assert!(ai_calls(&w, &room, w.hana, (&plain, "helper"), &hers, "robin").await.unwrap_err().contains("has not allowed"));
    assert_eq!(save(&w, w.owner, json!({"ownerBotsWakeEachOther": false})).await, 200);
    assert!(from_hers(room.clone()).await.unwrap_err().contains("turned off"));

    // The permission to post without a call is no way around it.
    assert_eq!(save(&w, w.owner, json!({"ownerBotsWakeEachOther": true, "memberAisWakeOwnerBots": false})).await, 200);
    let open = json!({"botUserId": plain.id, "channelId": room, "allow": true});
    assert_eq!(w.call(Method::POST, "/bot/unprompted", &w.person(w.owner), open).await.0, 200);
    assert_eq!(from_hers(room.clone()).await.unwrap_err(), NOT_THE_OWNERS);
}

#[tokio::test]
async fn a_bot_one_member_pays_for_answers_only_them_and_their_ais_in_chat() {
    let w = world().await;
    let room = marked_room(&w, "Talk", &[w.owner, w.admin, w.hana, w.milo]).await;
    let guest = w.guest("Guest_x", &room).await;
    let paid = w.bot("paid", &[&room]).await;
    let also_paid = w.bot("alsopaid", &[&room]).await;
    let plain = w.bot("helper", &[&room]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let his = ai_of(&w, w.milo, "wren", &[&room]).await;
    let by = |who: u64| calls(&w, &room, who, &paid, "paid");
    assert!(by(w.milo).await.is_ok(), "without a mark it is the server's");
    assert_eq!(w.mark(&paid, Some(w.hana)).await.0, 200);
    assert!(by(w.hana).await.is_ok());
    for who in [w.owner, w.admin, w.milo] {
        assert_eq!(by(who).await.unwrap_err(), NOT_THEIR_PAID_BOT);
    }
    assert!(by(guest).await.unwrap_err().contains("guest"));

    // Her own AI needs no switch of the owner's, everybody else's AI is refused whatever is on.
    assert_eq!(save(&w, w.owner, json!({"memberAisWakeOwnerBots": true})).await, 200);
    for who in [his.id, plain.id] {
        assert_eq!(by(who).await.unwrap_err(), NOT_THEIR_PAID_BOT);
    }
    assert_eq!(save(&w, w.owner, json!({"memberAisWakeOwnerBots": false})).await, 200);
    ai_calls(&w, &room, w.hana, (&hers, "robin"), &paid, "paid").await.expect("her own AI");
    assert_eq!(by(also_paid.id).await.unwrap_err(), NOT_THEIR_PAID_BOT);
    assert_eq!(w.mark(&also_paid, Some(w.hana)).await.0, 200);
    ai_calls(&w, &room, w.hana, (&also_paid, "alsopaid"), &paid, "paid").await.expect("two that she pays for");

    // Sharing it with a Project is about the Assistant and opens no chat.
    w.join(&w.project, paid.id).await;
    assert_eq!(w.share(w.hana, &paid, &w.project, true).await.0, 200);
    assert_eq!(calls(&w, &w.project, w.milo, &paid, "paid").await.unwrap_err(), NOT_THEIR_PAID_BOT);

    // Nor does the permission to post without a call.
    let open = json!({"botUserId": paid.id, "channelId": room, "allow": true});
    assert_eq!(w.call(Method::POST, "/bot/unprompted", &w.person(w.owner), open).await.0, 200);
    for who in [w.milo, guest, his.id] {
        assert_eq!(by(who).await.unwrap_err(), NOT_THEIR_PAID_BOT);
    }
    assert_eq!(w.mark(&paid, None).await.0, 200);
    assert!(by(w.milo).await.is_ok(), "the mark is gone");
}

/// The mark cannot be read after a start: then nobody uses up what somebody else may pay for.
#[tokio::test]
async fn an_unreadable_mark_stops_the_owners_bots_and_no_members_ai() {
    let w = world().await;
    let room = marked_room(&w, "Talk", &[w.owner, w.hana]).await;
    let plain = w.bot("helper", &[&room]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    std::fs::write(w.file("bot_ai_sponsors.json"), "{").unwrap();
    let w = w.restart().await;
    for who in [w.owner, w.hana] {
        assert_eq!(calls(&w, &room, who, &plain, "helper").await.unwrap_err(), PAYER_UNKNOWN);
    }
    assert!(calls(&w, &room, w.hana, &hers, "robin").await.is_ok(), "whose this one is stands elsewhere");
    // The owner's way out: afterwards every bot is theirs, as the page says.
    assert_eq!(w.call(Method::POST, "/bot/sponsors/reset", &w.person(w.owner), json!({})).await.0, 200);
    assert!(calls(&w, &room, w.owner, &plain, "helper").await.is_ok());
}

/// The page sends only what its member changed, so it does not open again what the owner closed.
#[tokio::test]
async fn one_changed_switch_leaves_the_others_as_they_are_now() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let set = async |who: u64, change: Value| {
        let mut body = json!({"botUserId": hers.id});
        body.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        post(&w, &w.person(who), "/bot/member-ai/wake", None, body).await
    };
    assert_eq!(set(w.hana, json!({"people": true})).await.1["wake"], json!({"myOtherAis": true, "people": true, "otherMembersAis": false}));
    assert_eq!(set(w.owner, json!({"people": false})).await.0, 200);
    assert_eq!(set(w.hana, json!({"myOtherAis": false})).await.1["wake"], json!({"myOtherAis": false, "people": false, "otherMembersAis": false}));
    assert_eq!(set(w.owner, json!({"otherMembersAis": true})).await.0, 403);
    assert_eq!(set(w.hana, json!({})).await.0, 400);
}
