//! What somebody wrote before they were banned, timed out, muted or taken out of the
//! room calls no AI any more, and a bot marked for them does not work on in their name.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabi_server::{
    ai_spaces::{self, SpaceMode},
    member_ai_wake::CALLER_IS_OUT,
};
use wabidb::engine::wabi_store::WabiStore;

async fn writes(w: &World, room: &str, who: u64, name: &str) -> String {
    w.state.wdb.send_message(room, who, &format!("@{name} hello"), false, &[]).await.unwrap()
}

/// The bot's answer: `None` when it is stored. Asking first has to say the same.
async fn answer(w: &World, room: &str, message: &str, bot: &Bot) -> Option<String> {
    let (_, asked) = w.call(Method::GET, &format!("/bot/may-answer?channelId={room}&replyTo={message}"), &bot.key, Value::Null).await;
    let body = json!({"channel_id": room, "content": "Hello.", "replyTo": message});
    let (status, sent) = w.call(Method::POST, "/bot/send-message", &bot.key, body).await;
    let refused = (status != 200).then(|| sent["error"].as_str().unwrap().to_owned());
    assert_eq!(asked["reason"].as_str(), refused.as_deref(), "{sent}");
    refused
}

/// Everything that takes Hana out of the room, and what brings her back.
#[derive(Clone, Copy, Debug)]
enum Out { Banned, RoomBan, Timeout, Muted, Removed }
const ALL: [Out; 5] = [Out::Banned, Out::RoomBan, Out::Timeout, Out::Muted, Out::Removed];

async fn put(w: &World, room: &str, who: u64, out: Out, on: bool) {
    let list = w.state.get_blacklist().await.unwrap();
    let id = who as i64;
    match (out, on) {
        (Out::Banned, true) => ban(w, who).await,
        (Out::Banned, false) => unban(w, who).await,
        (Out::RoomBan, true) => list.restrict_channel(room, id, "test", None).await.unwrap(),
        (Out::RoomBan, false) => list.remove_channel_restriction(room, id, false).await.unwrap(),
        (Out::Timeout, true) => list.restrict_channel(room, id, "test", Some(chrono::Utc::now().timestamp() as u64 + 600)).await.unwrap(),
        (Out::Timeout, false) => list.remove_channel_restriction(room, id, true).await.unwrap(),
        (Out::Muted, true) => { w.state.wdb.mute_user(room, w.owner, who, i64::MAX).await.unwrap(); }
        (Out::Muted, false) => { w.state.wdb.unmute_user(room, w.owner, who).await.unwrap(); }
        (Out::Removed, true) => w.leave(room, who).await,
        (Out::Removed, false) => w.join(room, who).await,
    }
}

#[tokio::test]
async fn what_somebody_wrote_before_they_were_out_calls_no_ai() {
    let w = world().await;
    let room = chat_room(&w, "Talk", &[w.owner, w.hana, w.milo]).await;
    let paid = w.bot("paid", &[&room]).await;
    assert_eq!(w.mark(&paid, Some(w.hana)).await.0, 200);
    let plain = w.bot("helper", &[&room]).await;
    let open = ai_of(&w, w.milo, "wren", &[&room]).await;
    open_to_people(&w, w.milo, &open).await;
    let own = ai_of(&w, w.hana, "robin", &[&room]).await;
    for out in ALL {
        let before = [writes(&w, &room, w.hana, "paid").await, writes(&w, &room, w.hana, "helper").await, writes(&w, &room, w.hana, "wren").await, writes(&w, &room, w.hana, "robin").await];
        put(&w, &room, w.hana, out, true).await;
        for (message, bot) in before.iter().zip([&paid, &plain, &open]) {
            assert_eq!(answer(&w, &room, message, bot).await.as_deref(), Some(CALLER_IS_OUT), "{out:?}");
        }
        let body = json!({"channel_id": room, "content": "Hello.", "replyTo": before[3]});
        assert_ne!(w.call(Method::POST, "/bot/send-message", &own.key, body).await.0, 200, "her own AI, {out:?}");
        // Somebody else is answered as before.
        assert_eq!(answer(&w, &room, &writes(&w, &room, w.milo, "helper").await, &plain).await, None, "{out:?}");
        put(&w, &room, w.hana, out, false).await;
        // Nothing was used up by the refusals.
        for (message, bot) in before.iter().zip([&paid, &plain, &open, &own]) {
            assert_eq!(answer(&w, &room, message, bot).await, None, "back again after {out:?}");
        }
    }
}

