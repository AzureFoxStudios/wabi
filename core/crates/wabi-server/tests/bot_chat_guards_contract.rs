//! The server's word filters stop a bot's chat post as they stop a member's, and never shut the bot out.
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

/// Anybody can get a bot to repeat a word. So that never shuts it out: staff hear of it.
#[tokio::test]
async fn bot_post_word_filter_never_times_out_or_bans_a_bot_and_opens_a_report() {
    let w = world().await;
    let room = w.room("Chat", ChannelKind::Text, &[w.owner, w.milo]).await;
    let (bot, other) = (w.bot("helper", &[&room]).await, w.bot("other", &[&room]).await);
    let list = w.state.get_blacklist().await.unwrap();
    let reports = || async {
        let all = w.call(Method::GET, "/server-center/reports", &w.person(w.owner), json!({})).await.1;
        all["reports"].as_array().unwrap().clone()
    };
    for (n, action) in ["timeout", "ban", "warn", "delete"].into_iter().enumerate() {
        rule(&w, action).await;
        let (status, why) = answer(&w, &room, &bot, "BADWORD ok").await;
        assert_eq!((status, bot_messages(&w, &room, &bot).await), (403, n), "{why}");
        assert!(list.is_channel_banned(&room, bot.id as i64).await.is_none() && list.is_channel_timed_out(&room, bot.id as i64).await.is_none(), "{action}: {why}");
        assert!(["Say it kindly", "Message blocked by server safety rule: No turnips"].contains(&why["error"].as_str().unwrap()), "{why}");
        assert_eq!(answer(&w, &room, &bot, "A kind word").await.0, 200, "{action}");
        // One open report, however often it tries.
        answer(&w, &room, &bot, "BADWORD again").await;
        let open = reports().await;
        assert_eq!(open.len(), 1, "{open:?}");
        assert_eq!((&open[0]["source"], open[0]["authorUserId"].as_u64(), &open[0]["authorUsername"]), (&json!("safety_flag"), Some(bot.id), &json!("helper")));
        assert_eq!((&open[0]["channelId"], &open[0]["messageId"], &open[0]["messageSnapshot"]), (&json!(room), &json!(""), &json!("")));
        assert!(open[0]["comment"].as_str().unwrap().contains("refused"), "{open:?}");
    }
    // Another bot is another matter, and so is what happens after staff closed the report.
    let call = w.state.wdb.send_message(&room, w.milo, "@other what now?", false, &[]).await.unwrap();
    let body = json!({"channel_id": room, "content": "badword", "replyTo": call});
    assert_eq!(w.call(Method::POST, "/bot/send-message", &other.key, body).await.0, 403);
    let first = reports().await.iter().find(|report| report["authorUserId"] == bot.id).unwrap()["id"].as_str().unwrap().to_owned();
    let (status, closed) = w.call(Method::PUT, &format!("/server-center/reports/{first}/status"), &w.person(w.owner), json!({"status": "resolved"})).await;
    assert_eq!(status, 200, "{closed}");
    answer(&w, &room, &bot, "BADWORD ok").await;
    assert_eq!(reports().await.len(), 3);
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
    assert!(list.is_channel_timed_out("group-readable", bot.id as i64).await.is_none());
    let pending = json!({"devices": [], "rooms": {}, "newRoomPolicies": {"group-pending": {"mode": "pending_encryption", "createdAt": "2026-12-22T00:00:00Z", "chosenByUserId": null}}});
    std::fs::write(w.file("e2ee_state.json"), pending.to_string()).unwrap();
    let (status, why) = answer(&w, "group-pending", &bot, "BADWORD ok").await;
    assert_eq!(status, 400, "{why}");
    assert!(!why.to_string().contains("Say it kindly"), "{why}");
    assert!(list.is_channel_timed_out("group-pending", bot.id as i64).await.is_none());
}

