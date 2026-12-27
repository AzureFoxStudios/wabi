//! How much AI accounts write in forums, wikis and on cards, and that people are never held to it.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use axum::http::Method;
use guardrail_world::{call, world, Bot, World};
use serde_json::{json, Value};
use wabi_server::bot_surface_limits::{current, Limits};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const WAIT: &str = "Waiting for a person to write here";
const LIMIT: &str = "write limit in this room";
const KEY: &str = "/admin/policies/bot_surface_limits";

async fn thread(w: &World, forum: &str, who: &str) -> (u16, Value) {
    w.call(Method::POST, &format!("/forum/{forum}/threads"), who, json!({"title": "T", "body": "Words"})).await
}
async fn post(w: &World, forum: &str, thread: &str, who: &str) -> (u16, Value) {
    w.call(Method::POST, &format!("/forum/{forum}/threads/{thread}/posts"), who, json!({"body": "Words"})).await
}
async fn posts(w: &World, forum: &str, thread: &str) -> usize {
    w.state.wdb.list_forum_posts(forum, thread).await.unwrap().len()
}
async fn page(w: &World, room: &str, who: &str) -> (u16, Value) {
    w.call(Method::POST, &format!("/wiki/{room}/pages"), who, json!({"title": "P", "body": "Words"})).await
}
async fn card(w: &World, room: &str, who: &str) -> (u16, Value) {
    let body = json!({"operationId": uuid::Uuid::new_v4(), "title": "C", "status": "todo", "priority": "medium"});
    w.call(Method::POST, &format!("/projects/{room}/tasks"), who, body).await
}
fn id(answer: &Value) -> String {
    answer["post_id"].as_str().unwrap_or_else(|| panic!("{answer}")).to_owned()
}

#[tokio::test]
async fn only_the_owner_sets_the_two_numbers() {
    let w = world().await;
    let dir = w.state.config.data_dir.clone();
    assert_eq!(current(&dir).await, Limits::DEFAULT);
    let usual = json!({"forumWaitAfter": 10, "writesPerMinutePerRoom": 20});
    for who in [w.owner, w.admin] {
        assert_eq!(w.call(Method::GET, KEY, &w.person(who), json!({})).await.1["config"], usual);
    }
    let bot = w.bot("ai", &[&w.project]).await;
    let good = json!({"forumWaitAfter": 5, "writesPerMinutePerRoom": 30});
    for who in [w.person(w.admin), w.person(w.moderator), w.person(w.milo), bot.key] {
        let status = w.call(Method::POST, KEY, &who, good.clone()).await.0;
        assert!([401, 403].contains(&status), "{status}");
    }
    assert!(!w.file("admin_policies.json").exists());
    assert_eq!(w.call(Method::POST, KEY, &w.person(w.owner), good).await.0, 200);
    assert_eq!(current(&dir).await, Limits { forum_wait_after: 5, writes_per_minute_per_room: 30 });
    let before = std::fs::read(w.file("admin_policies.json")).unwrap();
    for bad in [json!({"forumWaitAfter": 0, "writesPerMinutePerRoom": 5}), json!({"forumWaitAfter": 101, "writesPerMinutePerRoom": 5}), json!({"forumWaitAfter": 5, "writesPerMinutePerRoom": 601}),
        json!({"forumWaitAfter": "5", "writesPerMinutePerRoom": 5}), json!({"forumWaitAfter": 5}), json!({"forumWaitAfter": 5, "writesPerMinutePerRoom": 5, "more": 1})] {
        assert_eq!(w.call(Method::POST, KEY, &w.person(w.owner), bad.clone()).await.0, 400, "{bad}");
    }
    assert_eq!(std::fs::read(w.file("admin_policies.json")).unwrap(), before);
    for damaged in ["not json", "[]", r#"{"bot_surface_limits":"x"}"#, r#"{"bot_surface_limits":{"forumWaitAfter":5}}"#] {
        std::fs::write(w.file("admin_policies.json"), damaged).unwrap();
        assert_eq!(current(&dir).await, Limits::STRICT, "{damaged}");
    }
    std::fs::remove_file(w.file("admin_policies.json")).unwrap();
    std::fs::create_dir(w.file("admin_policies.json")).unwrap();
    assert_eq!(current(&dir).await, Limits::STRICT);
}