/// AIs that answer each other for her stop too, whoever wrote last.
#[tokio::test]
async fn ais_do_not_go_on_for_somebody_who_is_out() {
    let w = world().await;
    let room = chat_room(&w, "Talk", &[w.owner, w.hana, w.milo]).await;
    ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(&room, &[], Some(SpaceMode::Ai), w.owner as i64, 1)).unwrap();
    let wide = json!({"chainDepth": 100, "floorPosts": 100, "roomPostsPerMinute": 600, "serverPostsPerMinute": 600});
    assert_eq!(w.call(Method::POST, "/admin/policies/ai_conversation_limits", &w.person(w.owner), wide).await.0, 200);
    let (paid, second) = (w.bot("paid", &[&room]).await, w.bot("second", &[&room]).await);
    for bot in [&paid, &second] {
        assert_eq!(w.mark(bot, Some(w.hana)).await.0, 200);
    }
    let own = ai_of(&w, w.hana, "robin", &[&room]).await;
    for out in ALL {
        for from in [&second, &own] {
            let start = writes(&w, &room, w.hana, if from.id == own.id { "robin" } else { "second" }).await;
            let body = json!({"channel_id": room, "content": "@paid go on", "replyTo": start});
            let (status, sent) = w.call(Method::POST, "/bot/send-message", &from.key, body).await;
            assert_eq!(status, 200, "{sent}");
            let sent = sent["messageId"].as_str().unwrap();
            put(&w, &room, w.hana, out, true).await;
            assert_eq!(answer(&w, &room, sent, &paid).await.as_deref(), Some(CALLER_IS_OUT), "{out:?}");
            put(&w, &room, w.hana, out, false).await;
            assert_eq!(answer(&w, &room, sent, &paid).await, None, "{out:?}");
        }
    }
}

/// The owner's permission to post without a call: a bot somebody pays for still does not
/// answer them, and the server's own bot may still name what they wrote (a moderation bot does).
#[tokio::test]
async fn the_permission_to_post_without_a_call() {
    let w = world().await;
    let room = chat_room(&w, "Talk", &[w.owner, w.hana]).await;
    let (paid, plain) = (w.bot("paid", &[&room]).await, w.bot("helper", &[&room]).await);
    assert_eq!(w.mark(&paid, Some(w.hana)).await.0, 200);
    for bot in [&paid, &plain] {
        let open = json!({"botUserId": bot.id, "channelId": room, "allow": true});
        assert_eq!(w.call(Method::POST, "/bot/unprompted", &w.person(w.owner), open).await.0, 200);
    }
    let message = writes(&w, &room, w.hana, "paid").await;
    ban(&w, w.hana).await;
    assert_eq!(answer(&w, &room, &message, &paid).await.as_deref(), Some(CALLER_IS_OUT));
    assert_eq!(answer(&w, &room, &message, &plain).await, None);
}

/// Staff who write in a room without having joined it are answered, as before.
#[tokio::test]
async fn staff_who_are_not_in_the_room_are_still_answered() {
    let w = world().await;
    let room = chat_room(&w, "Talk", &[w.hana]).await;
    let plain = w.bot("helper", &[&room]).await;
    for who in [w.owner, w.admin] {
        assert_eq!(answer(&w, &room, &writes(&w, &room, who, "helper").await, &plain).await, None);
    }
}

/// A deleted account does not come back, so it is a test of its own.
#[tokio::test]
async fn an_account_that_was_switched_off_calls_nobody() {
    let w = world().await;
    let room = chat_room(&w, "Talk", &[w.hana]).await;
    let plain = w.bot("helper", &[&room]).await;
    let message = writes(&w, &room, w.hana, "helper").await;
    w.state.wdb.delete_user(w.hana).await.unwrap();
    assert!(answer(&w, &room, &message, &plain).await.is_some());
}

/// Bots marked for a member who was never in the room, such as one that posts news there,
/// go on among themselves. A ban or a timeout of that member still ends it.
#[tokio::test]
async fn the_member_who_pays_need_not_be_in_the_room() {
    let w = world().await;
    let room = chat_room(&w, "News", &[w.owner, w.milo]).await;
    ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(&room, &[], Some(SpaceMode::Ai), w.owner as i64, 1)).unwrap();
    let wide = json!({"chainDepth": 100, "floorPosts": 100, "roomPostsPerMinute": 600, "serverPostsPerMinute": 600});
    assert_eq!(w.call(Method::POST, "/admin/policies/ai_conversation_limits", &w.person(w.owner), wide).await.0, 200);
    // For its limits an AI has to see that a person is there at all.
    writes(&w, &room, w.milo, "nobody").await;
    let (paid, second) = (w.bot("paid", &[&room]).await, w.bot("second", &[&room]).await);
    for bot in [&paid, &second] {
        assert_eq!(w.mark(bot, Some(w.hana)).await.0, 200);
        let open = json!({"botUserId": bot.id, "channelId": room, "allow": true});
        assert_eq!(w.call(Method::POST, "/bot/unprompted", &w.person(w.owner), open).await.0, 200);
    }
    let posts = async |bot: &Bot, text: &str| -> String {
        let (status, sent) = w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": text})).await;
        assert_eq!(status, 200, "{sent}");
        sent["messageId"].as_str().unwrap().to_owned()
    };
    let headline = posts(&paid, "@second headline").await;
    assert_eq!(answer(&w, &room, &headline, &paid).await, None, "its own earlier post");
    assert_eq!(answer(&w, &room, &headline, &second).await, None);
    // Also without that permission for the one that answers.
    let shut = json!({"botUserId": second.id, "channelId": room, "allow": false});
    assert_eq!(w.call(Method::POST, "/bot/unprompted", &w.person(w.owner), shut).await.0, 200);
    let headline = posts(&paid, "@second one more").await;
    for out in [Out::Banned, Out::RoomBan, Out::Timeout, Out::Muted] {
        put(&w, &room, w.hana, out, true).await;
        assert_eq!(answer(&w, &room, &headline, &second).await.as_deref(), Some(CALLER_IS_OUT), "{out:?}");
        put(&w, &room, w.hana, out, false).await;
    }
    assert_eq!(answer(&w, &room, &headline, &second).await, None);
}
