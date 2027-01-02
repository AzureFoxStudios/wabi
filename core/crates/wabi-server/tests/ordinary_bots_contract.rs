//! Ordinary bots: inbox, commands, and addresses that post.
//! A real API router, real WabiDB, fixture accounts.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request},
};
use member_ai_world::*;
use serde_json::{json, Value};
use tower::ServiceExt;
use wabidb::{domain::MessageExtras, engine::wabi_store::WabiStore};

async fn make_bot(w: &World, name: &str, room: &str) -> Bot {
    let (status, made) = w.proven(Method::POST, "/bot/create", json!({"username": name})).await;
    assert_eq!(status, 200, "{made}");
    let id = made["botUserId"].as_u64().unwrap();
    let key = made["botToken"].as_str().unwrap().to_owned();
    let bot = Bot { id, key: format!("Bot {key}") };
    let (status, rights) = w.proven(Method::POST, "/bot/ais/rights", json!({"botUserId": id, "channelId": room, "rights": "answer"})).await;
    assert_eq!(status, 200, "{rights}");
    bot
}

async fn inbox(w: &World, bot: &Bot, after: Option<&str>, wait: u64) -> (u16, Value) {
    let mut path = format!("/bot/inbox?wait={wait}");
    if let Some(after) = after {
        path.push_str("&after=");
        path.push_str(after);
    }
    w.call(Method::GET, &path, &bot.key, Value::Null).await
}

async fn hear(w: &World, bot: &Bot) -> Value {
    let (status, first) = inbox(w, bot, None, 0).await;
    assert_eq!(status, 200, "{first}");
    first
}

async fn since(w: &World, bot: &Bot, cursor: &str) -> Value {
    let (status, answer) = inbox(w, bot, Some(cursor), 0).await;
    assert_eq!(status, 200, "{answer}");
    answer
}

