//! The list of threads says how many replies each one has, who wrote the last
//! one, and whether it is solved, so that nobody has to open all of them to
//! find out. All data is made up.
#[path = "fixtures/ai_space_server.rs"]
mod ai_space_server;

use ai_space_server::Server;
use axum::http::StatusCode;
use serde_json::{json, Value};
use wabidb::domain::ChannelKind;

async fn listed(s: &Server, threads: &str, credential: &str) -> Vec<Value> {
    let (status, body) = s.get(threads, credential).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["threads"].as_array().unwrap_or_else(|| panic!("{body}")).clone()
}

#[tokio::test]
async fn the_thread_list_tells_what_was_answered() {
    let s = Server::start().await;
    let forum = s.room("questions", ChannelKind::Forum).await;
    let (member, owner) = (s.bearer(s.member), s.bearer(s.owner));
    let threads = format!("/forum/{forum}/threads");
    let s = &s;
    let post = |path: String, who: String, words: &'static str| async move {
        let (status, answer) = s.call("POST", &path, &who, json!({ "body": words })).await;
        assert_eq!(status, StatusCode::OK, "{path}: {answer}");
        answer
    };
    let id = |post: &Value| post["post_id"].as_str().unwrap_or_else(|| panic!("{post}")).to_owned();

    let asked = id(&post(threads.clone(), member.clone(), "How do I fold this?").await);
    let row = listed(s, &threads, &member).await.remove(0);
    assert_eq!(row["reply_count"], 0);
    assert_eq!(row["last_reply_at_micros"], Value::Null);
    assert_eq!(row["last_reply_user_id"], Value::Null);
    assert_eq!(row["has_solution"], false);

    let posts = format!("{threads}/{asked}/posts");
    let answer = post(posts.clone(), owner.clone(), "Along the long side.").await;
    let thanks = post(posts.clone(), member.clone(), "That works.").await;
    let (status, body) = s.call("POST", &format!("{posts}/{}/solution", id(&answer)), &member, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let row = listed(s, &threads, &member).await.remove(0);
    assert_eq!(row["reply_count"], 2);
    assert_eq!(row["last_reply_at_micros"], thanks["created_at_micros"]);
    assert_eq!(row["last_reply_user_id"], json!(s.member));
    assert_eq!(row["has_solution"], true);
    assert_eq!(row["is_solution"], false, "the mark sits on the reply, not on the question");

    // A removed reply counts no more, and takes its mark along.
    for (reply, who) in [(&thanks, &member), (&answer, &owner)] {
        let (status, body) = s.call("DELETE", &format!("{posts}/{}", id(reply)), who, json!(null)).await;
        assert!(status.is_success(), "{status} {body}");
    }
    let row = listed(s, &threads, &member).await.remove(0);
    assert_eq!(row["reply_count"], 0);
    assert_eq!(row["has_solution"], false);
}
