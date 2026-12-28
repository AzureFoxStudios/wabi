//! What is said in a Live room stays in the server's memory: nothing about it is stored.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use std::path::Path;

use axum::http::Method;
use member_ai_world::*;
use serde_json::json;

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
        let rule = json!({"retention": kept});
        assert_eq!(w.call(Method::PUT, &format!("/channels/{room}/retention"), &w.person(w.admin), rule).await.0, 200);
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
