//! The owner's answers about DMs and groups: who pins (23), what deleting a DM
//! does (24), who may offer files (25), bots that work in a chat (26).
//! Design: docs/plans/2026-12-22-private-chat-choices.md.
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use wabi_server::{api::retention_policy, conversation_erase, state::AppState};
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore, projections::friends::{FriendRelationship, FriendState}};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

fn ids(list: &Value) -> Vec<String> {
    list.as_array().unwrap_or_else(|| panic!("no list: {list}")).iter().map(|row| row["id"].as_str().unwrap().to_owned()).collect()
}

fn user(id: u64) -> String {
    format!("user-{id}")
}

// ── 23: pins ────────────────────────────────────────────────────────────────

async fn pinned(state: &AppState, message: &str) -> bool {
    state.wdb.get_message_typed(message).await.unwrap().unwrap().extras.is_pinned
}

#[tokio::test]
async fn everyone_in_a_dm_or_group_pins_and_server_rank_adds_nothing() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let group = "group-pins";
    s.state.wdb.create_group(group, "a group", s.anna, &[s.anna, s.ben, s.owner]).await.unwrap();
    let mut anna = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    let mut admin = s.socket(s.admin).await;
    let mut outsider = s.socket(s.outsider).await;
    let mut guest = s.socket(s.guest).await;
    for room in [dm.as_str(), group] {
        // Also the owner's message, in the group.
        let author = if room == group { s.owner } else { s.ben };
        let message = s.say(room, author, "pin me").await;
        for person in [&mut anna, &mut ben] {
            person.emit("join-channel", json!(room)).await;
            person.first(&["channel-messages"]).await;
        }
        let pin = json!({"channelId": room, "messageId": message});
        let (event, answer) = anna.ask("toggle-pin-message", pin.clone(), &["message-pinned", "pin-error"]).await;
        assert_eq!((event.as_str(), &answer["isPinned"]), ("message-pinned", &json!(true)), "{answer}");
        assert_eq!(ben.first(&["message-pinned"]).await.1["isPinned"], true);
        assert!(pinned(&s.state, &message).await);
        // Anyone else in the chat takes it off again.
        let (event, answer) = ben.ask("toggle-pin-message", pin.clone(), &["message-pinned", "pin-error"]).await;
        assert_eq!((event.as_str(), &answer["isPinned"]), ("message-pinned", &json!(false)), "{answer}");
        anna.drain().await;

        for stranger in [&mut admin, &mut outsider, &mut guest] {
            let (event, answer) = stranger.ask("toggle-pin-message", pin.clone(), &["message-pinned", "pin-error"]).await;
            assert_eq!((event.as_str(), answer["error"].as_str().unwrap()), ("pin-error", "Channel access denied"));
        }
        s.state.wdb.mute_user(room, s.ben, s.anna, i64::MAX).await.unwrap();
        let (event, answer) = anna.ask("toggle-pin-message", pin.clone(), &["message-pinned", "pin-error"]).await;
        assert!(event == "pin-error" && answer["error"].as_str().unwrap().contains("muted"), "{answer}");
        s.restrict(room, s.ben).await;
        let (event, answer) = ben.ask("toggle-pin-message", pin, &["message-pinned", "pin-error"]).await;
        assert!(event == "pin-error" && answer["error"].as_str().unwrap().contains("timed out"), "{answer}");
        assert!(!pinned(&s.state, &message).await);
        assert!(anna.heard("message-pinned").await.is_empty());
    }
}

#[tokio::test]
async fn who_left_a_group_pins_nothing_and_a_pin_survives_a_restart() {
    let s = Server::start().await;
    let group = "group-left";
    s.state.wdb.create_group(group, "a group", s.anna, &[s.anna, s.ben, s.outsider]).await.unwrap();
    let message = s.say(group, s.anna, "stays").await;
    let mut ben = s.socket(s.ben).await;
    let pin = json!({"channelId": group, "messageId": message});
    ben.emit("join-channel", json!(group)).await;
    ben.first(&["channel-messages"]).await;
    assert_eq!(ben.ask("toggle-pin-message", pin.clone(), &["message-pinned", "pin-error"]).await.0, "message-pinned");
    s.state.wdb.change_group_membership(s.ben, group, None, Some(s.ben), s.anna).await.unwrap();
    assert_eq!(ben.ask("toggle-pin-message", pin, &["message-pinned", "pin-error"]).await.0, "pin-error");
    assert!(pinned(&s.after_a_crash().await.state, &message).await);
}

// ── 24: deleting a DM ───────────────────────────────────────────────────────

async fn delete(client: &mut Socket, dm: &str) {
    let (event, answer) = client.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    assert_eq!(event, "dm-deleted", "{answer}");
}

async fn open(client: &mut Socket, other: u64) -> Value {
    let (event, answer) = client.ask("create-dm", json!({"targetUserId": user(other)}), &["dm-created", "dm-error"]).await;
    assert_eq!(event, "dm-created", "{answer}");
    answer
}

async fn history(client: &mut Socket, dm: &str, more: Value) -> Vec<String> {
    let mut request = json!({"channelId": dm, "limit": 50});
    for (key, value) in more.as_object().unwrap() {
        request[key] = value.clone();
    }
    let (event, answer) = client.ask("load-history", request, &["history-loaded", "history-error"]).await;
    assert_eq!(event, "history-loaded", "{answer}");
    ids(&answer["messages"])
}

async fn listed(s: &Server, person: u64, dm: &str) -> bool {
    let (status, body) = s.get("/channels", person).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body.to_string().contains(dm)
}

