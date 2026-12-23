//! The server's word filters meet a bot's chat post as they meet a member's.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use axum::http::Method;
use guardrail_world::{world, Bot, World};
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

async fn rule(w: &World, action: &str) {
    let rule = json!({"id": "r1", "enabled": true, "name": "No turnips", "pattern": "BADWORD", "match": "contains", "caseSensitive": false, "action": action, "timeoutMinutes": 10, "reason": "Say it kindly"});
    let (status, saved) = w.call(Method::PUT, "/server-center/safety", &w.person(w.owner), json!({"enabled": true, "rules": [rule]})).await;
    assert_eq!(status, 200, "{saved}");
}

/// Milo calls the bot, and it answers with these words.
async fn answer(w: &World, room: &str, bot: &Bot, words: &str) -> (u16, Value) {
    let call = w.state.wdb.send_message(room, w.milo, "@helper what now?", false, &[]).await.unwrap();
    w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": words, "replyTo": call})).await
}

async fn bot_messages(w: &World, room: &str, bot: &Bot) -> usize {
    w.state.wdb.list_messages_typed(room, 100).await.unwrap().iter().filter(|m| m.author_user_id == bot.id).count()
}

#[tokio::test]
async fn bot_post_word_filter_delete_and_warn_refuse_the_post() {
    let w = world().await;
    let room = w.room("Chat", ChannelKind::Text, &[w.owner, w.milo]).await;
    let bot = w.bot("helper", &[&room]).await;
    for (action, words) in [("delete", "Message blocked by server safety rule: No turnips"), ("warn", "Say it kindly")] {
        rule(&w, action).await;
        let (status, why) = answer(&w, &room, &bot, "badword ok").await;
        assert_eq!((status, bot_messages(&w, &room, &bot).await), (403, 0));
        assert!(why.to_string().contains(words), "{why}");
        assert!(w.log(bot.id).await.last().unwrap()["reason"].as_str().unwrap().contains(words));
        assert!(w.state.get_blacklist().await.unwrap().is_channel_banned(&room, bot.id as i64).await.is_none());
    }
    assert_eq!(answer(&w, &room, &bot, "A kind word").await.0, 200);
}

#[tokio::test]
async fn bot_post_word_filter_timeout_and_ban_hold_for_the_bot() {
    let w = world().await;
    let room = w.room("Chat", ChannelKind::Text, &[w.owner, w.milo]).await;
    let bot = w.bot("helper", &[&room]).await;
    let list = w.state.get_blacklist().await.unwrap();
    rule(&w, "timeout").await;
    let (status, why) = answer(&w, &room, &bot, "BADWORD ok").await;
    assert!(status == 403 && why.to_string().contains("Timed out for 10 minute(s)"), "{why}");
    let until = list.is_channel_timed_out(&room, bot.id as i64).await.unwrap().expires_at.unwrap();
    assert!(until <= chrono::Utc::now().timestamp() as u64 + 600);
    let (status, why) = answer(&w, &room, &bot, "A kind word").await;
    assert!(status == 403 && why.to_string().contains("Bot is timed out"), "{why}");
    assert_eq!(bot_messages(&w, &room, &bot).await, 0);
    // Staff end it as they do for a person.
    let (status, ended) = w.call(Method::POST, &format!("/server-center/members/{}/timeouts/lift", bot.id), &w.person(w.moderator), json!({"reason": "It was a quote"})).await;
    assert_eq!(status, 200, "{ended}");
    assert_eq!(answer(&w, &room, &bot, "A kind word").await.0, 200);
    rule(&w, "ban").await;
    let (status, why) = answer(&w, &room, &bot, "BADWORD ok").await;
    assert!(status == 403 && why.to_string().contains("Banned from this channel: Say it kindly"), "{why}");
    assert_eq!(list.is_channel_banned(&room, bot.id as i64).await.unwrap().expires_at, None);
    assert_eq!(answer(&w, &room, &bot, "A kind word").await.0, 403);
}

#[tokio::test]
async fn bot_post_word_filter_flag_stores_the_post_and_opens_a_report() {
    let w = world().await;
    let room = w.room("Chat", ChannelKind::Text, &[w.owner, w.milo]).await;
    let bot = w.bot("helper", &[&room]).await;
    rule(&w, "flag").await;
    let (status, sent) = answer(&w, &room, &bot, "BADWORD ok").await;
    assert_eq!((status, bot_messages(&w, &room, &bot).await), (200, 1), "{sent}");
    let reports = w.call(Method::GET, "/server-center/reports", &w.person(w.owner), json!({})).await.1;
    let found = reports["reports"].as_array().unwrap().iter().find(|report| report["source"] == "safety_flag").unwrap();
    assert_eq!((found["authorUserId"].as_u64(), &found["messageId"]), (Some(bot.id), &sent["messageId"]));
}

/// A private chat the server can read is checked only when the owner switched
/// that on; one that waits for encryption is never looked at.
#[tokio::test]
async fn bot_post_word_filter_skips_pending_rooms() {
    let w = world().await;
    let bot = w.bot("helper", &[]).await;
    let list = w.state.get_blacklist().await.unwrap();
    rule(&w, "timeout").await;
    let group = |name: &'static str| {
        let (state, people) = (w.state.clone(), [w.milo, w.hana, bot.id]);
        async move { state.wdb.create_group(name, "g", people[0], &people).await.unwrap() }
    };
    group("group-readable").await;
    group("group-pending").await;
    assert_eq!(answer(&w, "group-readable", &bot, "BADWORD ok").await.0, 200, "private chats are left alone");
    let privacy = json!({"defaultRetention": "forever", "privateContentAutomation": true, "analyticsMode": "off", "externalProcessing": "none", "reportEvidencePreservation": "explicit_report"});
    let (status, saved) = w.call(Method::PUT, "/server-center/privacy", &w.person(w.owner), privacy).await;
    assert_eq!(status, 200, "{saved}");
    assert_eq!(answer(&w, "group-readable", &bot, "BADWORD ok").await.0, 403);
    assert!(list.is_channel_timed_out("group-readable", bot.id as i64).await.is_some());
    let pending = json!({"devices": [], "rooms": {}, "newRoomPolicies": {"group-pending": {"mode": "pending_encryption", "createdAt": "2026-12-22T00:00:00Z", "chosenByUserId": null}}});
    std::fs::write(w.file("e2ee_state.json"), pending.to_string()).unwrap();
    let (status, why) = answer(&w, "group-pending", &bot, "BADWORD ok").await;
    assert_eq!(status, 400, "{why}");
    assert!(!why.to_string().contains("Timed out"), "{why}");
    assert!(list.is_channel_timed_out("group-pending", bot.id as i64).await.is_none());
}
