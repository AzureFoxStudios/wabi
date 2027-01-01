//! What is said in a Live room stays in the server's memory: nothing about it is stored.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use std::path::Path;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabidb::domain::ChannelKind;

async fn keeps(w: &World, room: &str, label: &str) {
    let rule = json!({"retention": label});
    assert_eq!(w.call(Method::PUT, &format!("/channels/{room}/retention"), &w.person(w.admin), rule).await.0, 200);
}

/// The files under `dir` that hold `text` in the clear.
fn files_with(dir: &Path, text: &str) -> Vec<String> {
    let mut found = vec![];
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.extend(files_with(&path, text));
        } else if std::fs::read(&path).is_ok_and(|bytes| bytes.windows(text.len()).any(|part| part == text.as_bytes())) {
            found.push(path.display().to_string());
        }
    }
    found
}

/// Both ways to send a message, in a Live room and in one that keeps its messages. The
/// second shows that a stored message would be noticed.
#[tokio::test]
async fn what_is_said_in_a_live_room_is_never_stored() {
    let w = world().await;
    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    let commits = || w.state.wdb.engine().projection_state().applied_commit_seq();
    for kept in ["live", "7d"] {
        let room = chat_room(&w, kept, &[w.admin, w.hana]).await;
        keeps(&w, &room, kept).await;
        hana.emit("join-channel", json!(room)).await;

        let before = commits();
        let said = json!({"channel_id": room, "content": "between us, by request"});
        assert_eq!(w.call(Method::POST, "/messages", &w.person(w.hana), said).await.0, 200);
        assert_eq!(hana.event("message").await["message"]["text"], "between us, by request");
        assert_eq!(commits() > before, kept != "live", "{kept}: by request");

        let before = commits();
        hana.emit("message", json!({"channelId": room, "text": "between us, live", "type": "text", "clientMessageId": kept})).await;
        assert_eq!(hana.event("message").await["message"]["text"], "between us, live");
        assert_eq!(commits() > before, kept != "live", "{kept}: over the live connection");

        let files = files_with(w.dir.path(), "between us");
        assert_eq!(files.is_empty(), kept == "live", "{kept}: {files:?}");
    }
}

/// What was said live ends with it, and nobody who visits a live room hears what it kept before.
#[tokio::test]
async fn a_room_that_becomes_live_or_stops_being_it_begins_anew() {
    let w = world().await;
    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    let room = chat_room(&w, "tonight", &[w.admin, w.hana]).await;
    let mut opens_with = vec![];
    for (label, said) in [("7d", "kept one"), ("live", "live one"), ("7d", "kept two"), ("live", "live two")] {
        keeps(&w, &room, label).await;
        hana.emit("join-channel", json!(room)).await;
        let shown = hana.event("channel-messages").await;
        opens_with.push(shown["messages"].as_array().unwrap().iter().map(|message| message["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>());
        hana.emit("message", json!({"channelId": room, "text": said, "type": "text", "clientMessageId": said})).await;
        hana.event("message-accepted").await;
    }
    assert_eq!(opens_with, [vec![], vec![], vec!["kept one".to_owned()], vec![]]);
}

/// Whoever wrote it was told that nothing is kept. A room that keeps its messages by now asks them again.
#[tokio::test]
async fn a_message_written_live_is_not_taken_by_a_room_that_keeps_its_messages_by_now() {
    let w = world().await;
    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    let room = chat_room(&w, "tonight", &[w.admin, w.hana]).await;
    let commits = || w.state.wdb.engine().projection_state().applied_commit_seq();
    for (label, live, answer, code, stored) in [
        ("live", true, "message-accepted", Value::Null, false),
        ("7d", true, "message-error", json!("room_keeps_now"), false),
        ("7d", false, "message-accepted", Value::Null, true),
    ] {
        keeps(&w, &room, label).await;
        let before = commits();
        let mut message = json!({"channelId": room, "text": "for now", "type": "text", "clientMessageId": format!("{label} {live}")});
        if live { message["live"] = json!(true); }
        hana.emit("message", message).await;
        let (said, about) = hana.one_of(&["message-accepted", "message-error"]).await;
        assert_eq!((said.as_str(), &about["code"], commits() > before), (answer, &code, stored), "{label}, {live}");
    }
}

/// The app may be waiting for an answer about another room as well.
#[tokio::test]
async fn a_group_that_refuses_new_settings_says_which_one_it_is() {
    let w = world().await;
    let app = with_sockets(&w);
    let mut admin = socket(&w, &app, w.admin).await;
    let group = w.room("group", ChannelKind::GroupDm, &[w.admin, w.hana]).await;
    admin.emit("update-channel-settings", json!({"channelId": group, "settings": {"name": "other"}})).await;
    assert_eq!(admin.event("channel-settings-error").await["channelId"], json!(group));
}