#[tokio::test]
async fn two_ai_accounts_wait_for_a_person_in_a_forum() {
    let w = world().await;
    let forum = w.room("Forum", ChannelKind::Forum, &[w.owner, w.milo]).await;
    let (a, b) = (w.bot("a", &[&forum]).await, w.bot("b", &[&forum]).await);
    let guest = w.guest("Guest_z", &forum).await;
    let milo = w.person(w.milo);
    w.limits(3, 600).await;
    let t = id(&thread(&w, &forum, &milo).await.1);
    for bot in [&a, &b] {
        assert_eq!(post(&w, &forum, &t, &bot.key).await.0, 200);
    }
    let last = id(&post(&w, &forum, &t, &a.key).await.1);
    for bot in [&a, &b] {
        let (status, why) = post(&w, &forum, &t, &bot.key).await;
        assert_eq!((status, posts(&w, &forum, &t).await), (403, 4));
        assert!(why["error"].as_str().unwrap().starts_with(WAIT), "{why}");
    }
    // Making room by deleting, a guest, and a restart end no wait.
    assert_eq!(w.call(Method::DELETE, &format!("/forum/{forum}/threads/{t}/posts/{last}"), &a.key, json!({})).await.0, 200);
    assert_eq!(post(&w, &forum, &t, &b.key).await.0, 403);
    w.state.wdb.create_forum_post(&forum, &t, "Hello", guest, None).await.unwrap();
    assert_eq!(post(&w, &forum, &t, &b.key).await.0, 403);
    let w = w.restart().await;
    assert_eq!(post(&w, &forum, &t, &b.key).await.0, 403);
    // Another thread has its own row. A person ends the wait and is never held up.
    let other = id(&thread(&w, &forum, &milo).await.1);
    assert_eq!(post(&w, &forum, &other, &b.key).await.0, 200);
    let mut own = String::new();
    for _ in 0..12 {
        own = id(&post(&w, &forum, &t, &milo).await.1);
    }
    // Taking the last word back does not start the wait again.
    w.call(Method::DELETE, &format!("/forum/{forum}/threads/{t}/posts/{own}"), &milo, json!({})).await;
    for _ in 0..3 {
        assert_eq!(post(&w, &forum, &t, &b.key).await.0, 200);
    }
    assert_eq!(post(&w, &forum, &t, &a.key).await.0, 403);

    // New threads count together, for the room.
    w.limits(2, 600).await;
    for bot in [&a, &b] {
        assert_eq!(thread(&w, &forum, &bot.key).await.0, 200);
    }
    let (status, why) = thread(&w, &forum, &a.key).await;
    assert_eq!(status, 403);
    assert!(why["error"].as_str().unwrap().starts_with(WAIT), "{why}");
    assert_eq!(thread(&w, &forum, &milo).await.0, 200);
    assert_eq!(thread(&w, &forum, &a.key).await.0, 200);

    let lines = w.log(a.id).await;
    let refused = lines.iter().find(|line| line["event"] == "write_refused").unwrap();
    assert_eq!((refused["reason"].as_str(), refused["channelId"].as_str()), (Some("waiting_for_a_person"), Some(forum.as_str())));

    let quiet = w.room("Quiet", ChannelKind::Forum, &[w.milo]).await;
    let c = w.bot("c", &[&quiet]).await;
    // A file that cannot be read at all also pauses every bot; a damaged value is met here.
    std::fs::write(w.file("admin_policies.json"), r#"{"bot_surface_limits":7}"#).unwrap();
    let t = id(&thread(&w, &quiet, &milo).await.1);
    assert_eq!(post(&w, &quiet, &t, &c.key).await.0, 200);
    let (status, why) = post(&w, &quiet, &t, &c.key).await;
    assert!(status == 403 && why["error"].as_str().unwrap().starts_with(WAIT), "{why}");
}

/// Exactly so many of a crowd of posts at once get in.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn many_requests_at_once_get_no_more_than_the_limits() {
    let w = world().await;
    let forum = w.room("Forum", ChannelKind::Forum, &[w.milo]).await;
    let bots = [w.bot("a", &[&forum, &w.project]).await, w.bot("b", &[&forum, &w.project]).await, w.bot("c", &[&forum, &w.project]).await];
    let milo = w.person(w.milo);
    w.limits(4, 600).await;
    let t = id(&thread(&w, &forum, &milo).await.1);
    let crowd = |path: String, body: Value, each: usize| {
        let sent: Vec<_> = (0..each * bots.len()).map(|n| {
            let (app, path, key, mut body) = (w.app.clone(), path.clone(), bots[n % bots.len()].key.clone(), body.clone());
            body["operationId"] = json!(uuid::Uuid::new_v4());
            tokio::spawn(async move { call(app, Method::POST, &path, &key, None, body).await.0 })
        }).collect();
        async move {
            let mut good = 0;
            for one in sent {
                good += usize::from(one.await.unwrap() == 200);
            }
            good
        }
    };
    let words = json!({"title": "T", "body": "Words"});
    assert_eq!(crowd(format!("/forum/{forum}/threads/{t}/posts"), words.clone(), 6).await, 4);
    assert_eq!(crowd(format!("/forum/{forum}/threads"), words, 6).await, 4);
    w.limits(100, 5).await;
    let made = crowd(format!("/projects/{}/tasks", w.project), json!({"title": "C", "status": "todo", "priority": "low"}), 9).await;
    assert_eq!((made, w.state.wdb.list_project_tasks(&w.project).unwrap().len()), (15, 15), "five for each of three");
}