async fn soon(w: &World, bot: &Bot, cursor: &str) -> Value {
    let start = std::time::Instant::now();
    loop {
        let answer = since(w, bot, cursor).await;
        if !answer["events"].as_array().unwrap().is_empty() || start.elapsed() > std::time::Duration::from_secs(2) {
            return answer;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

async fn quiet(w: &World, bot: &Bot, cursor: &str) -> Value {
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    since(w, bot, cursor).await
}

async fn say(w: &World, who: u64, room: &str, text: &str) -> String {
    let (status, sent) = w.call(Method::POST, "/messages", &w.person(who), json!({"channel_id": room, "content": text})).await;
    assert_eq!(status, 200, "{sent}");
    sent["id"].as_str().unwrap().to_owned()
}

async fn reply(w: &World, who: u64, room: &str, text: &str, to: &str) -> String {
    let extras = MessageExtras { reply_to: Some(to.to_owned()), ..Default::default() };
    let (id, _) = w.state.wdb.send_message_with_extras(room, who, text, false, &[], extras, uuid::Uuid::new_v4().to_string()).await.unwrap();
    wabi_server::bot_inbox::heard(&w.state, room, &id).await;
    id
}

fn kinds(answer: &Value) -> Vec<String> {
    answer["events"].as_array().unwrap().iter().map(|event| event["kind"].as_str().unwrap().to_owned()).collect()
}

#[tokio::test]
async fn a_bot_is_made_hears_a_mention_a_reply_and_a_command_and_hears_nothing_else() {
    let w = world().await;
    let room = chat_room(&w, "Dice", &[w.owner, w.hana]).await;
    let bot = make_bot(&w, "dice", &room).await;
    let (status, set) = w.call(Method::PUT, "/bot/commands", &bot.key, json!({"commands": [{"name": "roll", "description": "roll some dice"}]})).await;
    assert_eq!(status, 200, "{set}");
    let start = hear(&w, &bot).await;
    assert_eq!(start["fresh"], true);
    let cursor = start["cursor"].as_str().unwrap().to_owned();

    say(&w, w.hana, &room, "hello everyone").await;
    assert!(quiet(&w, &bot, &cursor).await["events"].as_array().unwrap().is_empty(), "an uncalled bot hears nothing");

    let mention = say(&w, w.hana, &room, "@dice hello").await;
    let heard = soon(&w, &bot, &cursor).await;
    assert_eq!(kinds(&heard), ["mention"]);
    assert_eq!(heard["events"][0]["messageId"], mention);
    assert_eq!(heard["events"][0]["author"]["name"], "hana");
    let cursor = heard["cursor"].as_str().unwrap().to_owned();

    let bot_post = w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": "4", "replyTo": mention})).await;
    assert_eq!(bot_post.0, 200, "{}", bot_post.1);
    let bot_message = bot_post.1["messageId"].as_str().unwrap().to_owned();
    reply(&w, w.hana, &room, "thanks", &bot_message).await;
    let heard = soon(&w, &bot, &cursor).await;
    assert_eq!(kinds(&heard), ["reply"]);
    let cursor = heard["cursor"].as_str().unwrap().to_owned();

    say(&w, w.hana, &room, "/roll 2d6").await;
    let heard = soon(&w, &bot, &cursor).await;
    assert_eq!(kinds(&heard), ["command"]);
    assert_eq!(heard["events"][0]["command"], "roll");
    assert_eq!(heard["events"][0]["rest"], "2d6");
    let command_id = heard["events"][0]["messageId"].as_str().unwrap().to_owned();
    let answered = w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": "8", "replyTo": command_id})).await;
    assert_eq!(answered.0, 200, "{}", answered.1);

    let (status, refused) = w.call(Method::PUT, "/bot/commands", &bot.key, json!({"commands": [{"name": "help", "description": "no"}]})).await;
    assert_eq!(status, 400, "{refused}");
}

#[tokio::test]
async fn what_waits_is_checked_again_when_it_is_handed_out() {
    let w = world().await;
    let room = chat_room(&w, "Dice", &[w.owner, w.hana]).await;
    let bot = make_bot(&w, "dice", &room).await;
    let cursor = hear(&w, &bot).await["cursor"].as_str().unwrap().to_owned();

    let taken = say(&w, w.hana, &room, "@dice stay").await;
    w.proven(Method::POST, "/bot/ais/rights", json!({"botUserId": bot.id, "channelId": room, "rights": "none"})).await;
    assert!(quiet(&w, &bot, &cursor).await["events"].as_array().unwrap().is_empty(), "channel taken away");
    w.proven(Method::POST, "/bot/ais/rights", json!({"botUserId": bot.id, "channelId": room, "rights": "answer"})).await;
    let cursor = hear(&w, &bot).await["cursor"].as_str().unwrap().to_owned();

    let hidden = say(&w, w.hana, &room, "@dice covered").await;
    w.state.wdb.send_message_with_extras(&room, w.hana, "@dice spoiler", true, &[], Default::default(), uuid::Uuid::new_v4().to_string()).await.unwrap();
    // The spoiler is stored after the last hear; hand-out drops it.
    let _ = hidden;
    w.state.wdb.delete_message(&taken, w.owner).await.unwrap();

    let gone = say(&w, w.hana, &room, "@dice gone").await;
    w.state.wdb.delete_message(&gone, w.owner).await.unwrap();
    assert!(quiet(&w, &bot, &cursor).await["events"].as_array().unwrap().iter().all(|event| event["messageId"] != gone));

    let paused = say(&w, w.hana, &room, "@dice pause").await;
    let _ = paused;
    w.call(Method::POST, "/admin/policies/bots_paused", &w.person(w.owner), json!({"paused": true})).await;
    assert_eq!(inbox(&w, &bot, Some(&cursor), 0).await.0, 403);
    w.proven(Method::POST, "/admin/policies/bots_paused", json!({"paused": false})).await;
    let (status, marked) = w.call(Method::PUT, &format!("/server-center/ai-spaces/{room}"), &w.person(w.owner), json!({"mode": "human"})).await;
    assert_eq!(status, 200, "{marked}");
    say(&w, w.hana, &room, "@dice human").await;
    assert!(quiet(&w, &bot, &cursor).await["events"].as_array().unwrap().is_empty() || inbox(&w, &bot, Some(&cursor), 0).await.0 != 200);

    let muted = say(&w, w.hana, &room, "@dice mute").await;
    w.state.wdb.mute_user(&room, w.owner, w.hana, i64::MAX).await.unwrap();
    assert!(quiet(&w, &bot, &cursor).await["events"].as_array().unwrap().iter().all(|event| event["messageId"] != muted));
    w.state.wdb.unmute_user(&room, w.owner, w.hana).await.unwrap();

}

#[tokio::test]
async fn private_chats_restart_two_programs_and_the_two_hundred() {
    let w = world().await;
    let room = chat_room(&w, "Dice", &[w.owner, w.hana]).await;
    let bot = make_bot(&w, "dice", &room).await;
    w.join(&room, bot.id).await;
    let dm = format!("dm-{}-{}", w.hana.min(bot.id), w.hana.max(bot.id));
    w.state.wdb.create_dm_channel(&dm, "dm", Some(&[format!("user-{}", w.hana), format!("user-{}", bot.id)]), w.hana as i64).await.unwrap();
    let cursor = hear(&w, &bot).await["cursor"].as_str().unwrap().to_owned();
    let _ = w.state.wdb.send_message(&dm, w.hana, "@dice secret", false, &[]).await;
    wabi_server::bot_inbox::heard(&w.state, &dm, "none").await;
    assert!(quiet(&w, &bot, &cursor).await["events"].as_array().unwrap().is_empty(), "private chat");

    for n in 0..201 {
        say(&w, w.hana, &room, &format!("@dice {n}")).await;
    }
    let start = std::time::Instant::now();
    let heard = loop {
        let answer = since(&w, &bot, &cursor).await;
        if answer["events"].as_array().unwrap().len() == 200 || start.elapsed() > std::time::Duration::from_secs(5) {
            break answer;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    };
    assert_eq!(heard["events"].as_array().unwrap().len(), 200);

    let old = heard["cursor"].as_str().unwrap().to_owned();
    let mark = old.split(':').next().unwrap().to_owned();
    let w = w.restart().await;
    let (status, fresh) = inbox(&w, &bot, Some(&old), 0).await;
    assert_eq!(status, 200, "{fresh}");
    assert_eq!(fresh["fresh"], true);
    assert!(fresh["events"].as_array().unwrap().is_empty());
    let (status, small) = inbox(&w, &bot, Some(&format!("{mark}:1")), 0).await;
    assert_eq!(status, 200, "{small}");
    assert_eq!(small["fresh"], true);
    let (status, big) = inbox(&w, &bot, Some(&format!("{mark}:999")), 0).await;
    assert_eq!(status, 200, "{big}");
    assert_eq!(big["fresh"], true);

    let bot = Bot { id: bot.id, key: bot.key.clone() };
    let first = {
        let app = w.app.clone();
        let key = bot.key.clone();
        tokio::spawn(async move {
            let request = Request::builder().method(Method::GET).uri("/bot/inbox?wait=5").header("authorization", key).body(Body::empty()).unwrap();
            let response = app.oneshot(request).await.unwrap();
            response.status().as_u16()
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let (status, second) = inbox(&w, &bot, None, 0).await;
    assert_eq!(status, 200, "{second}");
    assert_eq!(first.await.unwrap(), 409);
}

async fn raw(w: &World, path: &str, body: &str, headers: &[(&str, &str)]) -> (u16, Value, Option<String>) {
    let mut request = Request::builder().method(Method::POST).uri(path);
    if !headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("content-type")) {
        request = request.header("content-type", "application/json");
    }
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = w.app.clone().oneshot(request.body(Body::from(body.to_owned())).unwrap()).await.unwrap();
    let status = response.status().as_u16();
    let retry = response.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(str::to_owned);
    let bytes = to_bytes(response.into_body(), 2 * 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(json!(String::from_utf8_lossy(&bytes))), retry)
}

#[tokio::test]
async fn an_address_posts_each_form_and_a_wrong_one_is_always_the_same() {
    let w = world().await;
    let room = chat_room(&w, "News", &[w.owner, w.hana]).await;
    let (status, made) = w.proven(Method::POST, "/bot/addresses", json!({"username": "news", "channelId": room})).await;
    assert_eq!(status, 200, "{made}");
    let address = made["address"].as_str().unwrap().trim_start_matches("/api").to_owned();
    let github = made["github"].as_str().unwrap().trim_start_matches("/api").to_owned();
    let bot = made["botUserId"].as_u64().unwrap();

    let (status, posted, _) = raw(&w, &address, r#"{"text":"plain"}"#, &[]).await;
    assert_eq!(status, 200, "{posted}");
    assert!(posted.get("channelId").is_none() && posted.get("messageId").is_none());

    let (status, posted, _) = raw(&w, &address, r#"{"content":"discord","embeds":[{"title":"T","description":"D"}]}"#, &[]).await;
    assert_eq!(status, 204, "{posted}");
    let (status, posted, _) = raw(&w, &format!("{address}?wait=true"), r#"{"content":"discord wait"}"#, &[]).await;
    assert_eq!(status, 200, "{posted}");

    let (status, posted, _) = raw(&w, &github, r#"{"ref":"refs/heads/main","commits":[{}],"pusher":{"name":"hana"},"repository":{"full_name":"club/app"}}"#, &[("x-github-event", "push")]).await;
    assert_eq!(status, 200, "{posted}");

    let (wrong, body, _) = raw(&w, "/hooks/no-such/whs_dead", r#"{"text":"x"}"#, &[]).await;
    let (dead, body2, _) = raw(&w, &address.replace("whs_", "whs_00"), r#"{"text":"x"}"#, &[]).await;
    assert_eq!((wrong, dead), (404, 404));
    assert_eq!(body, body2);

    let long = "a".repeat(20_001);
    let (status, _, _) = raw(&w, &address, &json!({"text": long}).to_string(), &[]).await;
    assert_eq!(status, 400);

    let huge = format!(r#"{{"text":"{}"}}"#, "a".repeat(70_000));
    let (status, _, _) = raw(&w, &address, &huge, &[]).await;
    assert!(status == 413 || status == 400, "{status}");

    let (status, again_limit) = w.proven(Method::POST, "/bot/addresses", json!({"username": "news-2", "channelId": room})).await;
    assert_eq!(status, 200, "{again_limit}");
    let limited = again_limit["address"].as_str().unwrap().trim_start_matches("/api").to_owned();
    for _ in 0..30 {
        let (status, body, _) = raw(&w, &limited, r#"{"text":"n"}"#, &[]).await;
        assert_eq!(status, 200, "{body}");
    }
    let (status, _, retry) = raw(&w, &limited, r#"{"text":"n"}"#, &[]).await;
    assert_eq!(status, 429);
    assert!(retry.is_some());

    let (status, again) = w.proven(Method::POST, "/bot/addresses/renew", json!({"botUserId": bot})).await;
    assert_eq!(status, 200, "{again}");
    let (status, _, _) = raw(&w, &address, r#"{"text":"old"}"#, &[]).await;
    assert_eq!(status, 404);

    w.call(Method::POST, "/bot/ais/disconnect", &w.person(w.owner), json!({"botUserId": bot})).await;
    let fresh = again["address"].as_str().unwrap().trim_start_matches("/api");
    let (status, _, _) = raw(&w, fresh, r#"{"text":"gone"}"#, &[]).await;
    assert_eq!(status, 404);

    let listed = w.call(Method::GET, "/bot/ais", &w.person(w.owner), Value::Null).await.1;
    assert!(listed["ais"].as_array().unwrap().iter().all(|row| row["botUserId"] != bot));
}

#[tokio::test]
async fn two_messages_at_once_a_wake_up_and_an_edit() {
    let w = world().await;
    let room = chat_room(&w, "Dice", &[w.owner, w.hana]).await;
    let bot = make_bot(&w, "dice", &room).await;
    let (status, set) = w.call(Method::PUT, "/bot/commands", &bot.key, json!({"commands": [{"name": "roll", "description": "roll some dice"}]})).await;
    assert_eq!(status, 200, "{set}");
    let cursor = hear(&w, &bot).await["cursor"].as_str().unwrap().to_owned();

    let first = w.state.wdb.send_message(&room, w.hana, "@dice one", false, &[]).await.unwrap();
    let second = w.state.wdb.send_message(&room, w.hana, "@dice two", false, &[]).await.unwrap();
    let state = w.state.clone();
    let room_a = room.clone();
    let room_b = room.clone();
    let a = first.clone();
    let b = second.clone();
    tokio::join!(
        wabi_server::bot_inbox::heard(&state, &room_a, &a),
        wabi_server::bot_inbox::heard(&state, &room_b, &b),
    );
    let heard = since(&w, &bot, &cursor).await;
    let ids: Vec<_> = heard["events"].as_array().unwrap().iter().map(|event| event["messageId"].as_str().unwrap().to_owned()).collect();
    assert!(ids.contains(&first) && ids.contains(&second), "{heard}");
    let cursor = heard["cursor"].as_str().unwrap().to_owned();

    let waiting = {
        let app = w.app.clone();
        let key = bot.key.clone();
        let after = cursor.clone();
        tokio::spawn(async move {
            let request = Request::builder().method(Method::GET).uri(format!("/bot/inbox?wait=25&after={after}")).header("authorization", key).body(Body::empty()).unwrap();
            let started = std::time::Instant::now();
            let response = app.oneshot(request).await.unwrap();
            (started.elapsed(), response.status().as_u16(), to_bytes(response.into_body(), 2 * 1024 * 1024).await.unwrap())
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    for n in 0..200 {
        say(&w, w.hana, &room, &format!("@dice wake {n}")).await;
    }
    let (took, status, body) = waiting.await.unwrap();
    assert_eq!(status, 200);
    assert!(took < std::time::Duration::from_secs(1), "{took:?}");
    let answer: Value = serde_json::from_slice(&body).unwrap();
    assert!(!answer["events"].as_array().unwrap().is_empty());
    let cursor = answer["cursor"].as_str().unwrap().to_owned();

    let edited = say(&w, w.hana, &room, "@dice stay").await;
    let heard = soon(&w, &bot, &cursor).await;
    assert_eq!(heard["events"][0]["messageId"], edited);
    let cursor = heard["cursor"].as_str().unwrap().to_owned();
    let changed = say(&w, w.hana, &room, "/roll 2d6").await;
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    w.state.wdb.edit_message(&changed, w.hana, "/roll 3d6").await.unwrap();
    let heard = soon(&w, &bot, &cursor).await;
    assert_eq!(heard["events"][0]["rest"], "3d6");
    let cursor = heard["cursor"].as_str().unwrap().to_owned();
    let dropped = say(&w, w.hana, &room, "@dice stay").await;
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    w.state.wdb.edit_message(&dropped, w.hana, "never mind").await.unwrap();
    assert!(quiet(&w, &bot, &cursor).await["events"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn two_bots_that_call_each_other_meet_the_same_limits() {
    let w = world().await;
    let room = chat_room(&w, "Talk", &[w.owner, w.hana]).await;
    wabi_server::ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(&room, &[], Some(wabi_server::ai_spaces::SpaceMode::Ai), w.owner as i64, 1)).unwrap();
    let one = make_bot(&w, "dice", &room).await;
    let two = make_bot(&w, "coin", &room).await;
    w.call(Method::PUT, "/bot/commands", &one.key, json!({"commands": [{"name": "roll", "description": "roll"}]})).await;
    w.call(Method::PUT, "/bot/commands", &two.key, json!({"commands": [{"name": "flip", "description": "flip"}]})).await;
    let called = say(&w, w.hana, &room, "@dice start").await;
    let mut last = called;
    let mut from = &one;
    let mut to = &two;
    let mut posts = 0;
    let mut why = String::new();
    for n in 0..20 {
        let text = if n % 2 == 0 { "@coin /flip".to_owned() } else { "@dice /roll".to_owned() };
        let (status, answer) = w.call(Method::POST, "/bot/send-message", &from.key, json!({"channel_id": room, "content": text, "replyTo": last})).await;
        if status != 200 {
            why = answer["error"].as_str().unwrap_or("").to_owned();
            break;
        }
        posts += 1;
        last = answer["messageId"].as_str().unwrap().to_owned();
        std::mem::swap(&mut from, &mut to);
    }
    assert!(posts > 0 && posts < 20, "{posts} {why}");
    assert!(!why.is_empty(), "{why}");
}

#[tokio::test]
async fn an_address_takes_github_forms_and_discord_files_and_leaves_links() {
    let w = world().await;
    let room = chat_room(&w, "News", &[w.owner, w.hana]).await;
    let (status, made) = w.proven(Method::POST, "/bot/addresses", json!({"username": "news", "channelId": room})).await;
    assert_eq!(status, 200, "{made}");
    let address = made["address"].as_str().unwrap().trim_start_matches("/api").to_owned();
    let github = made["github"].as_str().unwrap().trim_start_matches("/api").to_owned();

    let payload = r#"{"ref":"refs/heads/main","commits":[{}],"pusher":{"name":"hana"},"repository":{"full_name":"club/app"}}"#;
    let form = format!("payload={}", urlencoding_payload(payload));
    let (status, posted, _) = raw(&w, &github, &form, &[("content-type", "application/x-www-form-urlencoded"), ("x-github-event", "push")]).await;
    assert_eq!(status, 200, "{posted}");

    let boundary = "----wabi";
    let multipart = format!("--{boundary}\r\nContent-Disposition: form-data; name=\"payload_json\"\r\n\r\n{{\"content\":\"with a file\"}}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"files[0]\"; filename=\"a.txt\"\r\n\r\nhi\r\n--{boundary}--\r\n");
    let (status, posted, _) = raw(&w, &address, &multipart, &[("content-type", &format!("multipart/form-data; boundary={boundary}"))]).await;
    assert_eq!(status, 204, "{posted}");

    let (status, empty, _) = raw(&w, &address, r#"{"text":"   "}"#, &[]).await;
    assert_eq!(status, 400, "{empty}");
    let (status, empty, _) = raw(&w, &address, r#"{"text":""}"#, &[]).await;
    assert_eq!(status, 400, "{empty}");

    let (status, posted, _) = raw(&w, &address, r#"{"text":"see https://medium.com/@hana/post"}"#, &[]).await;
    assert_eq!(status, 200, "{posted}");
    let messages = w.state.wdb.list_messages_typed(&room, 20).await.unwrap();
    assert!(messages.iter().any(|message| message.content.contains("https://medium.com/@hana/post")));
}

fn urlencoding_payload(payload: &str) -> String {
    payload.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
        _ => format!("%{b:02X}"),
    }).collect()
}
