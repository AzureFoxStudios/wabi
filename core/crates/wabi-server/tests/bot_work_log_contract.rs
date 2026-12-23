//! The owner's bot log has a line for every forum, wiki and card write of a bot: ids, and no text.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use std::time::Duration;

use axum::http::Method;
use guardrail_world::world;
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

#[tokio::test]
async fn bot_forum_wiki_and_card_writes_are_logged_with_ids_only() {
    let w = world().await;
    let forum = w.room("Forum", ChannelKind::Forum, &[w.owner]).await;
    let bot = w.bot("ai", &[&forum, &w.project]).await;
    let owner = w.person(w.owner);
    let good = async |method: Method, path: String, who: &str, body: Value| {
        let (status, answer) = w.call(method, &path, who, body).await;
        assert_eq!(status, 200, "{path} {answer}");
        answer
    };
    let text = |of: &Value, key: &str| of[key].as_str().unwrap().to_owned();
    let threads = format!("/forum/{forum}/threads");
    let thread = text(&good(Method::POST, threads.clone(), &bot.key, json!({"title": "SECRET-A", "body": "SECRET-B"})).await, "post_id");
    let posts = format!("{threads}/{thread}/posts");
    let answer = text(&good(Method::POST, posts.clone(), &owner, json!({"body": "SECRET-C"})).await, "post_id");
    let post = text(&good(Method::POST, posts.clone(), &bot.key, json!({"body": "SECRET-D"})).await, "post_id");
    good(Method::PUT, format!("{posts}/{post}"), &bot.key, json!({"body": "SECRET-E"})).await;
    good(Method::DELETE, format!("{posts}/{post}"), &bot.key, json!({})).await;
    good(Method::POST, format!("{posts}/{answer}/solution"), &bot.key, json!({})).await;
    good(Method::POST, format!("{posts}/{answer}/vote"), &bot.key, json!({"direction": "up"})).await;
    let pages = format!("/wiki/{}/pages", w.project);
    let page = good(Method::POST, pages.clone(), &bot.key, json!({"title": "SECRET-F", "body": "SECRET-G"})).await;
    let page_id = text(&page, "pageId");
    let page = good(Method::PUT, format!("{pages}/{page_id}"), &bot.key, json!({"expectedUpdatedAtMicros": page["updatedAtMicros"], "title": "SECRET-H", "body": "SECRET-I"})).await;
    good(Method::DELETE, format!("{pages}/{page_id}?expectedUpdatedAtMicros={}", page["updatedAtMicros"]), &bot.key, json!({})).await;
    let cards = format!("/projects/{}/tasks", w.project);
    let new = |title: &str| json!({"operationId": uuid::Uuid::new_v4(), "title": title, "status": "todo", "priority": "low"});
    let card = text(&good(Method::POST, cards.clone(), &bot.key, new("SECRET-J")).await, "taskId");
    let free = text(&good(Method::POST, cards.clone(), &owner, new("SECRET-K")).await, "taskId");
    good(Method::PUT, format!("{cards}/{card}"), &bot.key, json!({"expectedRevision": 1, "title": "SECRET-L", "status": "todo", "priority": "low"})).await;
    good(Method::POST, format!("{cards}/{free}/claim"), &bot.key, json!({"expectedRevision": 1})).await;

    let lines = w.log(bot.id).await;
    let found: Vec<_> = lines.iter().map(|line| ["event", "channelId", "targetKind", "targetId"].map(|key| line[key].as_str().unwrap_or("-").to_owned())).collect();
    let line = |event: &str, room: &str, kind: &str, id: &str| [event, room, kind, id].map(str::to_owned);
    let project = &w.project;
    assert_eq!(found, [
        line("forum_thread_created", &forum, "forum_post", &thread),
        line("forum_post_created", &forum, "forum_post", &post),
        line("forum_post_edited", &forum, "forum_post", &post),
        line("forum_post_deleted", &forum, "forum_post", &post),
        line("forum_solution_marked", &forum, "forum_post", &answer),
        line("forum_post_voted", &forum, "forum_post", &answer),
        line("wiki_page_created", project, "wiki_page", &page_id),
        line("wiki_page_edited", project, "wiki_page", &page_id),
        line("wiki_page_deleted", project, "wiki_page", &page_id),
        line("card_created", project, "card", &card),
        line("card_edited", project, "card", &card),
        line("card_claimed", project, "card", &free),
    ]);
    let file = std::fs::read_to_string(w.file("bot_audit.jsonl")).unwrap();
    assert!(!file.contains("SECRET"), "{file}");
    assert_eq!(file.lines().count(), 12, "people's writes leave no line");
}