#[tokio::test]
async fn ai_room_write_budget_refuses_the_extra_write() {
    let w = world().await;
    let (a, b) = (w.bot("a", &[&w.project, &w.other]).await, w.bot("b", &[&w.project]).await);
    let forum = w.room("Forum", ChannelKind::Forum, &[w.owner]).await;
    w.join(&forum, a.id).await;
    w.limits(100, 3).await;
    let made = page(&w, &w.project, &a.key).await.1;
    assert_eq!(page(&w, &w.project, &a.key).await.0, 200);
    let mine = card(&w, &w.project, &a.key).await.1;
    // Every kind of write is refused now, and changes nothing.
    let (task, wiki) = (mine["taskId"].as_str().unwrap(), made["pageId"].as_str().unwrap());
    let edit = json!({"expectedRevision": 1, "title": "New", "status": "done", "priority": "low"});
    let text = json!({"expectedUpdatedAtMicros": made["updatedAtMicros"], "title": "New", "body": "New"});
    let tries = [
        (Method::PUT, format!("/projects/{}/tasks/{task}", w.project), edit),
        (Method::POST, format!("/projects/{}/tasks/{task}/claim", w.project), json!({"expectedRevision": 1})),
        (Method::PUT, format!("/wiki/{}/pages/{wiki}", w.project), text),
        (Method::DELETE, format!("/wiki/{}/pages/{wiki}?expectedUpdatedAtMicros={}", w.project, made["updatedAtMicros"]), json!({})),
    ];
    for (method, path, body) in tries {
        let (status, why) = w.call(method, &path, &a.key, body).await;
        assert_eq!(status, 429, "{path} {why}");
        assert!(why["error"].as_str().unwrap().contains(LIMIT), "{why}");
    }
    assert_eq!(page(&w, &w.project, &a.key).await.0, 429);
    assert_eq!(card(&w, &w.project, &a.key).await.0, 429);
    assert_eq!(w.state.wdb.get_project_task(&w.project, task).unwrap().unwrap().revision, 1);
    assert_eq!(w.state.wdb.list_wiki_pages(&w.project).await.unwrap().len(), 2);
    // Another room, another AI and people have their own.
    assert_eq!(page(&w, &w.other, &a.key).await.0, 200);
    for _ in 0..3 {
        assert_eq!(page(&w, &w.project, &b.key).await.0, 200);
    }
    for _ in 0..10 {
        assert_eq!(page(&w, &w.project, &w.person(w.owner)).await.0, 200);
    }
    // In a forum too, for writing, changing and removing.
    let t = id(&thread(&w, &forum, &a.key).await.1);
    let reply = id(&post(&w, &forum, &t, &a.key).await.1);
    let at = format!("/forum/{forum}/threads/{t}/posts/{reply}");
    assert_eq!(w.call(Method::PUT, &at, &a.key, json!({"body": "New"})).await.0, 200);
    let answer = id(&post(&w, &forum, &t, &w.person(w.owner)).await.1);
    assert_eq!(w.call(Method::PUT, &at, &a.key, json!({"body": "Newer"})).await.0, 429);
    assert_eq!(w.call(Method::DELETE, &at, &a.key, json!({})).await.0, 429);
    assert_eq!(w.call(Method::POST, &format!("/forum/{forum}/threads/{t}/posts/{answer}/solution"), &a.key, json!({})).await.0, 429);
    assert_eq!(post(&w, &forum, &t, &a.key).await.0, 429);
    assert_eq!(thread(&w, &forum, &a.key).await.0, 429);
    // A new key for the same AI is the same AI.
    let key = format!("Bot {}", w.state.bot_registry.rotate(a.id).await.unwrap().unwrap());
    assert_eq!(page(&w, &w.project, &key).await.0, 429);
    w.state.bot_write_budget.pass_a_minute_for_tests();
    assert_eq!(page(&w, &w.project, &key).await.0, 200);

    // Refusals get a few lines and no more, so they push nothing out of the log.
    for _ in 0..30 {
        page(&w, &w.project, &b.key).await;
    }
    let refused: Vec<_> = w.log(b.id).await.into_iter().filter(|line| line["event"] == "write_refused").collect();
    assert_eq!(refused.len(), 5);
    assert_eq!(refused[0]["reason"], "room_write_limit");
}