#[tokio::test]
async fn deleting_a_dm_removes_it_for_the_deleter_only() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let first = s.say(&dm, s.anna, "one").await;
    let second = s.say(&dm, s.ben, "two").await;
    let mut anna = s.socket(s.anna).await;
    let mut phone = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    let note = s.call("POST", &format!("/conversation-notes/{dm}"), s.anna, json!({"content": r#"{"title":"T","text":"shared"}"#})).await.1;
    delete(&mut anna, &dm).await;

    // Each of her devices is told, the other person is not.
    phone.first(&["dm-deleted"]).await;
    let heard = ben.drain().await;
    assert!(heard.iter().all(|event| !["dm-deleted", "channel-access-revoked"].contains(&event[0].as_str().unwrap())), "{heard:?}");
    assert!(!listed(&s, s.anna, &dm).await && listed(&s, s.ben, &dm).await);
    // He keeps everything.
    assert_eq!(history(&mut ben, &dm, json!({})).await, [first.clone(), second.clone()]);
    assert_eq!(ids(&s.get(&format!("/conversation-notes/{dm}"), s.ben).await.1["notes"]), [note["id"].as_str().unwrap()]);

    // For her it answers like the DM of two other people, on every way in.
    let foreign = s.dm(s.ben, s.outsider).await;
    for path in ["/messages/{}", "/channels/{}/reactions", "/conversation-notes/{}", "/forum/{}/threads", "/wiki/{}/pages",
        "/gallery/{}/works", "/incidents/{}", "/albums?scopeType=dm&scopeId={}", "/whiteboard/boards/channel:{}/document",
        "/conversation-bot-workspace/{}", "/e2ee/channels/{}"] {
        let mine = s.get(&path.replace("{}", &dm), s.anna).await;
        assert_eq!(mine.0, StatusCode::FORBIDDEN, "{path}: {}", mine.1);
        assert_eq!(mine, s.get(&path.replace("{}", &foreign), s.anna).await, "{path}");
    }
    assert_eq!(s.call("POST", &format!("/channels/{dm}/join"), s.anna, Value::Null).await.0, StatusCode::FORBIDDEN);
    assert_eq!(s.call("POST", "/messages", s.anna, json!({"channel_id": dm, "content": "hello"})).await.0, StatusCode::FORBIDDEN);
    for (event, answers) in [("load-history", ["history-loaded", "history-error"]), ("sync-newer", ["sync-newer-result", "sync-error"]),
        ("message", ["message-accepted", "message-error"]), ("whiteboard:join", ["whiteboard:joined", "whiteboard:error"])] {
        let request = json!({"channelId": dm, "boardId": format!("channel:{dm}"), "text": "x", "clientMessageId": "c"});
        assert_eq!(anna.ask(event, request, &answers).await.0, answers[1], "{event}");
    }
    assert_eq!(anna.ask("join-channel", json!(dm), &["channel-messages", "join-error"]).await.0, "join-error");
    let followed = s.call("POST", "/following/poll", s.anna, json!({"channels": [{"channelId": dm}]})).await.1;
    assert_eq!(followed["channels"], json!([]), "{followed}");

    // A new message does not bring it back, on no device, also after a restart.
    let (event, _) = ben.ask("message", json!({"channelId": dm, "text": "three", "clientMessageId": "c3"}), &["message-accepted", "message-error"]).await;
    assert_eq!(event, "message-accepted");
    ben.first(&["message"]).await;
    settle().await;
    assert!(anna.heard("message").await.is_empty() && phone.heard("message").await.is_empty());
    let again = s.after_a_crash().await;
    assert!(!listed(&again, s.anna, &dm).await && listed(&again, s.ben, &dm).await);
    let mut anna = again.socket(s.anna).await;
    assert_eq!(anna.ask("join-channel", json!(dm), &["channel-messages", "join-error"]).await.0, "join-error");
}

/// Everything a DM can hold, made by both people.
struct Things {
    message: String,
    note: String,
    thread: String,
    page: String,
    album: String,
    work: String,
    incident: String,
}

async fn fill(s: &Server, dm: &str, word: &str) -> Things {
    let message = s.say(dm, s.ben, word).await;
    s.state.wdb.add_reaction(&message, s.ben, "1F44D").await.unwrap();
    let post = |path: String, body: Value| async move {
        let (status, answer) = s.call("POST", &path, s.ben, body).await;
        assert_eq!(status, StatusCode::OK, "{path}: {answer}");
        answer
    };
    let text = |value: &Value| value.as_str().unwrap_or_else(|| panic!("{value}")).to_owned();
    let note = post(format!("/conversation-notes/{dm}"), json!({"content": json!({"title": word, "text": word}).to_string()})).await;
    let thread = post(format!("/forum/{dm}/threads"), json!({"title": word, "body": word})).await;
    let page = post(format!("/wiki/{dm}/pages"), json!({"title": word, "body": word})).await;
    let album = post("/albums".into(), json!({"scopeType": "dm", "scopeId": dm, "name": word})).await;
    let album = text(&album["album"]["id"]);
    post(format!("/albums/{album}/items"), json!({"attachmentUrl": "/uploads/a.png", "attachmentName": word})).await;
    let work = post(format!("/gallery/{dm}/works"), json!({"title": word, "caption": word, "attachmentUrl": "/uploads/a.png", "mimeType": "image/png", "category": "x", "isWip": false})).await;
    let incident = post(format!("/incidents/{dm}"), json!({"title": word, "description": word, "severity": "low"})).await;
    Things {
        message, note: text(&note["id"]), thread: text(&thread["post_id"]), page: text(&page["pageId"]), album,
        work: text(&work["work_id"]), incident: text(&incident["incident_id"]),
    }
}

#[tokio::test]
async fn a_reopened_dm_holds_nothing_from_before_the_delete_on_any_way_in() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let own = s.say(&dm, s.anna, "canary-old mine").await;
    let old = fill(&s, &dm, "canary-old").await;
    let board = json!({"version": 0, "elements": [{"text": "canary-old"}]});
    assert_eq!(s.call("PUT", &format!("/whiteboard/boards/channel:{dm}/document"), s.ben, board).await.0, StatusCode::OK);
    let mut anna = s.socket(s.anna).await;
    let mut tablet = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    delete(&mut anna, &dm).await;
    let between = s.say(&dm, s.ben, "canary-new while away").await;
    tablet.drain().await;
    let opened = open(&mut anna, s.ben).await;
    assert_eq!(opened["channelId"], json!(dm));
    // Her other device gets it back into its list; he hears nothing.
    tablet.first(&["dm-channel-added"]).await;
    assert!(ben.drain().await.iter().all(|event| event[0] != "dm-channel-added"));
    assert!(listed(&s, s.anna, &dm).await);

    let new = fill(&s, &dm, "canary-new").await;
    let fresh = [between.clone(), new.message.clone()];
    let clean = |place: &str, answer: &Value| assert!(!answer.to_string().contains("canary-old"), "{place}: {answer}");

    // Sockets: first list, history with and without a cursor, catch-up.
    let (_, first) = anna.ask("join-channel", json!(dm), &["channel-messages", "join-error"]).await;
    assert_eq!(ids(&first["messages"]), fresh, "{first}");
    clean("join-channel", &first);
    assert_eq!(history(&mut anna, &dm, json!({})).await, fresh);
    assert_eq!(history(&mut anna, &dm, json!({"limit": 1})).await, fresh[1..]);
    assert_eq!(history(&mut anna, &dm, json!({"beforeMessageId": between})).await, [""; 0]);
    assert_eq!(history(&mut anna, &dm, json!({"afterMessageId": own})).await, fresh);
    assert_eq!(history(&mut anna, &dm, json!({"beforeMessageId": old.message})).await, [""; 0]);
    s.state.session_messages.write().await.insert(dm.clone(), vec![
        json!({"id": own, "userId": user(s.anna), "text": "canary-old", "timestamp": 1}),
        json!({"id": "no-time", "userId": user(s.ben), "text": "canary-old"}),
    ]);
    let (_, sync) = anna.ask("sync-newer", json!({"channelId": dm}), &["sync-newer-result", "sync-error"]).await;
    assert_eq!(ids(&sync["messages"]), fresh, "{sync}");
    clean("sync-newer", &sync);
    s.state.session_messages.write().await.clear();

    // REST lists.
    for path in [format!("/messages/{dm}"), format!("/channels/{dm}/reactions"), format!("/conversation-notes/{dm}"),
        format!("/forum/{dm}/threads"), format!("/wiki/{dm}/pages"), format!("/albums?scopeType=dm&scopeId={dm}"),
        format!("/gallery/{dm}/works"), format!("/incidents/{dm}")] {
        let (status, hers) = s.get(&path, s.anna).await;
        assert_eq!(status, StatusCode::OK, "{path}: {hers}");
        clean(&path, &hers);
        assert!(!hers.to_string().contains(&old.message), "{path}: {hers}");
        let (_, his) = s.get(&path, s.ben).await;
        assert!(his.to_string().len() > hers.to_string().len(), "{path}: he lost something: {his}");
        let expected = if path.ends_with("reactions") { new.message.as_str() } else { "canary-new" };
        assert!(hers.to_string().contains(expected), "{path}: something new is missing: {hers}");
    }
    let followed = s.call("POST", "/following/poll", s.anna, json!({"channels": [{"channelId": dm, "limit": 50}]})).await.1;
    clean("following", &followed);

    // By an id she still knows: like something that never was.
    for (path, status) in [
        (format!("/forum/{dm}/threads/{}/posts", old.thread), StatusCode::OK),
        (format!("/wiki/{dm}/pages/{}", old.page), StatusCode::NOT_FOUND),
        (format!("/wiki/{dm}/pages/{}/revisions", old.page), StatusCode::NOT_FOUND),
        (format!("/albums/{}", old.album), StatusCode::NOT_FOUND),
        (format!("/albums/{}/items", old.album), StatusCode::NOT_FOUND),
        (format!("/gallery/{dm}/works/{}", old.work), StatusCode::NOT_FOUND),
        (format!("/gallery/{dm}/works/{}/feedback", old.work), StatusCode::NOT_FOUND),
        (format!("/incidents/{dm}/{}", old.incident), StatusCode::NOT_FOUND),
        (format!("/whiteboard/boards/channel:{dm}/document"), StatusCode::FORBIDDEN),
        (format!("/whiteboard/boards/{dm}/document"), StatusCode::FORBIDDEN),
        (format!("/whiteboard/boards/channel:{dm}/fonts"), StatusCode::FORBIDDEN),
    ] {
        let (answered, hers) = s.get(&path, s.anna).await;
        assert_eq!(answered, status, "{path}: {hers}");
        clean(&path, &hers);
        assert_eq!(s.get(&path, s.ben).await.0, if path.contains(&format!("boards/{dm}/")) { StatusCode::NOT_FOUND } else { StatusCode::OK }, "{path}: he lost it");
    }
    for (method, path, body) in [
        ("PUT", format!("/conversation-notes/{dm}/{}", old.note), json!({"content": r#"{"title":"t","text":"t"}"#, "revision": 1})),
        ("PUT", format!("/wiki/{dm}/pages/{}", old.page), json!({"expectedUpdatedAtMicros": 0, "title": "t", "body": "t"})),
        ("POST", format!("/forum/{dm}/threads/{}/posts", old.thread), json!({"body": "t"})),
        ("POST", format!("/forum/{dm}/threads/{t}/posts/{t}/vote", t = old.thread), json!({"direction": "up"})),
        ("POST", format!("/albums/{}/items", old.album), json!({"attachmentUrl": "/uploads/b.png", "attachmentName": "b"})),
    ] {
        let (status, answer) = s.call(method, &path, s.anna, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}: {answer}");
        clean(&path, &answer);
    }
    assert_eq!(s.call("PUT", &format!("/whiteboard/boards/channel:{dm}/document"), s.anna, json!({"version": 1, "elements": []})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(anna.ask("whiteboard:join", json!({"boardId": format!("channel:{dm}")}), &["whiteboard:joined", "whiteboard:error"]).await.0, "whiteboard:error");
    let report = s.call("POST", "/server-center/reports", s.anna, json!({"channelId": dm, "messageId": old.message, "reason": "spam"})).await;
    assert_eq!(report.0, StatusCode::NOT_FOUND, "{}", report.1);

    // Her own old message too: it is not in the chat for her.
    for (event, error, extra) in [("edit-message", "edit-error", json!({"newText": "x"})), ("toggle-pin-message", "pin-error", json!({})),
        ("delete-message", "delete-error", json!({})), ("add-emoji-reaction", "reaction-error", json!({"emojiId": "1F44D"}))] {
        for message in [&own, &old.message] {
            let mut request = extra.clone();
            request["channelId"] = json!(dm);
            request["messageId"] = json!(message);
            anna.emit(event, request).await;
            let (_, answer) = anna.first(&[error]).await;
            assert_eq!(answer["error"], "Message not found in channel", "{event}");
        }
    }

    // What he does with an old message does not reach her; a new one does.
    ben.emit("join-channel", json!(dm)).await;
    ben.first(&["channel-messages"]).await;
    anna.drain().await;
    for (message, reaches) in [(&old.message, false), (&new.message, true)] {
        for (event, answer, extra) in [("edit-message", "message-edited", json!({"newText": "canary-old, edited"})),
            ("toggle-pin-message", "message-pinned", json!({})), ("add-emoji-reaction", "emoji-reaction-added", json!({"emojiId": "1F680"})),
            ("remove-emoji-reaction", "emoji-reaction-removed", json!({"emojiId": "1F680"}))] {
            let mut request = extra;
            request["channelId"] = json!(dm);
            request["messageId"] = json!(message);
            ben.ask(event, request, &[answer]).await;
            settle().await;
            assert_eq!(anna.heard(answer).await.len(), usize::from(reaches), "{event} of {message}");
        }
    }
    // A quote of an old message arrives without the quote, live and later.
    for (quoted, kept) in [(json!(old.message), false), (json!("never-was"), false), (json!({"id": old.message, "text": "canary-old"}), false), (json!(between), true)] {
        ben.ask("message", json!({"channelId": dm, "text": "answer", "clientMessageId": "q", "replyTo": quoted}), &["message-accepted"]).await;
        assert_eq!(ben.first(&["message"]).await.1["message"]["replyTo"], quoted, "he sees his quote");
        let (_, heard) = anna.first(&["message"]).await;
        assert_eq!(heard["message"]["replyTo"] == quoted, kept, "{heard}");
        clean("live quote", &heard);
    }
    let (_, loaded) = anna.ask("load-history", json!({"channelId": dm}), &["history-loaded"]).await;
    assert!(!loaded.to_string().contains(&old.message) && !loaded.to_string().contains("\"replyTo\":{"), "{loaded}");
    assert!(!s.get(&format!("/messages/{dm}"), s.anna).await.1.to_string().contains(&old.message));
    // He still has all of it.
    assert!(history(&mut ben, &dm, json!({})).await.contains(&old.message));
}

#[tokio::test]
async fn a_live_dm_starts_empty_for_the_person_who_deleted_it() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let retention = format!("/channels/{dm}/retention");
    assert_eq!(s.call("PUT", &retention, s.ben, json!({"retention": "live"})).await.0, StatusCode::OK);
    let mut anna = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    ben.ask("message", json!({"channelId": dm, "text": "canary-old", "clientMessageId": "1"}), &["message-accepted"]).await;
    delete(&mut anna, &dm).await;
    open(&mut anna, s.ben).await;
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    ben.ask("message", json!({"channelId": dm, "text": "canary-new", "clientMessageId": "2"}), &["message-accepted"]).await;
    anna.drain().await;
    anna.emit("join-channel", json!(dm)).await;
    for event in ["channel-messages", "live-buffer-snapshot"] {
        let (_, seen) = anna.first(&[event]).await;
        assert!(seen.to_string().contains("canary-new") && !seen.to_string().contains("canary-old"), "{event}: {seen}");
    }
    let (_, seen) = anna.ask("load-history", json!({"channelId": dm}), &["history-loaded"]).await;
    assert!(seen.to_string().contains("canary-new") && !seen.to_string().contains("canary-old"), "{seen}");
}

/// Nothing of the DM is left for anyone, in memory or in the side files.
async fn assert_erased(s: &Server, dm: &str, messages: &[String]) {
    assert!(s.state.wdb.get_channel(dm).await.unwrap().is_none(), "the DM is still there");
    for message in messages {
        assert!(s.state.wdb.get_message_typed(message).await.unwrap().is_none_or(|stored| stored.is_deleted), "{message} is still there");
    }
    assert!(!wabidb::projections::keep_times::all(s.state.wdb.engine().projection_state()).unwrap().contains_key(dm));
    assert!(s.state.conversation_hidden.marks(dm).unwrap().is_empty());
    assert!(s.state.session_messages.read().await.get(dm).is_none());
    for file in ["conversation_notes.json", "conversation_hidden.json", "conversation_bot_workspace.json"] {
        let text = std::fs::read_to_string(s.file(file)).unwrap_or_default();
        assert!(!text.contains(dm), "{file}: {text}");
    }
}

#[tokio::test]
async fn when_the_second_person_deletes_it_everything_is_erased() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let old = fill(&s, &dm, "canary-old").await;
    let board = json!({"version": 0, "elements": [{"text": "canary-old"}]});
    let board_path = format!("/whiteboard/boards/channel:{dm}/document");
    assert_eq!(s.call("PUT", &board_path, s.ben, board).await.0, StatusCode::OK);
    assert_eq!(s.call("PUT", &format!("/channels/{dm}/retention"), s.ben, json!({"retention": "7d"})).await.0, StatusCode::OK);
    assert_eq!(s.call("PUT", &format!("/conversation-bot-workspace/{dm}"), s.ben, json!({"allowed": true})).await.0, StatusCode::OK);
    let uploads = std::path::PathBuf::from(&s.state.config.uploads_dir);
    let file = s.upload(&dm, s.ben, b"canary-old").await;
    let mut anna = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    delete(&mut anna, &dm).await;
    assert!(uploads.join(&file).exists());
    assert!(history(&mut ben, &dm, json!({})).await.contains(&old.message));
    delete(&mut ben, &dm).await;
    assert_erased(&s, &dm, &[old.message.clone()]).await;
    assert!(!uploads.join(&file).exists() && s.state.upload_registry.is_revoked(&file).await);

    // A new chat of the same two starts empty, for both, on every surface.
    open(&mut anna, s.ben).await;
    // New DMs wait for encryption; the older routes answer all the same.
    for person in [s.anna, s.ben] {
        for path in [format!("/messages/{dm}"), format!("/channels/{dm}/reactions"), format!("/conversation-notes/{dm}"),
            format!("/forum/{dm}/threads"), format!("/forum/{dm}/threads/{}/posts", old.thread), format!("/wiki/{dm}/pages"),
            format!("/albums?scopeType=dm&scopeId={dm}"), format!("/gallery/{dm}/works"), format!("/incidents/{dm}"), board_path.clone()] {
            let (status, answer) = s.get(&path, person).await;
            assert_eq!(status, StatusCode::OK, "{path}: {answer}");
            assert!(!answer.to_string().contains("canary-old"), "{path}: {answer}");
        }
        assert_eq!(s.get(&format!("/albums/{}", old.album), person).await.0, StatusCode::NOT_FOUND);
        assert_eq!(s.get(&format!("/wiki/{dm}/pages/{}", old.page), person).await.0, StatusCode::NOT_FOUND);
        assert_eq!(s.get(&format!("/conversation-bot-workspace/{dm}"), person).await.1, json!({"allowed": false}));
    }
    assert!(history(&mut ben, &dm, json!({})).await.is_empty());
    // A new DM waits for encryption as before.
    let refused = s.call("POST", "/messages", s.anna, json!({"channel_id": dm, "content": "readable"})).await;
    assert_eq!(refused.0, StatusCode::FORBIDDEN, "{}", refused.1);
}

#[tokio::test]
async fn deleting_reopening_and_deleting_in_turns_never_erases_what_somebody_keeps() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let old = s.say(&dm, s.ben, "before both").await;
    let note = s.call("POST", &format!("/conversation-notes/{dm}"), s.ben, json!({"content": r#"{"title":"T","text":"old"}"#})).await.1;
    let mut anna = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    delete(&mut anna, &dm).await;
    let middle = s.say(&dm, s.ben, "after her delete").await;
    open(&mut anna, s.ben).await;
    delete(&mut ben, &dm).await;
    // She still has the chat, from her own delete on.
    assert_eq!(history(&mut anna, &dm, json!({})).await, [middle.clone()]);
    // What neither of them sees goes with the next sweep, and nothing else.
    let now = chrono::Utc::now().timestamp_micros();
    conversation_erase::finish_pending(&s.state).await;
    sweep(&s.state, &dm, now).await;
    assert!(s.state.wdb.get_message_typed(&old).await.unwrap().unwrap().is_deleted);
    assert!(!s.state.wdb.get_message_typed(&middle).await.unwrap().unwrap().is_deleted);
    assert!(!std::fs::read_to_string(s.file("conversation_notes.json")).unwrap().contains(note["id"].as_str().unwrap()));
    assert_eq!(history(&mut anna, &dm, json!({})).await, [middle.clone()]);
    // He opens it again: nothing from before his delete. Then she deletes: he keeps it.
    open(&mut ben, s.anna).await;
    assert!(history(&mut ben, &dm, json!({})).await.is_empty());
    let last = s.say(&dm, s.ben, "last").await;
    delete(&mut anna, &dm).await;
    assert_eq!(history(&mut ben, &dm, json!({})).await, [last.clone()]);
    delete(&mut ben, &dm).await;
    assert_erased(&s, &dm, &[old, middle, last]).await;
}

/// One pass of the retention sweep.
async fn sweep(state: &AppState, dm: &str, now: i64) {
    retention_policy::sweep(state, Some(dm), now, &mut Default::default()).await.unwrap();
}

#[tokio::test]
async fn both_deleting_at_the_same_moment_erases_once() {
    for _ in 0..5 {
        let s = Server::start().await;
        let dm = s.dm(s.anna, s.ben).await;
        let message = s.say(&dm, s.ben, "x").await;
        let mut anna = s.socket(s.anna).await;
        let mut ben = s.socket(s.ben).await;
        tokio::join!(delete(&mut anna, &dm), delete(&mut ben, &dm));
        assert_erased(&s, &dm, &[message]).await;
        assert_erased(&s.after_a_crash().await, &dm, &[]).await;
    }
}

#[tokio::test]
async fn a_message_on_its_way_is_hidden_or_refused_and_never_left_behind() {
    for round in 0..12 {
        let s = Server::start().await;
        let dm = s.dm(s.anna, s.ben).await;
        let mut anna = s.socket(s.anna).await;
        let mut ben = s.socket(s.ben).await;
        let mut writer = s.socket(s.ben).await;
        let send = async {
            tokio::time::sleep(std::time::Duration::from_micros(round * 300)).await;
            writer.ask("message", json!({"channelId": dm, "text": "on its way", "clientMessageId": "w"}), &["message-accepted", "message-error"]).await
        };
        let ((sent, answer), ()) = tokio::join!(send, delete(&mut anna, &dm));
        assert_eq!(sent, "message-accepted", "the other person still writes: {answer}");
        // Delivered before the delete, or not at all: never after it.
        settle().await;
        let id = answer["messageId"].as_str().unwrap().to_owned();
        assert!(anna.heard("message").await.is_empty(), "round {round}: it came after the delete");
        open(&mut anna, s.ben).await;
        let hers = history(&mut anna, &dm, json!({})).await;
        let written = s.state.wdb.get_message_typed(&id).await.unwrap().unwrap().created_at_micros;
        let mark = s.state.conversation_hidden.mark(&dm, s.anna as i64).unwrap().unwrap();
        assert_eq!(hers.contains(&id), written >= mark.hidden_before_micros, "round {round}");

        // The last person deletes while a message is sent: it is erased or refused.
        delete(&mut anna, &dm).await;
        let send = async {
            tokio::time::sleep(std::time::Duration::from_micros(round * 300)).await;
            writer.ask("message", json!({"channelId": dm, "text": "too late", "clientMessageId": "l"}), &["message-accepted", "message-error"]).await
        };
        let ((_, answer), ()) = tokio::join!(send, delete(&mut ben, &dm));
        let left: Vec<String> = answer["messageId"].as_str().map(String::from).into_iter().chain([id]).collect();
        assert_erased(&s, &dm, &left).await;
    }
}

#[tokio::test]
async fn a_crash_between_the_steps_leaves_nothing_half_there() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let old = fill(&s, &dm, "canary-old").await;
    let both = [s.anna, s.ben];
    let before = chrono::Utc::now().timestamp_micros() + 1;
    // 1: the mark of the second person is saved and nothing else happened.
    s.state.conversation_hidden.delete_for(&dm, &both, before, &BTreeSet::new()).unwrap();
    let marked = s.after_a_crash().await;
    for person in both {
        assert!(!listed(&marked, person, &dm).await);
        assert_eq!(marked.get(&format!("/messages/{dm}"), person).await.0, StatusCode::FORBIDDEN);
    }
    conversation_erase::finish_pending(&marked.state).await;
    assert_erased(&marked, &dm, &[old.message.clone()]).await;

    // 2: the messages went, the rest did not. Opening a new chat finishes it first.
    let cleared = s.after_a_crash().await;
    cleared.state.wdb.clear_channel_messages(&dm, s.ben).await.unwrap();
    let cleared = cleared.after_a_crash().await;
    let mut anna = cleared.socket(s.anna).await;
    open(&mut anna, s.ben).await;
    assert_eq!(cleared.get(&format!("/conversation-notes/{dm}"), s.anna).await.1["notes"], json!([]));
    assert_eq!(cleared.get(&format!("/forum/{dm}/threads"), s.ben).await.1["threads"], json!([]));
    assert!(cleared.state.conversation_hidden.marks(&dm).unwrap().is_empty());
    assert!(listed(&cleared, s.ben, &dm).await);

    // 3: the DM itself went, its marks and notes did not.
    let gone = s.after_a_crash().await;
    gone.state.wdb.delete_channel(&dm, s.ben).await.unwrap();
    let gone = gone.after_a_crash().await;
    conversation_erase::finish_pending(&gone.state).await;
    assert_erased(&gone, &dm, &[old.message.clone()]).await;
    // Again: nothing to do, nothing breaks.
    conversation_erase::finish_pending(&gone.state).await;
}

/// A server whose database is from before the DM, with the newer files beside it: an
/// older backup put back by half, for example.
#[tokio::test]
async fn a_database_that_does_not_know_a_dm_erases_only_what_both_deleted() {
    let s = Server::start().await;
    let older = s.after_a_crash().await;
    let kept = s.dm(s.anna, s.ben).await;
    let gone = s.dm(s.anna, s.outsider).await;
    let mut files = Vec::new();
    for dm in [&kept, &gone] {
        files.push(s.upload(dm, s.anna, b"canary").await);
        let note = json!({"content": r#"{"title":"T","text":"canary"}"#});
        assert_eq!(s.call("POST", &format!("/conversation-notes/{dm}"), s.anna, note).await.0, StatusCode::OK);
    }
    let now = chrono::Utc::now().timestamp_micros();
    s.state.conversation_hidden.delete_for(&kept, &[s.anna], now, &BTreeSet::new()).unwrap();
    s.state.conversation_hidden.delete_for(&gone, &[s.anna, s.outsider], now, &BTreeSet::new()).unwrap();

    let database = older.file("wabidb");
    let wrong = s.with_database(&database).await;
    assert!(wrong.state.wdb.get_channel(&kept).await.unwrap().is_none());
    conversation_erase::finish_pending(&wrong.state).await;
    let on_disk = |file: &str| std::path::Path::new(&wrong.state.config.uploads_dir).join(file).exists();
    assert_eq!([on_disk(&files[0]), on_disk(&files[1])], [true, false]);
    assert!(!wrong.state.upload_registry.is_revoked(&files[0]).await);
    let notes = std::fs::read_to_string(wrong.file("conversation_notes.json")).unwrap();
    assert!(notes.contains(&kept) && !notes.contains(&gone), "{notes}");
    assert_erased(&wrong, &gone, &[]).await;

    // The right database is there again: he has everything, and for her it is deleted.
    let right = wrong.with_database(&s.file("wabidb")).await;
    assert!(listed(&right, s.ben, &kept).await && !listed(&right, s.anna, &kept).await);
    assert!(std::path::Path::new(&right.state.config.uploads_dir).join(&files[0]).exists());
    assert!(!right.state.upload_registry.is_revoked(&files[0]).await);
    assert_eq!(ids(&right.get(&format!("/conversation-notes/{kept}"), s.ben).await.1["notes"]).len(), 1);
}

#[tokio::test]
async fn an_erase_that_fails_is_told_as_deleted_and_finished_later() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let message = s.say(&dm, s.ben, "x").await;
    let mut anna = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    delete(&mut anna, &dm).await;
    std::fs::write(s.file("conversation_notes.json"), "damaged").unwrap();
    delete(&mut ben, &dm).await;
    assert!(!listed(&s, s.ben, &dm).await);
    assert_eq!(s.get(&format!("/messages/{dm}"), s.ben).await.0, StatusCode::FORBIDDEN);
    // Nothing new is made over the remains.
    let (event, _) = ben.ask("create-dm", json!({"targetUserId": user(s.anna)}), &["dm-created", "dm-error"]).await;
    assert_eq!(event, "dm-error");
    std::fs::remove_file(s.file("conversation_notes.json")).unwrap();
    conversation_erase::finish_pending(&s.state).await;
    assert_erased(&s, &dm, &[message]).await;
}

#[tokio::test]
async fn a_damaged_file_closes_every_dm_and_is_never_written_over() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    s.say(&dm, s.ben, "canary").await;
    // While the server runs it still knows; only a new delete is refused.
    std::fs::write(s.file("conversation_hidden.json"), "{ damaged").unwrap();
    let mut anna = s.socket(s.anna).await;
    let (event, answer) = anna.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    assert_eq!((event.as_str(), answer["error"].as_str().unwrap()), ("dm-error", "Failed to delete DM"));
    assert_eq!(history(&mut anna, &dm, json!({})).await.len(), 1);

    let s2 = s.after_a_crash().await;
    let room = s2.state.wdb.create_channel("open", ChannelKind::Text, s.owner, false).await.unwrap();
    assert!(!listed(&s2, s.anna, &dm).await, "the DM is left out");
    assert!(listed(&s2, s.anna, &room).await, "the other rooms stay");
    let mut anna = s2.socket(s.anna).await;
    for (event, request, answers) in [("load-history", json!({"channelId": dm}), ["history-loaded", "history-error"]),
        ("join-channel", json!(dm), ["channel-messages", "join-error"]), ("create-dm", json!({"targetUserId": user(s.ben)}), ["dm-created", "dm-error"]),
        ("delete-dm", json!({"channelId": dm}), ["dm-deleted", "dm-error"])] {
        assert_eq!(anna.ask(event, request, &answers).await.0, answers[1], "{event}");
    }
    let (status, answer) = s2.get(&format!("/messages/{dm}"), s.anna).await;
    assert!(status.is_server_error() && !answer.to_string().contains("canary"), "{status} {answer}");
    conversation_erase::finish_pending(&s2.state).await;
    assert_eq!(std::fs::read_to_string(s2.file("conversation_hidden.json")).unwrap(), "{ damaged");
}

#[tokio::test]
async fn only_the_two_people_delete_a_dm_and_nobody_gains_a_view_by_it() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let message = s.say(&dm, s.ben, "canary").await;
    for stranger in [s.owner, s.admin, s.outsider, s.guest] {
        let mut client = s.socket(stranger).await;
        let (event, answer) = client.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
        assert_eq!((event.as_str(), answer["error"].as_str().unwrap()), ("dm-error", "Channel access denied"));
    }
    let mut anna = s.socket(s.anna).await;
    let group = "group-x";
    s.state.wdb.create_group(group, "g", s.anna, &[s.anna, s.ben]).await.unwrap();
    assert_eq!(anna.ask("delete-dm", json!({"channelId": group}), &["dm-deleted", "dm-error"]).await.0, "dm-error");
    delete(&mut anna, &dm).await;
    for stranger in [s.owner, s.admin, s.outsider, s.guest] {
        assert_eq!(s.get(&format!("/messages/{dm}"), stranger).await.0, StatusCode::FORBIDDEN);
        assert!(!listed(&s, stranger, &dm).await);
    }
    assert!(!s.state.wdb.get_message_typed(&message).await.unwrap().unwrap().is_deleted);
}

#[tokio::test]
async fn a_dm_with_a_bot_is_erased_at_once() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.bot).await;
    let message = s.say(&dm, s.anna, "canary").await;
    assert_eq!(s.get(&format!("/messages/{dm}"), s.bot).await.0, StatusCode::OK);
    let mut anna = s.socket(s.anna).await;
    delete(&mut anna, &dm).await;
    assert_erased(&s, &dm, &[message]).await;
    assert_eq!(s.get(&format!("/messages/{dm}"), s.bot).await.0, StatusCode::FORBIDDEN);
    open(&mut anna, s.bot).await;
    assert_eq!(s.get(&format!("/messages/{dm}"), s.bot).await.1["messages"], json!([]));
}

// ── 25: direct file offers ──────────────────────────────────────────────────

async fn befriend(s: &Server, one: u64, other: u64, state: FriendState) {
    let row = FriendRelationship::new(one, other, one, state, chrono::Utc::now().timestamp_micros());
    s.state.wdb.save_friend_relationship(one, &row).await.unwrap();
}

/// Events of one client are handled side by side. Before "nothing came" can be
/// said, they need a moment to be done.
async fn settle() {
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
}

/// Offer a file; the refusal the sender got, if any.
async fn offer(sender: &mut Socket, target: &str) -> Option<Value> {
    sender.drain().await;
    sender.emit("p2p-offer", json!({"transferId": "t", "targetId": target, "offer": {"sdp": "x"}, "fileName": "a.txt", "fileSize": 1})).await;
    settle().await;
    sender.heard("p2p-error").await.pop()
}

#[tokio::test]
async fn direct_file_offers_follow_the_choice_of_the_person_they_are_for() {
    let s = Server::start().await;
    let mut anna = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    let mut guest = s.socket(s.guest).await;
    let mut owner = s.socket(s.owner).await;
    let to_ben = user(s.ben);
    let choose = |word: &'static str| s.call("PUT", "/file-offers/me", s.ben, json!({"allowFrom": word}));

    // Nothing saved: accepted friends. A DM she opened herself is not a friendship.
    assert_eq!(s.get("/file-offers/me", s.ben).await, (StatusCode::OK, json!({"allowFrom": "friends"})));
    open(&mut anna, s.ben).await;
    let refusal = offer(&mut anna, &to_ben).await.expect("a stranger was let through");
    assert_eq!(refusal["code"], "recipient_not_accepting");
    befriend(&s, s.anna, s.ben, FriendState::Pending).await;
    assert_eq!(offer(&mut anna, &to_ben).await, Some(refusal.clone()), "a request is not a friendship");
    // The same words for everyone who is not reached, whoever they are.
    s.state.wdb.delete_user(s.outsider).await.unwrap();
    for target in [user(987_654), user(s.outsider), user(s.guest), user(s.bot), "user-0".into(), "user-007".into(), "group-1".into()] {
        assert_eq!(offer(&mut anna, &target).await, Some(refusal.clone()), "{target}");
    }
    assert_eq!(offer(&mut guest, &to_ben).await, Some(refusal.clone()));
    assert_eq!(offer(&mut owner, &to_ben).await, Some(refusal.clone()), "rank gives nothing here");
    for event in ["p2p-answer", "p2p-ice-candidate"] {
        anna.emit(event, json!({"transferId": "t", "targetId": to_ben, "answer": {}, "candidate": {}})).await;
        settle().await;
    }
    let heard = ben.drain().await;
    assert!(heard.iter().all(|event| !event[0].as_str().unwrap().starts_with("p2p-")), "{heard:?}");

    befriend(&s, s.anna, s.ben, FriendState::Friends).await;
    assert_eq!(offer(&mut anna, &to_ben).await, None);
    assert_eq!(ben.first(&["p2p-offer"]).await.1["senderId"], json!(user(s.anna)));
    ben.emit("p2p-answer", json!({"transferId": "t", "targetId": user(s.anna), "answer": {"sdp": "y"}})).await;
    assert_eq!(anna.first(&["p2p-answer"]).await.1["senderId"], json!(to_ben));

    // Nobody: friends neither. Other own devices always.
    assert_eq!(choose("nobody").await, (StatusCode::OK, json!({"allowFrom": "nobody"})));
    assert_eq!(offer(&mut anna, &to_ben).await, Some(refusal.clone()));
    let mut tablet = s.socket(s.ben).await;
    assert_eq!(offer(&mut ben, &to_ben).await, None);
    tablet.first(&["p2p-offer"]).await;

    assert_eq!(choose("anybody").await.0, StatusCode::OK);
    for sender in [&mut owner, &mut guest] {
        tablet.drain().await;
        assert_eq!(offer(sender, &to_ben).await, None);
        tablet.first(&["p2p-offer"]).await;
    }
    // No longer friends, back to the default.
    assert_eq!(choose("friends").await.0, StatusCode::OK);
    befriend(&s, s.anna, s.ben, FriendState::Removed).await;
    assert_eq!(offer(&mut anna, &to_ben).await, Some(refusal));
    // Kept over a restart.
    assert_eq!(choose("nobody").await.0, StatusCode::OK);
    assert_eq!(s.after_a_crash().await.get("/file-offers/me", s.ben).await.1, json!({"allowFrom": "nobody"}));
}

#[tokio::test]
async fn the_file_offer_choice_belongs_to_the_person_and_damage_refuses_everyone_alike() {
    let s = Server::start().await;
    for stranger in [s.guest, s.bot] {
        assert_eq!(s.get("/file-offers/me", stranger).await.0, StatusCode::FORBIDDEN);
        assert_eq!(s.call("PUT", "/file-offers/me", stranger, json!({"allowFrom": "anybody"})).await.0, StatusCode::FORBIDDEN);
    }
    for body in [json!({"allowFrom": "conversations"}), json!({"allowFrom": "nobody", "userId": s.ben}), json!({}), json!([])] {
        assert_eq!(s.call("PUT", "/file-offers/me", s.anna, body.clone()).await.0, StatusCode::BAD_REQUEST, "{body}");
    }
    // One word this version does not know closes that account alone.
    std::fs::write(s.file("file_offer_policy.json"), json!({"users": {s.ben.to_string(): "family", s.anna.to_string(): "anybody"}}).to_string()).unwrap();
    let odd = s.after_a_crash().await;
    assert_eq!(odd.get("/file-offers/me", s.ben).await.1, json!({"allowFrom": "nobody"}));
    assert_eq!(odd.get("/file-offers/me", s.anna).await.1, json!({"allowFrom": "anybody"}));

    std::fs::write(s.file("file_offer_policy.json"), "damaged").unwrap();
    let s2 = s.after_a_crash().await;
    befriend(&s2, s.anna, s.ben, FriendState::Friends).await;
    let mut anna = s2.socket(s.anna).await;
    let mut ben = s2.socket(s.ben).await;
    let friend = offer(&mut anna, &user(s.ben)).await.expect("let through unchecked");
    assert_eq!(friend["code"], "authorization_unavailable");
    assert_eq!(offer(&mut anna, &user(987_654)).await, Some(friend));
    assert!(ben.heard("p2p-offer").await.is_empty());
    assert_eq!(s2.get("/file-offers/me", s.ben).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(s2.call("PUT", "/file-offers/me", s.ben, json!({"allowFrom": "nobody"})).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(std::fs::read_to_string(s2.file("file_offer_policy.json")).unwrap(), "damaged");
}

// ── 26: bots that work in a chat ────────────────────────────────────────────

/// Every write but chat that a bot key can try in a room, with its audit word.
async fn bot_writes(s: &Server, room: &str, made_by: u64) -> Vec<(&'static str, &'static str, String, Value)> {
    let things = {
        let post = |path: String, body: Value| async move {
            let (status, answer) = s.call("POST", &path, made_by, body).await;
            assert_eq!(status, StatusCode::OK, "{path}: {answer}");
            answer
        };
        let album = post("/albums".into(), json!({"scopeType": "channel", "scopeId": room, "name": "a"})).await["album"]["id"].as_str().unwrap().to_owned();
        let thread = post(format!("/forum/{room}/threads"), json!({"title": "t", "body": "b"})).await["post_id"].as_str().unwrap().to_owned();
        (album, thread)
    };
    let (album, thread) = things;
    vec![
        ("board_write", "PUT", format!("/whiteboard/boards/channel:{room}/document"), json!({"version": 0, "elements": []})),
        ("album_create", "POST", "/albums".into(), json!({"scopeType": "channel", "scopeId": room, "name": "bot album"})),
        ("album_item_add", "POST", format!("/albums/{album}/items"), json!({"attachmentUrl": "/uploads/b.png", "attachmentName": "b"})),
        ("forum_thread", "POST", format!("/forum/{room}/threads"), json!({"title": "bot", "body": "bot"})),
        ("forum_post", "POST", format!("/forum/{room}/threads/{thread}/posts"), json!({"body": "bot"})),
        ("wiki_create", "POST", format!("/wiki/{room}/pages"), json!({"title": "bot", "body": "bot"})),
        ("gallery_add", "POST", format!("/gallery/{room}/works"), json!({"title": "bot", "caption": "", "attachmentUrl": "/uploads/b.png", "mimeType": "image/png", "category": "x", "isWip": false})),
        ("incident_create", "POST", format!("/incidents/{room}"), json!({"title": "bot", "description": "bot", "severity": "low"})),
    ]
}

fn note(text: &str) -> Value {
    json!({"content": json!({"title": text, "text": text}).to_string()})
}

fn audit(s: &Server) -> String {
    std::fs::read_to_string(s.file("bot_audit.jsonl")).unwrap_or_default()
}

#[tokio::test]
async fn bots_work_in_a_private_chat_only_while_its_people_allow_it() {
    let s = Server::start().await;
    let group = "group-tools";
    s.state.wdb.create_group(group, "g", s.anna, &[s.anna, s.ben, s.bot]).await.unwrap();
    let switch = format!("/conversation-bot-workspace/{group}");
    let notes = format!("/conversation-notes/{group}");
    let mut writes = bot_writes(&s, group, s.anna).await;
    writes.push(("note_create", "POST", notes.clone(), note("bot")));
    let hers = s.call("POST", &notes, s.anna, note("hers")).await.1["id"].as_str().unwrap().to_owned();
    writes.push(("note_delete", "DELETE", format!("{notes}/{hers}"), json!({"revision": 1})));
    writes.push(("note_update", "PUT", format!("{notes}/{hers}"), json!({"content": note("x")["content"], "revision": 1})));

    assert_eq!(s.get(&switch, s.anna).await, (StatusCode::OK, json!({"allowed": false})));
    for (what, method, path, body) in &writes {
        let (status, answer) = s.call(method, path, s.bot, body.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{what}: {answer}");
        assert!(answer["error"].as_str().unwrap().contains("only when its members turn it on"), "{what}: {answer}");
        assert!(audit(&s).lines().any(|line| line.contains("workspace_write_refused") && line.contains(&format!("\"{what}\"")) && line.contains(group)), "{what}");
    }
    // It still reads, and nothing it tried is there.
    for path in [notes.clone(), format!("/forum/{group}/threads"), format!("/wiki/{group}/pages"), format!("/albums?scopeType=channel&scopeId={group}")] {
        let (status, answer) = s.get(&path, s.bot).await;
        assert_eq!(status, StatusCode::OK);
        assert!(!answer.to_string().contains("bot"), "{path}: {answer}");
    }

    // Who may change it.
    for stranger in [s.bot, s.guest, s.owner, s.admin, s.outsider] {
        assert_eq!(s.call("PUT", &switch, stranger, json!({"allowed": true})).await.0, StatusCode::FORBIDDEN, "{stranger}");
    }
    for body in [json!({"allowed": "yes"}), json!({"allowed": true, "more": 1}), json!({})] {
        assert_eq!(s.call("PUT", &switch, s.anna, body.clone()).await.0, StatusCode::BAD_REQUEST, "{body}");
    }
    s.restrict(group, s.ben).await;
    assert_eq!(s.call("PUT", &switch, s.ben, json!({"allowed": true})).await.0, StatusCode::FORBIDDEN);
    let room = s.state.wdb.create_channel("open", ChannelKind::Text, s.owner, false).await.unwrap();
    for person in [s.anna, s.bot] {
        s.state.wdb.add_channel_member(&room, person, MemberRole::Member).await.unwrap();
    }
    assert_eq!(s.call("PUT", &format!("/conversation-bot-workspace/{room}"), s.anna, json!({"allowed": true})).await.0, StatusCode::BAD_REQUEST);

    let mut ben = s.socket(s.ben).await;
    assert_eq!(s.call("PUT", &switch, s.anna, json!({"allowed": true})).await, (StatusCode::OK, json!({"allowed": true})));
    assert_eq!(ben.first(&["conversation-bot-workspace-updated"]).await.1, json!({"channelId": group, "allowed": true}));
    for (what, method, path, body) in writes.iter().filter(|write| !write.0.starts_with("note_") || write.0 == "note_create") {
        let (status, answer) = s.call(method, path, s.bot, body.clone()).await;
        assert_eq!(status, StatusCode::OK, "{what}: {answer}");
        assert!(audit(&s).lines().any(|line| line.contains("\"workspace_write\"") && line.contains(&format!("\"{what}\""))), "{what}");
    }
    // Somebody else's note stays theirs.
    assert_eq!(s.call("DELETE", &format!("{notes}/{hers}"), s.bot, json!({"revision": 1})).await.0, StatusCode::FORBIDDEN);

    let again = s.after_a_crash().await;
    assert_eq!(again.get(&switch, s.ben).await.1, json!({"allowed": true}));
    assert_eq!(s.call("PUT", &switch, s.anna, json!({"allowed": false})).await.0, StatusCode::OK);
    assert_eq!(s.call("POST", &notes, s.bot, note("late")).await.0, StatusCode::FORBIDDEN);
    // A community room does not ask it.
    for (what, method, path, body) in bot_writes(&s, &room, s.anna).await {
        let (status, answer) = s.call(method, &path, s.bot, body).await;
        assert_eq!(status, StatusCode::OK, "{what}: {answer}");
    }
}

/// A bot can put no file into a chat message, so a file it uploads there is work
/// on its own, and so is a call it opens.
#[tokio::test]
async fn a_bot_uploads_and_calls_in_a_private_chat_only_while_its_people_allow_it() {
    let s = Server::start().await;
    let group = "group-files";
    s.state.wdb.create_group(group, "g", s.anna, &[s.anna, s.ben, s.bot]).await.unwrap();
    let dm = s.dm(s.anna, s.bot).await;
    let [low, high] = if format!("user-{}", s.anna) < format!("user-{}", s.bot) { [s.anna, s.bot] } else { [s.bot, s.anna] };
    let direct = format!("dm:user-{low}:user-{high}");
    let file = |room: &str, album: bool| json!({"fileName": "b.txt", "fileSize": 0, "mimeType": "text/plain", "channelId": room, "forAlbum": album});
    let call = |id: &str, room: &str| json!({"session_id": id, "channel_id": room, "call_type": "audio-call", "max_participants": 2, "transport": "wabidb"});
    let tries = |room: &'static str| vec![
        ("file_upload", "/upload/resumable/init", file(room, false)),
        ("file_upload", "/upload/resumable/init", file(room, true)),
        ("call_start", "/calls/sessions", call(&format!("channel:{room}"), room)),
    ];
    let mut shut = tries(group);
    shut.push(("file_upload", "/upload/resumable/init", file(&dm, true)));
    shut.push(("call_start", "/calls/sessions", call(&direct, &dm)));
    let mut through = vec![];
    for (what, path, body) in shut {
        let (status, answer) = s.call("POST", path, s.bot, body.clone()).await;
        let refused = status == StatusCode::FORBIDDEN && answer["error"].as_str().is_some_and(|text| text.contains("only when its members turn it on"));
        let logged = audit(&s).lines().any(|line| line.contains("workspace_write_refused") && line.contains(&format!("\"{what}\"")));
        if !refused || !logged {
            through.push(format!("{body} -> {status} {answer}"));
        }
    }
    assert!(through.is_empty(), "the bot got past the switch:\n{}", through.join("\n"));
    assert!(s.state.wdb.get_call_session(&format!("channel:{group}")).await.unwrap().is_none());
    assert!(s.state.wdb.get_call_session(&direct).await.unwrap().is_none());

    // A person is not asked, and the bot may not join their call either.
    let started = call(&format!("channel:{group}"), group);
    assert_eq!(s.call("POST", "/calls/sessions", s.ben, started).await.0, StatusCode::OK);
    let join = format!("/calls/sessions/channel:{group}/join");
    let as_bot = json!({"stable_user_id": format!("user-{}", s.bot)});
    assert_eq!(s.call("POST", &join, s.bot, as_bot.clone()).await.0, StatusCode::FORBIDDEN);
    s.upload(group, s.ben, b"a person's").await;

    let switch = format!("/conversation-bot-workspace/{group}");
    assert_eq!(s.call("PUT", &switch, s.anna, json!({"allowed": true})).await.0, StatusCode::OK);
    let (_, opened) = s.call("POST", "/upload/resumable/init", s.bot, file(group, false)).await;
    let (id, token) = (opened["uploadId"].clone(), opened["uploadToken"].clone());
    assert!(id.is_string(), "{opened}");
    assert_eq!(s.call("POST", &join, s.bot, as_bot).await.0, StatusCode::OK);
    // Switched off between the start and the end of an upload: the file does not arrive.
    let finish = json!({"uploadId": id, "uploadToken": token});
    assert_eq!(s.call("PUT", &switch, s.anna, json!({"allowed": false})).await.0, StatusCode::OK);
    assert_eq!(s.call("POST", "/upload/resumable/complete", s.bot, finish.clone()).await.0, StatusCode::FORBIDDEN);
    assert_eq!(s.call("PUT", &switch, s.anna, json!({"allowed": true})).await.0, StatusCode::OK);
    assert_eq!(s.call("POST", "/upload/resumable/complete", s.bot, finish).await.0, StatusCode::OK);

    // Nor may it end a call it opened while it was allowed.
    let own = "group-own-call";
    s.state.wdb.create_group(own, "g", s.anna, &[s.anna, s.bot]).await.unwrap();
    let own_switch = format!("/conversation-bot-workspace/{own}");
    assert_eq!(s.call("PUT", &own_switch, s.anna, json!({"allowed": true})).await.0, StatusCode::OK);
    assert_eq!(s.call("POST", "/calls/sessions", s.bot, call(&format!("channel:{own}"), own)).await.0, StatusCode::OK);
    assert_eq!(s.call("PUT", &own_switch, s.anna, json!({"allowed": false})).await.0, StatusCode::OK);
    assert_eq!(s.call("POST", &format!("/calls/sessions/channel:{own}/end"), s.bot, Value::Null).await.0, StatusCode::FORBIDDEN);

    // A community room does not ask it.
    let room = s.state.wdb.create_channel("voice", ChannelKind::Voice, s.owner, false).await.unwrap();
    s.state.wdb.add_channel_member(&room, s.bot, MemberRole::Member).await.unwrap();
    assert_eq!(s.call("POST", "/calls/sessions", s.bot, call("free", &room)).await.0, StatusCode::OK);
    assert_eq!(s.call("POST", "/upload/resumable/init", s.bot, file(&room, false)).await.0, StatusCode::OK);
}

#[tokio::test]
async fn switching_bots_off_waits_for_a_write_that_was_let_in() {
    let s = Server::start().await;
    let group = "group-race";
    s.state.wdb.create_group(group, "g", s.anna, &[s.anna, s.bot]).await.unwrap();
    let switch = format!("/conversation-bot-workspace/{group}");
    let notes = format!("/conversation-notes/{group}");
    assert_eq!(s.call("PUT", &switch, s.anna, json!({"allowed": true})).await.0, StatusCode::OK);
    // A note is let in first and saved under this lock: held here, the bot's
    // write stands exactly between the two.
    let saving = s.state.retention_policy_lock.write().await;
    let off = async {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let mut off = std::pin::pin!(s.call("PUT", &switch, s.anna, json!({"allowed": false})));
        assert!(tokio::time::timeout(std::time::Duration::from_millis(400), &mut off).await.is_err(), "off was answered while a bot was still writing");
        drop(saving);
        assert_eq!(off.await.0, StatusCode::OK);
        s.get(&notes, s.anna).await.1["notes"].as_array().unwrap().len()
    };
    let (write, at_off) = tokio::join!(s.call("POST", &notes, s.bot, note("let in")), off);
    assert_eq!((write.0, at_off), (StatusCode::OK, 1));
    assert_eq!(s.call("POST", &notes, s.bot, note("too late")).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_damaged_switch_file_stops_bots_and_nobody_else() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.bot).await;
    std::fs::write(s.file("conversation_bot_workspace.json"), "damaged").unwrap();
    let s = s.after_a_crash().await;
    let notes = format!("/conversation-notes/{dm}");
    let switch = format!("/conversation-bot-workspace/{dm}");
    assert_eq!(s.call("POST", &notes, s.bot, note("bot")).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(s.call("POST", &notes, s.anna, note("hers")).await.0, StatusCode::OK);
    assert_eq!(s.get(&switch, s.anna).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(s.call("PUT", &switch, s.anna, json!({"allowed": true})).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(std::fs::read_to_string(s.file("conversation_bot_workspace.json")).unwrap(), "damaged");
}

#[tokio::test]
async fn a_new_dm_never_inherits_an_old_switch() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.bot).await;
    let switch = format!("/conversation-bot-workspace/{dm}");
    assert_eq!(s.call("PUT", &switch, s.anna, json!({"allowed": true})).await.0, StatusCode::OK);
    let kept = std::fs::read(s.file("conversation_bot_workspace.json")).unwrap();
    let mut anna = s.socket(s.anna).await;
    delete(&mut anna, &dm).await;
    // As if the cleanup had failed.
    std::fs::write(s.file("conversation_bot_workspace.json"), kept).unwrap();
    open(&mut anna, s.bot).await;
    assert_eq!(s.get(&switch, s.anna).await.1, json!({"allowed": false}));
    assert_eq!(s.call("POST", &format!("/conversation-notes/{dm}"), s.bot, note("bot")).await.0, StatusCode::FORBIDDEN);
    assert!(!std::fs::read_to_string(s.file("conversation_bot_workspace.json")).unwrap().contains(&dm));
}

// ── The lock order these changes rely on ────────────────────────────────────

/// A board save and a message in one DM took the same two locks in opposite
/// orders. Each could wait for the other, and with them the whole server.
#[tokio::test]
async fn a_board_save_and_a_message_in_one_dm_do_not_wait_for_each_other() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let ben = s.socket(s.ben).await;
    let gate = wabi_server::channel_access::publication_gate(&s.state, &dm).write().await;
    let path = format!("/whiteboard/boards/channel:{dm}/document");
    let both = async {
        let save = s.call("PUT", &path, s.anna, json!({"version": 0, "elements": []}));
        let send = async {
            // After the save asked for the room.
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            ben.emit("message", json!({"channelId": dm, "text": "hello", "clientMessageId": "m"})).await;
        };
        let release = async {
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            drop(gate);
        };
        tokio::join!(save, send, release).0
    };
    let (status, answer) = tokio::time::timeout(std::time::Duration::from_secs(10), both).await
        .expect("the board save and the message wait for each other");
    assert_eq!(status, StatusCode::OK, "{answer}");
}

/// The record of a direct call follows the DM of its two people: who deleted the
/// DM does not read an earlier call any more, and when both did nobody does.
#[tokio::test]
async fn an_ended_direct_call_is_not_read_after_its_dm_was_deleted() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let id = format!("dm:{}", dm.strip_prefix("dm-").unwrap().replacen("-user-", ":user-", 1));
    let start = json!({"session_id": id, "channel_id": dm, "call_type": "audio-call", "max_participants": 2, "transport": "wabidb"});
    let paths = [format!("/calls/sessions/{id}"), format!("/calls/sessions/{id}/participants")];
    let read = |who: u64| { let (s, paths) = (&s, &paths); async move {
        let mut found = vec![];
        for path in paths { found.push(s.get(path, who).await); }
        found
    }};
    let unused = s.get("/calls/sessions/channel:never-used", s.anna).await;
    assert_eq!(unused.0, StatusCode::NOT_FOUND);
    assert_eq!(s.call("POST", "/calls/sessions", s.anna, start.clone()).await.0, StatusCode::OK);
    assert_eq!(s.call("POST", &format!("/calls/sessions/{id}/join"), s.anna, json!({"stable_user_id": user(s.anna)})).await.0, StatusCode::OK);
    assert_eq!(s.call("POST", &format!("/calls/sessions/{id}/end"), s.anna, Value::Null).await.0, StatusCode::OK);
    for who in [s.anna, s.ben] {
        assert!(read(who).await.iter().all(|answer| answer.0 == StatusCode::OK));
    }

    let mut anna = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    delete(&mut anna, &dm).await;
    assert_eq!(read(s.anna).await, [unused.clone(), unused.clone()], "she deleted the DM");
    assert!(read(s.ben).await.iter().all(|answer| answer.0 == StatusCode::OK), "he keeps it");
    open(&mut anna, s.ben).await;
    assert_eq!(read(s.anna).await, [unused.clone(), unused.clone()], "opening it again brings nothing back");

    // A new call is there for both, also one that nobody ended, until both delete the DM.
    assert_eq!(s.call("POST", "/calls/sessions", s.ben, start.clone()).await.0, StatusCode::OK);
    assert!(read(s.anna).await.iter().all(|answer| answer.0 == StatusCode::OK));
    delete(&mut anna, &dm).await;
    delete(&mut ben, &dm).await;
    for who in [s.anna, s.ben] {
        assert_eq!(read(who).await, [unused.clone(), unused.clone()], "both deleted it");
    }
    open(&mut anna, s.ben).await;
    for who in [s.anna, s.ben] {
        assert_eq!(read(who).await, [unused.clone(), unused.clone()], "a new DM starts without it");
    }
    assert_eq!(s.call("POST", "/calls/sessions", s.anna, start).await.0, StatusCode::OK);
    assert!(read(s.ben).await.iter().all(|answer| answer.0 == StatusCode::OK));
}

struct Direct { id: String, start: Value }

fn direct(one: u64, other: u64) -> Direct {
    let mut pair = [user(one), user(other)];
    pair.sort();
    let id = format!("dm:{}:{}", pair[0], pair[1]);
    let start = json!({"session_id": id, "channel_id": "hint", "call_type": "audio-call", "max_participants": 2, "transport": "wabidb"});
    Direct { id, start }
}

impl Direct {
    async fn enter(&self, s: &Server, who: u64) {
        assert_eq!(s.call("POST", "/calls/sessions", who, self.start.clone()).await.0, StatusCode::OK);
        assert_eq!(s.call("POST", &format!("/calls/sessions/{}/join", self.id), who, json!({"stable_user_id": user(who)})).await.0, StatusCode::OK);
    }
    async fn leave(&self, s: &Server, who: u64) {
        assert_eq!(s.call("POST", &format!("/calls/sessions/{}/leave", self.id), who, Value::Null).await.0, StatusCode::OK);
    }
    async fn say(&self, s: &Server, who: u64, text: &str) {
        let signal = json!({"signal_type": "offer", "target_user_id": null, "payload": text});
        assert_eq!(s.call("POST", &format!("/calls/sessions/{}/signals", self.id), who, signal).await.0, StatusCode::OK);
    }
    async fn read(&self, s: &Server, who: u64) -> Vec<(StatusCode, Value)> {
        let mut found = vec![];
        for part in ["", "/participants", "/signals"] {
            found.push(s.get(&format!("/calls/sessions/{}{part}", self.id), who).await);
        }
        found
    }
    async fn is_gone(&self, s: &Server, who: u64, when: &str) {
        for answer in self.read(s, who).await {
            assert_eq!(answer.0, StatusCode::NOT_FOUND, "{when}: {}", answer.1);
        }
    }
}

/// The app only creates, joins and leaves; it never says that a call is over.
#[tokio::test]
async fn a_direct_call_the_way_the_app_makes_it_leaves_no_record_behind_its_dm() {
    use wabi_server::socketio::{dm_link_forget, dm_link_remember};
    let s = Server::start().await;
    let (a, b) = (user(s.anna), user(s.ben));
    let call = direct(s.anna, s.ben);

    // Without a DM: there while they talk, gone afterwards.
    dm_link_remember(&a, &b);
    for who in [s.anna, s.ben] { call.enter(&s, who).await; }
    assert!(call.read(&s, s.anna).await.iter().all(|answer| answer.0 == StatusCode::OK));
    for who in [s.anna, s.ben] { call.leave(&s, who).await; }
    dm_link_forget(&a, &b);
    for who in [s.anna, s.ben] { call.is_gone(&s, who, "no DM").await; }

    // Ben says something, and the app of Anna is closed without leaving. She deletes the DM.
    let dm = s.dm(s.anna, s.ben).await;
    dm_link_remember(&a, &b);
    for who in [s.anna, s.ben] { call.enter(&s, who).await; }
    call.say(&s, s.ben, "OLD-CALL").await;
    call.leave(&s, s.ben).await;
    dm_link_forget(&a, &b);
    let mut anna = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    delete(&mut anna, &dm).await;
    call.is_gone(&s, s.anna, "she deleted the DM").await;
    assert_eq!(call.read(&s, s.ben).await[0].0, StatusCode::OK, "he keeps it");
    // Their next call brings nothing of it back.
    dm_link_remember(&a, &b);
    for who in [s.anna, s.ben] { call.enter(&s, who).await; }
    let signals = call.read(&s, s.anna).await.pop().unwrap();
    assert_eq!(signals, (StatusCode::OK, json!({"signals": []})));

    // Both delete the DM while they talk. The call goes on, and then nothing is left.
    open(&mut anna, s.ben).await;
    for client in [&mut anna, &mut ben] { delete(client, &dm).await; }
    assert!(s.state.wdb.get_channel(&dm).await.unwrap().is_none());
    call.say(&s, s.anna, "still here").await;
    for who in [s.anna, s.ben] { call.leave(&s, who).await; }
    dm_link_forget(&a, &b);
    for who in [s.anna, s.ben] { call.is_gone(&s, who, "both deleted the DM during the call").await; }
    // A new DM and a new call: its own record, with its own beginning.
    let before = s.state.wdb.get_call_session(&call.id).await.unwrap().unwrap().started_at_micros;
    open(&mut anna, s.ben).await;
    call.is_gone(&s, s.anna, "a new DM").await;
    for who in [s.anna, s.ben] { call.enter(&s, who).await; }
    assert!(s.state.wdb.get_call_session(&call.id).await.unwrap().unwrap().started_at_micros > before);
}

/// A guest is called by a member it shares no room with. Its app opens the record
/// while it still rings, before it answers.
#[tokio::test]
async fn a_guest_can_answer_a_member_it_shares_no_room_with() {
    let s = Server::start().await;
    let call = direct(s.anna, s.guest);
    assert_eq!(s.call("POST", "/calls/sessions", s.guest, call.start.clone()).await.0, StatusCode::NOT_FOUND, "nobody called");
    let anna = s.socket(s.anna).await;
    let mut guest = s.socket(s.guest).await;
    anna.emit("call-initiate", json!({"targetUserId": user(s.guest)})).await;
    guest.first(&["call-incoming"]).await;
    call.enter(&s, s.guest).await;
    guest.emit("call-answer", json!({"callerId": user(s.anna), "targetUserId": user(s.anna)})).await;
    call.enter(&s, s.anna).await;
}

#[tokio::test]
async fn a_deleted_dm_is_erased_when_many_of_its_files_are_named_elsewhere() {
    let s = Server::start().await;
    let (dm, other) = (s.dm(s.anna, s.ben).await, s.dm(s.anna, s.outsider).await);
    let mut files = Vec::new();
    for _ in 0..45 {
        files.push(s.upload(&dm, s.anna, b"a file").await);
    }
    // 43 of them, more than one turn takes, stand in a note of another chat.
    let text = json!({"title": "T", "text": files[..43].join(" ")}).to_string();
    let (status, note) = s.call("POST", &format!("/conversation-notes/{other}"), s.anna, json!({"content": text})).await;
    assert_eq!(status, StatusCode::OK, "{note}");
    for person in [s.anna, s.ben] {
        delete(&mut s.socket(person).await, &dm).await;
    }
    tokio::time::timeout(std::time::Duration::from_secs(20), wabi_server::conversation_erase::finish_pending(&s.state)).await.expect("the erase goes on for ever");
    let there: Vec<bool> = files.iter().map(|name| s.file("uploads").join(name).exists()).collect();
    assert_eq!(there, (0..45).map(|n| n < 43).collect::<Vec<_>>());
}