/// In a DM or group the switch of that chat already leaves a line, and the
/// owner is not told which chat it was.
#[tokio::test]
async fn a_write_in_a_private_chat_has_one_line_and_names_no_chat() {
    let w = world().await;
    let bot = w.bot("ai", &[]).await;
    let group = "group-secret";
    w.state.wdb.create_group(group, "g", w.hana, &[w.hana, w.milo, bot.id]).await.unwrap();
    assert_eq!(w.call(Method::PUT, &format!("/conversation-bot-workspace/{group}"), &w.person(w.hana), json!({"allowed": true})).await.0, 200);
    w.limits(10, 1).await;
    let pages = format!("/wiki/{group}/pages");
    assert_eq!(w.call(Method::POST, &pages, &bot.key, json!({"title": "P", "body": "B"})).await.0, 200);
    assert_eq!(w.call(Method::POST, &pages, &bot.key, json!({"title": "P", "body": "B"})).await.0, 429);
    let lines = w.log(bot.id).await;
    let events: Vec<_> = lines.iter().map(|line| line["event"].as_str().unwrap()).collect();
    assert_eq!(events, ["workspace_write", "write_refused"], "what the limit stopped is not a write");
    assert!(lines.iter().all(|line| line["privateChat"] == true && !line.to_string().contains(group)), "{lines:?}");
}

/// While the log is busy, a bot's write holds up nobody; and a caller who hangs
/// up does not get out of the log.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn log_writes_happen_after_the_locks_are_given_back() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let busy = w.state.bot_policy.hold_audit_lock_for_tests().await;
    let (app, path, key) = (w.app.clone(), format!("/wiki/{}/pages", w.project), bot.key.clone());
    let write = tokio::spawn(async move { guardrail_world::call(app, Method::POST, &path, &key, None, json!({"title": "P", "body": "B"})).await });
    tokio::time::timeout(Duration::from_secs(5), async {
        while w.state.wdb.list_wiki_pages(&w.project).await.unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }).await.expect("the page was never written");
    drop(tokio::time::timeout(Duration::from_secs(2), w.state.membership_gate.write()).await.expect("the write still holds the gate"));
    tokio::time::timeout(Duration::from_secs(2), w.state.bot_registry.rotate(bot.id)).await.expect("the write still holds the key").unwrap();
    assert!(!write.is_finished());
    write.abort();
    assert!(write.await.unwrap_err().is_cancelled());
    drop(busy);
    tokio::time::timeout(Duration::from_secs(5), async {
        while w.log(bot.id).await.is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("the line was lost with the caller");
    assert_eq!(w.log(bot.id).await[0]["event"], "wiki_page_created");
}

/// A log that cannot be written changes nothing for the bot.
#[tokio::test]
async fn a_broken_log_fails_no_write() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    std::fs::create_dir(w.file("bot_audit.jsonl")).unwrap();
    assert_eq!(w.call(Method::POST, &format!("/wiki/{}/pages", w.project), &bot.key, json!({"title": "P", "body": "B"})).await.0, 200);
}

#[tokio::test]
async fn every_new_bot_has_a_line() {
    let w = world().await;
    let (status, made) = w.proven(Method::POST, "/bot/create", json!({"username": "newcomer"})).await;
    assert_eq!(status, 200, "{made}");
    let lines = w.log(made["botUserId"].as_u64().unwrap()).await;
    assert_eq!(lines.len(), 1);
    assert_eq!((&lines[0]["event"], &lines[0]["actorUserId"]), (&json!("created"), &json!(w.owner)));
    let hermes = wabi_server::api::bots::ensure_hermes_bot(&w.state).await.unwrap();
    wabi_server::api::bots::ensure_hermes_bot(&w.state).await.unwrap();
    let lines = w.log(hermes.trim_start_matches("user-").parse().unwrap()).await;
    assert_eq!(lines.len(), 1);
    assert!(lines[0]["event"] == "created" && lines[0].get("actorUserId").is_none());
    let connect = json!({"channelId": w.project, "app": "other", "origin": "https://wabi.example"});
    let (status, made) = w.proven(Method::POST, "/ai-connections", connect).await;
    assert_eq!(status, 200, "{made}");
    let events: Vec<_> = w.log(made["botUserId"].as_u64().unwrap()).await.iter().map(|line| line["event"].clone()).collect();
    assert_eq!(events, ["created", "channel_granted"]);
}

#[tokio::test]
async fn the_owner_alone_lists_the_bots_and_sees_which_are_switched_off() {
    let w = world().await;
    let (on, off) = (w.bot("awake", &[]).await, w.bot("asleep", &[]).await);
    let list = async |who: &str| w.call(Method::GET, "/bot/list", who, json!(null)).await;
    let off_now = |answer: &Value, id: u64| {
        let bots = answer["bots"].as_array().unwrap();
        bots.iter().find(|bot| bot["botUserId"] == id).unwrap()["switchedOff"].as_bool().unwrap()
    };
    let (status, answer) = list(&w.person(w.owner)).await;
    assert_eq!(status, 200);
    assert!(!off_now(&answer, on.id) && !off_now(&answer, off.id));
    assert_eq!(w.proven(Method::POST, "/bot/disable", json!({"botUserId": off.id})).await.0, 200);
    let (_, answer) = list(&w.person(w.owner)).await;
    assert!(!off_now(&answer, on.id) && off_now(&answer, off.id));
    assert!(!answer.to_string().contains(&on.key), "never a key");
    for who in [w.person(w.admin), w.person(w.hana), on.key.clone()] {
        assert_eq!(list(&who).await.0, 403);
    }
}