/// A step over the limit leaves the run as it was; the same step works later.
#[tokio::test]
async fn an_assistant_run_waits_out_the_write_limit() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    w.limits(100, 1).await;
    let run = w.asked(w.hana, &bot, json!({})).await;
    assert_eq!(w.claim(&bot, &run, None).await.0, 200);
    let task = json!({"title": "Card", "status": "todo", "priority": "medium"});
    assert_eq!(w.step(&bot, &run, "create_card", task).await.0, 200);
    let before = w.stored(&run);
    let (operation, wiki) = (uuid::Uuid::new_v4().to_string(), json!({"title": "Page", "body": "Text"}));
    let (status, why) = w.step_again(&bot, &run, &operation, "create_page", wiki.clone()).await;
    assert_eq!((status, w.stored(&run)), (429, before), "{why}");
    assert_eq!(w.step(&bot, &run, "list_cards", json!({})).await.0, 200, "reading is not limited");
    // The same account outside the run shares the room's budget.
    assert_eq!(page(&w, &w.project, &bot.key).await.0, 429);
    w.state.bot_write_budget.pass_a_minute_for_tests();
    let (status, now) = w.step_again(&bot, &run, &operation, "create_page", wiki.clone()).await;
    assert_eq!((status, now["steps"].as_array().unwrap().len()), (200, 3));
    // Sent once more it is answered from what is stored, and not counted or logged again.
    assert_eq!(w.step_again(&bot, &run, &operation, "create_page", wiki).await.0, 200);
    let lines: Vec<_> = w.log(bot.id).await.into_iter().map(|line| (line["event"].clone(), line["via"].clone(), line["targetKind"].clone())).collect();
    assert_eq!(lines, [
        (json!("card_created"), json!("project_run"), json!("card")),
        (json!("write_refused"), json!("project_run"), Value::Null),
        (json!("write_refused"), Value::Null, Value::Null),
        (json!("wiki_page_created"), json!("project_run"), json!("wiki_page")),
    ]);
}

/// Nothing hangs when keys change under a crowd of writes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn writes_never_hang_behind_a_key_change() {
    let w = world().await;
    let forum = w.room("Forum", ChannelKind::Forum, &[w.milo]).await;
    let mut bot = w.bot("ai", &[&forum, &w.project]).await;
    let t = id(&thread(&w, &forum, &w.person(w.milo)).await.1);
    for _ in 0..15 {
        let state = w.state.clone();
        let of = bot.id;
        let (key, writes) = (bot.key.clone(), async {
            tokio::join!(post(&w, &forum, &t, &bot.key), thread(&w, &forum, &bot.key), page(&w, &w.project, &bot.key), card(&w, &w.project, &bot.key), w.log(bot.id))
        });
        let _ = key;
        let change = tokio::spawn(async move { state.bot_registry.rotate(of).await.unwrap().unwrap() });
        tokio::time::timeout(std::time::Duration::from_secs(20), writes).await.expect("a write hung");
        let key = tokio::time::timeout(std::time::Duration::from_secs(20), change).await.expect("the key change hung").unwrap();
        bot = Bot { id: of, key: format!("Bot {key}") };
        w.state.bot_write_budget.pass_a_minute_for_tests();
    }
}