/// In a group a bot's write holds the bot's key and then waits for the lock that says how long
/// messages are kept. A bot's chat post takes that lock first, so it must not wait for its key
/// behind it: with a key being renewed in between, nobody could send a message any more.
#[tokio::test(flavor = "multi_thread")]
async fn two_bots_and_a_new_key_do_not_stop_everybodys_messages() {
    use std::time::Duration;
    let w = std::sync::Arc::new(world().await);
    let room = w.room("Chat", ChannelKind::Text, &[w.owner, w.milo]).await;
    let (helper, writer, third) = (w.bot("helper", &[&room]).await, w.bot("writer", &[]).await, w.bot("third", &[]).await);
    let group = w.room("group", ChannelKind::GroupDm, &[w.owner, w.milo, writer.id]).await;
    let (status, answer) = w.call(Method::PUT, &format!("/conversation-bot-workspace/{group}"), &w.person(w.owner), json!({"allowed": true})).await;
    assert_eq!(status, 200, "{answer}");
    let call = w.state.wdb.send_message(&room, w.milo, "@helper what now?", false, &[]).await.unwrap();

    let send = |path: String, key: String, body: Value| {
        let w = w.clone();
        tokio::spawn(async move { w.call(Method::POST, &path, &key, body).await })
    };
    let kept = w.state.retention_policy_lock.write().await;
    let post = send("/bot/send-message".into(), helper.key.clone(), json!({"channel_id": room, "content": "soup", "replyTo": call}));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let thread = send(format!("/forum/{group}/threads"), writer.key.clone(), json!({"title": "t", "body": "b"}));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let state = w.state.clone();
    let renewed = tokio::spawn(async move { state.bot_registry.rotate(third.id).await.unwrap() });
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(kept);
    let done = tokio::time::timeout(Duration::from_secs(5), async { (post.await.unwrap(), thread.await.unwrap(), renewed.await.unwrap()) }).await;
    let (post, thread, renewed) = done.expect("the two bots and the new key wait for each other");
    assert_eq!((post.0, thread.0), (200, 200), "{} {}", post.1, thread.1);
    assert!(renewed.is_some());
}

/// A bot's post waits behind the other messages of its room, and staff do not: whoever
/// stopped the bot meanwhile sees no post of it any more.
#[tokio::test]
async fn a_post_that_waited_is_refused_once_the_bot_was_stopped() {
    use std::time::Duration;
    let w = std::sync::Arc::new(world().await);
    let room = w.room("Chat", ChannelKind::Text, &[w.owner, w.milo]).await;
    let bot = w.bot("helper", &[&room]).await;
    let list = w.state.get_blacklist().await.unwrap();
    let soon = (chrono::Utc::now().timestamp() + 600) as u64;
    for (until, why) in [(Some(soon), "timed out"), (None, "Banned")] {
        let call = w.state.wdb.send_message(&room, w.milo, "@helper what now?", false, &[]).await.unwrap();
        let held = wabi_server::channel_access::publication_gate(&w.state, &room).write().await;
        let (world, key, body) = (w.clone(), bot.key.clone(), json!({"channel_id": room, "content": "soup", "replyTo": call}));
        let post = tokio::spawn(async move { world.call(Method::POST, "/bot/send-message", &key, body).await });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!post.is_finished(), "the post was not held up");
        list.restrict_channel_by_rule(&room, bot.id as i64, "enough", until).await.unwrap();
        drop(held);
        let (status, answer) = tokio::time::timeout(Duration::from_secs(5), post).await.expect("the post never ended").unwrap();
        assert_eq!((status, bot_messages(&w, &room, &bot).await), (403, 0), "{answer}");
        assert!(answer.to_string().contains(why), "{answer}");
        let line = w.log(bot.id).await.pop().unwrap();
        assert_eq!(line["event"], "post_refused", "{line}");
        list.remove_channel_timeouts(bot.id as i64, &[room.clone()]).await.unwrap();
    }
}
