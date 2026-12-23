//! When a room opens to AI accounts again, what people wrote before that stays
//! hidden from them. People see everything. All data is made up.
#[path = "fixtures/ai_space_server.rs"]
mod ai_space_server;

use ai_space_server::Server;
use axum::http::StatusCode;
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

fn texts(body: &Value, list: &str, field: &str) -> Vec<String> {
    let mut found: Vec<String> = body[list].as_array().unwrap_or_else(|| panic!("{body}")).iter()
        .map(|item| item[field].as_str().unwrap_or_else(|| panic!("{item}")).to_owned()).collect();
    found.sort();
    found
}

struct Seen { messages: Vec<String>, threads: Vec<String>, posts: Vec<String>, reactions: usize, followed: Vec<String> }

async fn seen(s: &Server, credential: &str, text: &str, forum: &str, thread: &str) -> Seen {
    let (_, messages) = s.get(&format!("/messages/{text}"), credential).await;
    let (_, threads) = s.get(&format!("/forum/{forum}/threads"), credential).await;
    let (_, posts) = s.get(&format!("/forum/{forum}/threads/{thread}/posts"), credential).await;
    let (_, reactions) = s.get(&format!("/channels/{text}/reactions"), credential).await;
    let mut followed = Vec::new();
    let mut after = Value::Null;
    for _ in 0..5 {
        let poll = json!({"channels": [{"channelId": text, "afterMessageId": after, "limit": 10}]});
        let (status, body) = s.call("POST", "/following/poll", credential, poll).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        for message in body["channels"][0]["messages"].as_array().unwrap_or_else(|| panic!("{body}")) {
            followed.push(message["text"].as_str().or(message["preview"].as_str()).unwrap_or_else(|| panic!("{message}")).to_owned());
            after = message["messageId"].as_str().map_or(message["id"].clone(), |id| json!(id));
        }
    }
    Seen {
        messages: texts(&messages, "messages", "content"),
        threads: texts(&threads, "threads", "body"),
        posts: texts(&posts, "posts", "body"),
        reactions: reactions.as_array().unwrap().len(),
        followed,
    }
}

#[tokio::test]
async fn bot_does_not_see_human_space_history() {
    let s = Server::start().await;
    let text = s.room("text", ChannelKind::Text).await;
    let forum = s.room("forum", ChannelKind::Forum).await;
    let always = s.room("always open", ChannelKind::Text).await;
    let member = s.bearer(s.member);
    let say = |room: String, words: &'static str| {
        let state = s.state.clone();
        async move { state.wdb.send_message(&room, s.member, words, false, &[]).await.unwrap() }
    };
    let s = &s;
    let post = |path: String, body: Value| async move {
        let (status, answer) = s.call("POST", &path, &s.bearer(s.member), body).await;
        assert_eq!(status, StatusCode::OK, "{path}: {answer}");
        answer["post_id"].as_str().or(answer["postId"].as_str()).unwrap_or_else(|| panic!("{answer}")).to_owned()
    };
    let threads = format!("/forum/{forum}/threads");
    let react = |message: String| {
        let state = s.state.clone();
        async move { state.wdb.add_reaction(&message, s.member, "wave").await.unwrap(); }
    };

    say(always.clone(), "old but open").await;
    let m1 = say(text.clone(), "m1").await;
    react(m1).await;
    let t1 = post(threads.clone(), json!({"body": "t1"})).await;
    let p1 = post(format!("{threads}/{t1}/posts"), json!({"body": "p1"})).await;

    s.mark(&text, json!("human")).await;
    s.mark(&forum, json!("human")).await;
    let m2 = say(text.clone(), "@helper-bot m2").await;
    react(m2.clone()).await;
    post(threads.clone(), json!({"body": "t2"})).await;
    post(format!("{threads}/{t1}/posts"), json!({"body": "p2"})).await;
    // Whole documents become readable again: the docs must not claim more.
    let project = s.room("project", ChannelKind::Planning).await;
    s.mark(&project, json!("human")).await;
    let (status, page) = s.call("POST", &format!("/wiki/{project}/pages"), &member,
        json!({"title": "written while closed", "content": "text", "body": "text"})).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    s.mark(&project, json!("ai")).await;
    let (_, pages) = s.get(&format!("/wiki/{project}/pages"), &s.bot_key).await;
    assert!(pages.to_string().contains("written while closed"), "{pages}");

    s.mark(&text, json!("ai")).await;
    s.mark(&forum, json!("ai")).await;
    let m3 = say(text.clone(), "@helper-bot m3").await;
    react(m3.clone()).await;
    let t3 = post(threads.clone(), json!({"body": "t3"})).await;
    post(format!("{threads}/{t1}/posts"), json!({"body": "p3"})).await;

    let bot = seen(&s, &s.bot_key, &text, &forum, &t1).await;
    assert_eq!(bot.messages, ["@helper-bot m3"]);
    assert_eq!(bot.threads, ["t3"]);
    assert_eq!(bot.posts, ["p3"]);
    assert_eq!(bot.reactions, 1);
    assert_eq!(bot.followed, ["@helper-bot m3"]);

    let person = seen(&s, &member, &text, &forum, &t1).await;
    assert_eq!(person.messages, ["@helper-bot m2", "@helper-bot m3", "m1"]);
    assert_eq!(person.threads, ["t1", "t2", "t3"]);
    assert_eq!(person.posts, ["p1", "p2", "p3", "t1"]);
    assert_eq!(person.reactions, 3);

    // A report quotes the message, so it is no way around the cut-off.
    let report = json!({"channelId": text, "messageId": m2, "reason": "spam"});
    let (status, body) = s.call("POST", "/server-center/reports", &s.bot_key, report.clone()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(s.call("POST", "/server-center/reports", &member, report).await.0, StatusCode::OK);

    // It cannot answer what it may not read, and is told no more than for a
    // message that does not exist.
    let answer = |message: &str| json!({"channel_id": text, "content": "hi", "replyTo": message});
    let hidden = s.call("POST", "/bot/send-message", &s.bot_key, answer(&m2)).await;
    assert_eq!(hidden.0, StatusCode::FORBIDDEN);
    assert_eq!(hidden, s.call("POST", "/bot/send-message", &s.bot_key, answer("no-such-message")).await);
    let (status, body) = s.call("POST", "/bot/send-message", &s.bot_key, answer(&m3)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for (path, body) in [
        (format!("{threads}/{t1}/posts"), json!({"body": "an answer"})),
        (format!("{threads}/{t1}/posts/{p1}/vote"), json!({"direction": "up"})),
    ] {
        // A bot's vote is refused before the post is even looked for.
        let refused = if path.ends_with("/vote") { StatusCode::FORBIDDEN } else { StatusCode::NOT_FOUND };
        assert_eq!(s.call("POST", &path, &s.bot_key, body.clone()).await.0, refused, "{path}");
        assert_eq!(s.call("POST", &path, &member, body).await.0, StatusCode::OK, "{path}");
    }
    let (status, _) = s.call("POST", &format!("{threads}/{t3}/posts"), &s.bot_key, json!({"body": "an answer"})).await;
    assert_eq!(status, StatusCode::OK);

    let (_, open) = s.get(&format!("/messages/{always}"), &s.bot_key).await;
    assert_eq!(texts(&open, "messages", "content"), ["old but open"]);
}