/// Notes, boards, albums and gallery works share the room's limit with the rest.
#[tokio::test]
async fn notes_boards_albums_and_gallery_works_count_too() {
    let w = world().await;
    let gallery = w.room("Pictures", ChannelKind::Gallery, &[w.milo]).await;
    let bot = w.bot("ai", &[&gallery]).await;
    let milo = w.person(w.milo);
    // A private chat of the bot and Milo, where he let bots write.
    let mut people = [format!("user-{}", w.milo), format!("user-{}", bot.id)];
    people.sort();
    let dm = format!("dm-{}", people.join("-"));
    w.state.wdb.create_dm_channel(&dm, "a DM", Some(&people), w.milo as i64).await.unwrap();
    assert_eq!(w.call(Method::PUT, &format!("/conversation-bot-workspace/{dm}"), &milo, json!({"allowed": true})).await.0, 200);

    let work = json!({"title": "T", "caption": "C", "attachmentUrl": "/uploads/a.png", "mimeType": "image/png", "category": "x", "isWip": false});
    let edit = json!({"title": "New", "caption": "New", "category": "x", "isWip": false});
    let comment = json!({"comment": "Nice", "xPercent": 1.0, "yPercent": 1.0});
    let item = json!({"attachmentUrl": "/uploads/a.png", "attachmentName": "a"});
    let note = |text: &str, revision: Option<u64>| {
        let mut body = json!({"content": json!({"title": "T", "text": text}).to_string()});
        if let Some(revision) = revision { body["revision"] = json!(revision); }
        body
    };
    // Something of the bot's own on every surface, made while the limit is far away.
    w.limits(100, 600).await;
    let made = |path: String, body: Value| { let (w, key) = (&w, bot.key.clone()); async move {
        let (status, answer) = w.call(Method::POST, &path, &key, body).await;
        assert_eq!(status, 200, "{path} {answer}");
        answer
    }};
    let works = format!("/gallery/{gallery}/works");
    let of_work = format!("{works}/{}", made(works.clone(), work.clone()).await["work_id"].as_str().unwrap());
    let feedback = made(format!("{of_work}/feedback"), comment.clone()).await["feedbackId"].as_str().unwrap().to_owned();
    let new_album = json!({"scopeType": "channel", "scopeId": gallery, "name": "A"});
    let album = format!("/albums/{}", made("/albums".into(), new_album.clone()).await["album"]["id"].as_str().unwrap());
    let in_album = made(format!("{album}/items"), item.clone()).await["item"]["id"].as_str().unwrap().to_owned();
    let notes = format!("/conversation-notes/{dm}");
    let of_note = format!("{notes}/{}", made(notes.clone(), note("Old", None)).await["id"].as_str().unwrap());
    let board = format!("/whiteboard/boards/channel:{gallery}/document");
    let (status, answer) = w.call(Method::PUT, &board, &bot.key, json!({"version": 0, "elements": []})).await;
    assert_eq!(status, 200, "{answer}");

    let everything = |version: u64| vec![
        (Method::POST, works.clone(), work.clone()),
        (Method::PUT, of_work.clone(), edit.clone()),
        (Method::POST, format!("{of_work}/feedback"), comment.clone()),
        (Method::DELETE, format!("{of_work}/feedback/{feedback}"), json!({})),
        (Method::DELETE, of_work.clone(), json!({})),
        (Method::POST, "/albums".into(), new_album.clone()),
        (Method::POST, format!("{album}/items"), item.clone()),
        (Method::PUT, board.clone(), json!({"version": version, "elements": []})),
        (Method::POST, notes.clone(), note("More", None)),
        (Method::PUT, of_note.clone(), note("New", Some(1))),
        (Method::DELETE, of_note.clone(), json!({"revision": 1})),
    ];
    w.limits(100, 1).await;
    let mut through = vec![];
    for (method, path, body) in everything(1) {
        w.state.bot_write_budget.pass_a_minute_for_tests();
        // The one write of this minute, in either room.
        w.call(Method::POST, &works, &bot.key, work.clone()).await;
        made_note(&w, &notes, &bot.key).await;
        let (status, why) = w.call(method.clone(), &path, &bot.key, body).await;
        if status != 429 || !why["error"].as_str().unwrap().contains(LIMIT) { through.push(format!("{method} {path}: {status} {why}")); }
    }
    assert!(through.is_empty(), "not limited:\n{}", through.join("\n"));
    assert_eq!(w.state.wdb.get_whiteboard_doc(&format!("channel:{gallery}")).await.unwrap().map(|doc| serde_json::from_str::<Value>(&doc).unwrap()["version"].clone()), Some(json!(1)));

    // The same things work a minute later, each as the first of its minute.
    for (method, path, body) in everything(1) {
        w.state.bot_write_budget.pass_a_minute_for_tests();
        let of_the_note = path == of_note && method == Method::DELETE;
        let body = if of_the_note { json!({"revision": 2}) } else { body };
        let (status, why) = w.call(method.clone(), &path, &bot.key, body).await;
        assert!((200..300).contains(&status), "{method} {path}: {status} {why}");
    }
    for path in [format!("{album}/items/{in_album}"), album.clone()] {
        w.state.bot_write_budget.pass_a_minute_for_tests();
        w.call(Method::POST, &works, &bot.key, work.clone()).await;
        assert_eq!(w.call(Method::DELETE, &path, &bot.key, json!({})).await.0, 429, "{path}");
        w.state.bot_write_budget.pass_a_minute_for_tests();
        assert_eq!(w.call(Method::DELETE, &path, &bot.key, json!({})).await.0, 204, "{path}");
    }
    // A person is never asked.
    for _ in 0..5 {
        assert_eq!(w.call(Method::POST, &works, &milo, work.clone()).await.0, 200);
        assert_eq!(w.call(Method::POST, &notes, &milo, note("Mine", None)).await.0, 200);
    }
}
async fn made_note(w: &World, notes: &str, who: &str) {
    w.call(Method::POST, notes, who, json!({"content": json!({"title": "T", "text": "First"}).to_string()})).await;
}

/// While AIs wait for a person in a thread, none of them goes on in what it wrote
/// before, but for its newest post there. It can still take something back.
#[tokio::test]
async fn an_ai_that_waits_does_not_go_on_in_its_earlier_posts() {
    let w = world().await;
    let forum = w.room("Forum", ChannelKind::Forum, &[w.milo]).await;
    let bot = w.bot("ai", &[&forum]).await;
    let milo = w.person(w.milo);
    w.limits(2, 600).await;
    let t = id(&thread(&w, &forum, &milo).await.1);
    let first = id(&post(&w, &forum, &t, &bot.key).await.1);
    let at = |post: &str| format!("/forum/{forum}/threads/{t}/posts/{post}");
    assert_eq!(w.call(Method::PUT, &at(&first), &bot.key, json!({"body": "Better"})).await.0, 200);
    let second = id(&post(&w, &forum, &t, &bot.key).await.1);
    let (status, why) = w.call(Method::PUT, &at(&first), &bot.key, json!({"body": "And another thing"})).await;
    assert_eq!(status, 403, "{why}");
    assert!(why["error"].as_str().unwrap().starts_with(WAIT), "{why}");
    assert_eq!(w.state.wdb.get_forum_post(&forum, &t, &first).await.unwrap().unwrap().body, "Better");
    assert_eq!(w.call(Method::DELETE, &at(&second), &bot.key, json!({})).await.0, 200);
    let mine = id(&post(&w, &forum, &t, &milo).await.1);
    assert_eq!(w.call(Method::PUT, &at(&first), &bot.key, json!({"body": "Now"})).await.0, 200);
    // People change their posts whenever they like.
    for _ in 0..2 {
        post(&w, &forum, &t, &bot.key).await;
    }
    // A moderator's AI still sorts people's threads, but puts no words into them.
    let given = json!({"userId": bot.id, "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": w.owner});
    w.state.wdb.ingest_event("rbac", "assign_role", &given).await.unwrap();
    let sorted = |body: &str| json!({"body": body, "tags": ["garden"], "category": "help"});
    let (status, why) = w.call(Method::PUT, &at(&t), &bot.key, sorted("Words")).await;
    assert_eq!(status, 200, "{why}");
    assert_eq!(w.call(Method::PUT, &at(&t), &bot.key, sorted("Other words")).await.0, 403);
    assert_eq!(w.call(Method::PUT, &at(&mine), &milo, json!({"body": "Edited"})).await.0, 200);
}

/// A list of what is done, kept up to date in one post, goes on while AIs wait.
#[tokio::test]
async fn an_ai_that_waits_keeps_its_newest_post_up_to_date() {
    let w = world().await;
    let forum = w.room("Forum", ChannelKind::Forum, &[w.milo]).await;
    let (a, b) = (w.bot("a", &[&forum]).await, w.bot("b", &[&forum]).await);
    w.limits(2, 600).await;
    let t = id(&thread(&w, &forum, &a.key).await.1);
    let status = id(&post(&w, &forum, &t, &b.key).await.1);
    assert_eq!(post(&w, &forum, &t, &b.key).await.0, 403);
    let at = |post: &str| format!("/forum/{forum}/threads/{t}/posts/{post}");
    for (post, bot) in [(&t, &a), (&status, &b), (&t, &a)] {
        let (code, why) = w.call(Method::PUT, &at(post), &bot.key, json!({"body": "Two of three done"})).await;
        assert_eq!(code, 200, "{why}");
    }
    assert_eq!(w.call(Method::PUT, &at(&status), &a.key, json!({"body": "Mine now"})).await.0, 403, "somebody else's");
    assert_eq!(posts(&w, &forum, &t).await, 2);
    // Each change is one of its writes.
    w.limits(2, 2).await;
    w.state.bot_write_budget.pass_a_minute_for_tests();
    for code in [200, 200, 429] {
        assert_eq!(w.call(Method::PUT, &at(&t), &a.key, json!({"body": "Done"})).await.0, code);
    }
}

/// In a forum that mostly bots write in, a member who answers in any thread is there.
#[tokio::test]
async fn a_members_reply_in_any_thread_ends_the_wait_for_new_threads() {
    let w = world().await;
    let forum = w.room("News", ChannelKind::Forum, &[w.milo]).await;
    let elsewhere = w.room("Elsewhere", ChannelKind::Forum, &[w.milo]).await;
    let bot = w.bot("news", &[&forum]).await;
    let (milo, guest) = (w.person(w.milo), w.guest("Guest_z", &forum).await);
    w.limits(2, 600).await;
    let t = id(&thread(&w, &forum, &bot.key).await.1);
    // A bot's own replies are no new threads, and end nothing.
    assert_eq!(post(&w, &forum, &t, &bot.key).await.0, 200);
    assert_eq!(thread(&w, &forum, &bot.key).await.0, 200);
    assert_eq!(thread(&w, &forum, &bot.key).await.0, 403);
    w.state.wdb.create_forum_post(&forum, &t, "Hello", guest, None).await.unwrap();
    let other = id(&thread(&w, &elsewhere, &milo).await.1);
    assert_eq!(post(&w, &elsewhere, &other, &milo).await.0, 200);
    let (status, why) = thread(&w, &forum, &bot.key).await;
    assert!(status == 403 && why["error"].as_str().unwrap().starts_with(WAIT), "{why}");
    let reply = id(&post(&w, &forum, &t, &milo).await.1);
    // Taken back, it was still said.
    assert_eq!(w.call(Method::DELETE, &format!("/forum/{forum}/threads/{t}/posts/{reply}"), &milo, json!({})).await.0, 200);
    for code in [200, 200, 403] {
        assert_eq!(thread(&w, &forum, &bot.key).await.0, code);
    }
}

/// The owner let one bot write in one room without being called. It does not wait
/// there, and its limits a minute and an hour hold.
#[tokio::test]
async fn a_bot_that_may_post_uncalled_does_not_wait_in_that_forum() {
    let w = world().await;
    let forum = w.room("News", ChannelKind::Forum, &[w.milo]).await;
    let other = w.room("Other", ChannelKind::Forum, &[w.milo]).await;
    let (news, plain) = (w.bot("news", &[&forum, &other]).await, w.bot("plain", &[&forum]).await);
    w.limits(1, 600).await;
    let allow = |allow: bool| { let w = &w; let body = json!({"botUserId": news.id, "channelId": forum, "allow": allow}); async move {
        assert_eq!(w.call(Method::POST, "/bot/unprompted", &w.person(w.owner), body).await.0, 200);
    }};
    allow(true).await;
    let mut t = String::new();
    for _ in 0..3 {
        let (status, made) = thread(&w, &forum, &news.key).await;
        assert_eq!(status, 200, "{made}");
        t = id(&made);
        assert_eq!(post(&w, &forum, &t, &news.key).await.0, 200);
    }
    // Its posts count for the others, and the permission is for that room only.
    assert_eq!(thread(&w, &forum, &plain.key).await.0, 403);
    assert_eq!(post(&w, &forum, &t, &plain.key).await.0, 403);
    assert_eq!(thread(&w, &other, &news.key).await.0, 200);
    assert_eq!(thread(&w, &other, &news.key).await.0, 403);
    w.limits(1, 2).await;
    w.state.bot_write_budget.pass_a_minute_for_tests();
    for code in [200, 200, 429] {
        assert_eq!(thread(&w, &forum, &news.key).await.0, code);
    }
    w.state.bot_write_budget.pass_a_minute_for_tests();
    let long = json!({"title": "T", "body": "a".repeat(200_001)});
    assert_eq!(w.call(Method::POST, &format!("/forum/{forum}/threads"), &news.key, long).await.0, 400);
    allow(false).await;
    assert_eq!(thread(&w, &forum, &news.key).await.0, 403);
}

/// Incident reports share the limit of their room, and so do files. Files without a room
/// have a minute of their own.
#[tokio::test]
async fn incidents_and_uploaded_files_count_too() {
    let w = world().await;
    let room = w.room("Alerts", ChannelKind::Text, &[w.milo]).await;
    let bot = w.bot("ai", &[&room]).await;
    let milo = w.person(w.milo);
    w.limits(100, 600).await;
    let report = json!({"title": "T", "description": "D", "severity": "low"});
    let incidents = format!("/incidents/{room}");
    let (status, made) = w.call(Method::POST, &incidents, &bot.key, report.clone()).await;
    assert_eq!(status, 200, "{made}");
    let one = format!("{incidents}/{}", made["incidentId"].as_str().or(made["incident_id"].as_str()).unwrap());
    let begin = |room: &str| json!({"fileName": "a.txt", "fileSize": 1, "mimeType": "text/plain", "channelId": room});
    let init = "/upload/resumable/init".to_owned();
    let everything = [
        (Method::POST, incidents.clone(), report.clone()),
        (Method::PUT, one.clone(), json!({"title": "New"})),
        (Method::POST, init.clone(), begin(&room)),
        (Method::POST, format!("/blobs/upload?channelId={room}"), json!({})),
        (Method::POST, format!("{one}/resolve"), json!({})),
    ];
    w.limits(100, 1).await;
    let mut through = vec![];
    for (method, path, body) in everything.clone() {
        w.state.bot_write_budget.pass_a_minute_for_tests();
        assert_eq!(page(&w, &room, &bot.key).await.0, 200, "the one write of this minute");
        let (status, why) = w.call(method.clone(), &path, &bot.key, body.clone()).await;
        if status != 429 || !why["error"].as_str().unwrap_or_default().contains(LIMIT) { through.push(format!("{method} {path}: {status} {why}")); }
        // A minute later it works, and a person is never asked.
        w.state.bot_write_budget.pass_a_minute_for_tests();
        assert_eq!(w.call(method, &path, &bot.key, body).await.0, 200, "{path}");
    }
    assert!(through.is_empty(), "not limited:\n{}", through.join("\n"));

    // Without a room, with a place left in the room.
    w.state.bot_write_budget.pass_a_minute_for_tests();
    let (status, begun) = w.call(Method::POST, &init, &bot.key, begin("")).await;
    assert_eq!(status, 200, "{begun}");
    assert_eq!(w.call(Method::POST, &init, &bot.key, begin("")).await.0, 429);
    assert_eq!(w.call(Method::POST, "/blobs/upload", &bot.key, json!({})).await.0, 429);
    // Going on with one that was begun is not a new file.
    let mut again = begin("");
    again["uploadId"] = begun["uploadId"].clone();
    assert_eq!(w.call(Method::POST, &init, &bot.key, again).await.0, 200);
    assert_eq!(page(&w, &room, &bot.key).await.0, 200, "the room has its own");
    for _ in 0..5 {
        assert_eq!(w.call(Method::POST, &incidents, &milo, report.clone()).await.0, 200);
        assert_eq!(w.call(Method::POST, &init, &milo, begin(&room)).await.0, 200);
        assert_eq!(w.call(Method::POST, &init, &milo, begin("")).await.0, 200);
    }
}
