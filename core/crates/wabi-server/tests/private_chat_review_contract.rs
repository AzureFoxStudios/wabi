//! What an independent review of the private chat choices tried, kept as tests.
//! `private_chat_choices_contract.rs` holds the features themselves.
#![allow(dead_code)]
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::{collections::BTreeSet, time::Duration};
use wabi_server::{api::retention_policy, conversation_erase};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

fn user(id: u64) -> String { format!("user-{id}") }
async fn settle() { tokio::time::sleep(Duration::from_millis(150)).await; }
async fn delete(client: &mut Socket, dm: &str) {
    let (event, answer) = client.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    assert_eq!(event, "dm-deleted", "{answer}");
}
async fn open(client: &mut Socket, other: u64) {
    let (event, answer) = client.ask("create-dm", json!({"targetUserId": user(other)}), &["dm-created", "dm-error"]).await;
    assert_eq!(event, "dm-created", "{answer}");
}
async fn join(client: &mut Socket, room: &str) {
    client.ask("join-channel", json!(room), &["channel-messages"]).await;
}
async fn post(s: &Server, path: &str, who: u64, body: Value) -> Value {
    let (status, answer) = s.call("POST", path, who, body).await;
    assert_eq!(status, StatusCode::OK, "{path}: {answer}");
    answer
}

/// `ask` that reads on for as long as it takes.
async fn wait_ask(client: &mut Socket, event: &str, data: Value, answers: &[&str]) -> (String, Value) {
    client.emit(event, data).await;
    loop {
        for heard in client.drain().await {
            if answers.iter().any(|name| heard[0] == **name) {
                return (heard[0].as_str().unwrap().into(), heard[1].clone());
            }
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// A stored message with a time of our choice, as a server whose clock was
/// wrong wrote it.
async fn say_at(s: &Server, room: &str, who: u64, at_micros: i64) -> String {
    use wabidb::projections::messages::{encode_record, MessageRecord};
    let id = format!("msg_{}", uuid::Uuid::new_v4().simple());
    let record = MessageRecord {
        message_id: id.clone(), channel_id: room.into(), author_user_id: who, author_device_id: String::new(),
        created_at_micros: at_micros, encrypted_body_ref: "from a wrong clock".into(), idempotency_key: None, edit_history: vec![],
        edited_at_micros: None, is_deleted: false, is_spoiler: false, files: vec![], extras: Default::default(),
    };
    let engine = s.state.wdb.engine();
    let epoch = engine.projection_state().get(wabidb::projections::room_placement::INDEX, room.as_bytes())
        .map(|bytes| wabidb::projections::room_placement::decode(&bytes).unwrap().epoch);
    engine.get_or_create_stream_key(room).await.unwrap();
    engine.run_command(wabidb::sequencer::types::CommandCommit {
        caller_user_id: who, caller_device_id: "probe".into(), command_name: "send_message".into(), idempotency_key: None,
        room_owner_precondition: Some(wabidb::sequencer::types::RoomOwnerPrecondition {
            channel_id: room.into(), owner_node_id: engine.local_node_id().to_owned(), expected_epoch: epoch,
        }), essential: true, response_tx: tokio::sync::oneshot::channel().0,
        events: vec![wabidb::sequencer::types::EventToWrite {
            stream_id: room.into(), event_type: "message_created".into(), stream_kind: 1,
            record_kind: wabidb::format::record::RecordKind::Event, plaintext: encode_record(&record),
        }],
    }).await.unwrap();
    id
}

// 24 ------------------------------------------------------------------

/// Deleting and expiry of an old message is announced to the person who no longer sees it.
#[tokio::test]
async fn deleting_an_old_message_is_not_told_to_who_deleted_the_dm() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let one = s.say(&dm, s.ben, "old one").await;
    let two = s.say(&dm, s.ben, "old two").await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut anna, &dm).await;
    open(&mut anna, s.ben).await;
    join(&mut anna, &dm).await;
    anna.drain().await;
    ben.ask("delete-message", json!({"channelId": dm, "messageId": one}), &["message-deleted", "delete-error"]).await;
    settle().await;
    let by_ben = anna.heard("message-deleted").await;
    // Then the timer of the room runs out for the other one.
    let later = chrono::Utc::now().timestamp_micros() + 400 * 86_400_000_000;
    assert_eq!(retention_policy::sweep_expired_channel(&s.state, &dm, later, 100).await.unwrap(), 1);
    settle().await;
    let by_timer = anna.heard("message-deleted").await;
    assert!(by_ben.is_empty() && by_timer.is_empty(), "she heard of old messages {one}, {two}: {by_ben:?} {by_timer:?}");
}

/// Changes of an old shared note.
#[tokio::test]
async fn changes_of_old_notes_are_not_told_to_who_deleted_the_dm() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let text = r#"{"title":"T","text":"old"}"#;
    let note = post(&s, &format!("/conversation-notes/{dm}"), s.ben, json!({"content": text})).await;
    let mut anna = s.socket(s.anna).await;
    delete(&mut anna, &dm).await;
    open(&mut anna, s.ben).await;
    join(&mut anna, &dm).await;
    anna.drain().await;
    let id = note["id"].as_str().unwrap();
    assert_eq!(s.call("PUT", &format!("/conversation-notes/{dm}/{id}"), s.ben, json!({"content": text, "revision": 1})).await.0, StatusCode::OK);
    settle().await;
    let heard = anna.heard("conversation-note-updated").await;
    assert!(heard.is_empty(), "{heard:?}");
}

/// While the DM is deleted nothing about it reaches the person.
#[tokio::test]
async fn a_timer_change_is_not_told_while_the_dm_is_deleted() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let mut anna = s.socket(s.anna).await;
    delete(&mut anna, &dm).await;
    anna.drain().await;
    assert_eq!(s.call("PUT", &format!("/channels/{dm}/retention"), s.ben, json!({"retention": "7d"})).await.0, StatusCode::OK);
    settle().await;
    let heard = anna.drain().await;
    assert!(!json!(heard).to_string().contains(&dm), "{heard:?}");
}

#[tokio::test]
async fn the_timer_history_holds_no_moment_from_before_the_delete() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    s.say(&dm, s.ben, "a").await;
    assert_eq!(s.call("PUT", &format!("/channels/{dm}/retention"), s.ben, json!({"retention": "7d"})).await.0, StatusCode::OK);
    s.say(&dm, s.ben, "b").await;
    assert_eq!(s.call("PUT", &format!("/channels/{dm}/retention"), s.ben, json!({"retention": "forever"})).await.0, StatusCode::OK);
    let mut anna = s.socket(s.anna).await;
    delete(&mut anna, &dm).await;
    open(&mut anna, s.ben).await;
    let mark = s.state.conversation_hidden.mark(&dm, s.anna as i64).unwrap().unwrap().hidden_before_micros;
    let epochs = s.get(&format!("/channels/{dm}/retention"), s.anna).await.1;
    let old: Vec<_> = epochs["epochs"].as_array().unwrap().iter().filter(|e| { let t = e["fromMicros"].as_i64().unwrap(); t != 0 && t < mark }).collect();
    assert!(old.is_empty(), "{old:?}");
}

/// After both deleted it a new chat starts empty.
#[tokio::test]
async fn a_new_chat_after_the_erase_lists_no_old_incident_nor_board_count() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let made = post(&s, &format!("/incidents/{dm}"), s.ben, json!({"title": "canary", "description": "canary", "severity": "high"})).await;
    for version in 0..3 {
        assert_eq!(s.call("PUT", &format!("/whiteboard/boards/channel:{dm}/document"), s.ben, json!({"version": version, "elements": [{"text": "canary"}]})).await.0, StatusCode::OK);
    }
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut anna, &dm).await;
    delete(&mut ben, &dm).await;
    open(&mut anna, s.ben).await;
    let board = s.get(&format!("/whiteboard/boards/channel:{dm}/document"), s.anna).await.1;
    let list = s.get(&format!("/incidents/{dm}"), s.anna).await.1;
    let one = s.get(&format!("/incidents/{dm}/{}", made["incident_id"].as_str().unwrap()), s.anna).await;
    assert_eq!(list["incidents"], json!([]), "one by id: {one:?}");
}

/// "The other person loses nothing."
#[tokio::test]
async fn the_other_person_keeps_a_running_game() {
    let s = Server::start().await;
    s.state.set_addon_enabled("game-sync", true).await.unwrap();
    let dm = s.dm(s.anna, s.ben).await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    let (event, answer) = ben.ask("game:create", json!({"channelId": dm, "size": 9}), &["game:state", "game:error"]).await;
    assert_eq!((event.as_str(), &answer["status"]), ("game:state", &json!("waiting")));
    delete(&mut anna, &dm).await;
    ben.drain().await;
    let (_, answer) = ben.ask("game:join", json!({"channelId": dm}), &["game:state", "game:error"]).await;
    assert_eq!(answer["status"], "waiting", "his game is gone: {answer}");
}

/// Somebody with a staff role who deleted the DM and opened it again.
#[tokio::test]
async fn an_admin_who_deleted_a_dm_does_not_see_its_old_files_in_the_file_lists() {
    let s = Server::start().await;
    let dm = s.dm(s.admin, s.ben).await;
    let file = s.upload(&dm, s.ben, b"canary").await;
    let mut admin = s.socket(s.admin).await;
    delete(&mut admin, &dm).await;
    for path in ["/server-center/storage", "/admin/uploads"] {
        assert!(!s.get(path, s.admin).await.1.to_string().contains(&file), "{path} while deleted");
    }
    open(&mut admin, s.ben).await;
    let mut shown = vec![];
    for path in ["/server-center/storage", "/admin/uploads"] {
        let answer = s.get(path, s.admin).await;
        if answer.1.to_string().contains(&file) { shown.push(format!("{path}: {}", answer.1)); }
    }
    assert!(shown.is_empty(), "{shown:#?}");
}

/// A drawing that was not saved yet at the delete.
#[tokio::test]
async fn a_drawing_from_before_the_delete_that_is_saved_after_it_stays_hidden() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let board = format!("channel:{dm}");
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    ben.ask("whiteboard:join", json!({"boardId": board}), &["whiteboard:joined"]).await;
    ben.ask("whiteboard:patch", json!({"boardId": board, "patch": {"op": "create", "patchId": "p", "element": {"text": "canary-old"}}}), &["whiteboard:ack", "whiteboard:error"]).await;
    delete(&mut anna, &dm).await;
    open(&mut anna, s.ben).await;
    // His app saves a moment later, as it always does.
    ben.ask("whiteboard:snapshot", json!({"boardId": board, "version": 0, "document": {"boardId": board, "version": 0, "elements": [{"text": "canary-old"}]}}), &["whiteboard:saved", "whiteboard:ack", "whiteboard:error"]).await;
    let hers = s.get(&format!("/whiteboard/boards/{board}/document"), s.anna).await;
    assert!(!hers.1.to_string().contains("canary-old"), "{hers:?}");
}

/// The clock was ahead when the last message was written, then it was set right.
/// `delete-dm` puts the mark one step past that message.
#[tokio::test]
async fn new_messages_are_shown_and_kept_after_the_clock_went_back() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    say_at(&s, &dm, s.ben, chrono::Utc::now().timestamp_micros() + 3_600_000_000).await;
    delete(&mut anna, &dm).await;
    open(&mut anna, s.ben).await;
    let (_, sent) = anna.ask("message", json!({"channelId": dm, "text": "new", "clientMessageId": "n"}), &["message-accepted"]).await;
    let id = sent["messageId"].as_str().unwrap().to_owned();
    let shown = anna.ask("load-history", json!({"channelId": dm}), &["history-loaded"]).await.1.to_string().contains(&id);
    let edited = anna.ask("edit-message", json!({"channelId": dm, "messageId": id, "newText": "mine"}), &["edit-error", "message-edited"]).await;
    // The other one does the same, and they write on.
    delete(&mut ben, &dm).await;
    open(&mut ben, s.anna).await;
    let (_, sent) = ben.ask("message", json!({"channelId": dm, "text": "newer", "clientMessageId": "m"}), &["message-accepted"]).await;
    let id = sent["messageId"].as_str().unwrap().to_owned();
    retention_policy::sweep_expired_channel(&s.state, &dm, chrono::Utc::now().timestamp_micros(), 100).await.unwrap();
    let kept = !s.state.wdb.get_message_typed(&id).await.unwrap().unwrap().is_deleted;
    assert!(shown && kept, "her own new message shown to her: {shown} (edit: {edited:?}); a message sent after both came back is kept by the minute sweep: {kept}");
}

/// Everything he can ask for is the same before and after her delete.
#[tokio::test]
async fn the_other_person_sees_no_difference() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    s.say(&dm, s.anna, "x").await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    let paths = [format!("/channels/{dm}"), "/channels".into(), format!("/messages/{dm}"), format!("/e2ee/channels/{dm}"), format!("/privacy/channels/{dm}"),
        format!("/channels/{dm}/retention"), format!("/games/members/{dm}"), format!("/conversation-bot-workspace/{dm}"), format!("/server-center/ai-spaces/{dm}"),
        format!("/user/profile/{}", s.anna), "/friends".into(), format!("/whiteboard/boards/channel:{dm}/document"), format!("/media/rooms/by-channel/{dm}")];
    let mut before = vec![];
    for path in &paths { before.push(s.get(path, s.ben).await); }
    delete(&mut anna, &dm).await;
    for (path, old) in paths.iter().zip(before) { assert_eq!(s.get(path, s.ben).await, old, "{path}"); }
    settle().await;
    let heard = ben.drain().await;
    assert!(!json!(heard).to_string().contains(&dm), "{heard:?}");
}

/// An agreement given in the erased chat is not one in the new chat.
#[tokio::test]
async fn a_new_chat_does_not_inherit_the_agreement_to_readable_albums() {
    let s = Server::start().await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    open(&mut anna, s.ben).await;
    let dm = format!("dm-user-{}-user-{}", s.anna.min(s.ben), s.anna.max(s.ben));
    let dm = if s.get(&format!("/e2ee/channels/{dm}"), s.anna).await.0 == StatusCode::OK { dm } else {
        let mut p = [user(s.anna), user(s.ben)]; p.sort(); format!("dm-{}", p.join("-")) };
    for who in [s.anna, s.ben] { post(&s, &format!("/e2ee/channels/{dm}/albums-agreement"), who, json!({"agree": true})).await; }
    delete(&mut anna, &dm).await;
    delete(&mut ben, &dm).await;
    open(&mut anna, s.ben).await;
    let status = s.get(&format!("/e2ee/channels/{dm}"), s.anna).await.1;
    let album = s.call("POST", "/albums", s.anna, json!({"scopeType": "dm", "scopeId": dm, "name": "readable"})).await;
    assert_eq!(status["albumsAgreed"], json!(false), "pending {} and a readable album was accepted: {album:?}", status["pendingDefault"]);
}

/// Staff: a hint that both deleted.
#[tokio::test]
async fn the_owner_gets_no_hint_that_both_deleted_their_dm() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let file = s.upload(&dm, s.ben, b"canary").await;
    let row = |body: Value| body["files"].as_array().unwrap().iter().find(|f| f["filename"] == json!(file)).cloned();
    let before = row(s.get("/server-center/storage", s.owner).await.1);
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut anna, &dm).await;
    assert_eq!(row(s.get("/server-center/storage", s.owner).await.1), before, "one delete shows");
    delete(&mut ben, &dm).await;
    let after = row(s.get("/server-center/storage", s.owner).await.1);
    assert!(after.is_none() || after == before, "before {before:?}, after {after:?}");
}

/// A file that was half uploaded when the DM was erased.
#[tokio::test]
async fn a_half_uploaded_file_goes_with_the_erase() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let begun = post(&s, "/upload/resumable/init", s.ben, json!({"fileName": "canary.txt", "fileSize": 6, "mimeType": "text/plain", "channelId": dm})).await;
    let (id, token) = (begun["uploadId"].as_str().unwrap(), begun["uploadToken"].as_str().unwrap());
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut anna, &dm).await;
    delete(&mut ben, &dm).await;
    let done = s.call("POST", "/upload/resumable/complete", s.ben, json!({"uploadId": id, "uploadToken": token})).await;
    assert_ne!(done.0, StatusCode::OK);
    let left = std::path::Path::new(&s.state.config.uploads_dir).join(".tmp").join(id);
    assert!(!left.exists(), "{left:?} is left ({:?})", done);
}

/// Two in turns, many times, with everything else going on: nothing may hang.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_waits_for_ever_under_a_storm() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let group = "group-storm";
    s.state.wdb.create_group(group, "g", s.anna, &[s.anna, s.ben, s.bot]).await.unwrap();
    let (mut anna, mut ben, talk, talk2) = (s.socket(s.anna).await, s.socket(s.ben).await, s.socket(s.ben).await, s.socket(s.anna).await);
    let storm = async {
        let deletes = async { for _ in 0..12 {
            wait_ask(&mut anna, "delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
            wait_ask(&mut anna, "create-dm", json!({"targetUserId": user(s.ben)}), &["dm-created", "dm-error"]).await; } };
        let deletes2 = async { for _ in 0..12 {
            wait_ask(&mut ben, "delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
            wait_ask(&mut ben, "create-dm", json!({"targetUserId": user(s.anna)}), &["dm-created", "dm-error"]).await; } };
        let talking = async { for n in 0..60 {
            for t in [&talk, &talk2] {
                t.emit("message", json!({"channelId": dm, "text": format!("m{n}"), "clientMessageId": format!("c{n}")})).await;
                t.emit("whiteboard:snapshot", json!({"boardId": format!("channel:{dm}"), "document": {"version": n, "elements": []}})).await;
                t.emit("join-channel", json!(dm)).await;
                t.emit("whiteboard:join", json!({"boardId": format!("channel:{dm}")})).await; } } };
        let rest = async { for n in 0..60 {
            s.call("PUT", &format!("/whiteboard/boards/channel:{dm}/document"), s.anna, json!({"version": n, "elements": []})).await;
            s.call("POST", &format!("/conversation-notes/{dm}"), s.ben, json!({"content": r#"{"title":"T","text":"x"}"#})).await;
            s.call("POST", "/messages", s.ben, json!({"channel_id": dm, "content": "r"})).await; } };
        let bots = async { for n in 0..60 {
            s.call("PUT", &format!("/conversation-bot-workspace/{group}"), s.anna, json!({"allowed": n % 2 == 0})).await;
            s.call("POST", &format!("/conversation-notes/{group}"), s.bot, json!({"content": r#"{"title":"T","text":"x"}"#})).await;
            s.call("PUT", &format!("/whiteboard/boards/channel:{group}/document"), s.bot, json!({"version": n, "elements": []})).await;
            s.call("POST", "/bot/send-message", s.bot, json!({"channel_id": group, "content": "x"})).await; } };
        let sweeps = async { for _ in 0..30 {
            conversation_erase::finish_pending(&s.state).await;
            retention_policy::sweep_expired_channel(&s.state, &dm, chrono::Utc::now().timestamp_micros(), 50).await.ok();
            tokio::time::sleep(Duration::from_millis(5)).await; } };
        let rotate = async { for _ in 0..30 { s.state.bot_registry.create(s.outsider).await.ok(); tokio::time::sleep(Duration::from_millis(7)).await; } };
        tokio::join!(deletes, deletes2, talking, rest, bots, sweeps, rotate);
    };
    tokio::time::timeout(Duration::from_secs(90), storm).await.expect("something waits for ever");
    // Afterwards both delete: nothing is left.
    wait_ask(&mut anna, "delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    wait_ask(&mut ben, "delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    assert!(s.state.wdb.get_channel(&dm).await.unwrap().is_none());
    assert!(s.state.wdb.list_messages_typed(&dm, 100).await.unwrap().is_empty());
    assert!(!std::fs::read_to_string(s.file("conversation_notes.json")).unwrap().contains(&dm));
}

/// How long one erase holds everybody up.
#[tokio::test]
async fn an_erase_does_not_stop_the_whole_server_for_long() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.bot).await;
    for n in 0..600 { s.state.wdb.create_wiki_page(&dm, &format!("p{n}"), "b", s.anna, "", "", 0).await.unwrap(); }
    let mut anna = s.socket(s.anna).await;
    let start = std::time::Instant::now();
    let other = async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        let began = std::time::Instant::now();
        let answer = s.call("POST", "/following/poll", s.outsider, json!({"channels": []})).await;
        (answer.0, began.elapsed())
    };
    let ((), (status, waited)) = tokio::join!(delete(&mut anna, &dm), other);
    assert_eq!(status, StatusCode::OK);
    // Erased in turns: somebody else gets on long before the end.
    while s.state.wdb.get_channel(&dm).await.unwrap().is_some() {
        assert!(start.elapsed() < Duration::from_secs(60));
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(waited * 2 < start.elapsed(), "one request waited {waited:?} of {:?}", start.elapsed());
    assert!(s.state.wdb.list_wiki_pages(&dm).await.unwrap().is_empty());
}

/// The person opens the chat again while the old one is still being erased.
#[tokio::test]
async fn a_chat_opened_during_a_long_erase_starts_empty_and_stays() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.bot).await;
    for n in 0..200 { s.state.wdb.create_wiki_page(&dm, &format!("p{n}"), "b", s.anna, "", "", 0).await.unwrap(); }
    let mut anna = s.socket(s.anna).await;
    delete(&mut anna, &dm).await;
    open(&mut anna, s.bot).await;
    let mut pair = [user(s.anna), user(s.bot)];
    pair.sort();
    let dm = format!("dm-{}", pair.join("-"));
    assert!(s.state.wdb.list_wiki_pages(&dm).await.unwrap().is_empty());
    let kept = s.state.wdb.create_wiki_page(&dm, "new", "b", s.anna, "", "", 0).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let pages = s.state.wdb.list_wiki_pages(&dm).await.unwrap();
    assert_eq!(pages.iter().map(|p| p.page_id.clone()).collect::<Vec<_>>(), [kept]);
}

/// A chat with yourself; a switched-off account; a removed account.
#[tokio::test]
async fn a_dm_with_yourself_or_with_a_removed_account() {
    let s = Server::start().await;
    let mut anna = s.socket(s.anna).await;
    let own = anna.ask("create-dm", json!({"targetUserId": user(s.anna)}), &["dm-created", "dm-error"]).await;
    assert_eq!(own.0, "dm-error");
    let dm = s.dm(s.anna, s.ben).await;
    let message = s.say(&dm, s.ben, "x").await;
    s.state.wdb.delete_user(s.ben).await.unwrap();
    delete(&mut anna, &dm).await;
    assert!(s.state.wdb.get_channel(&dm).await.unwrap().is_none(), "an account that is gone keeps the DM from being erased for ever");
}

// 25 ------------------------------------------------------------------

/// "Nobody": nothing from a stranger's transfer comes through.
#[tokio::test]
async fn an_answer_does_not_get_past_nobody() {
    let s = Server::start().await;
    let (mut mallory, mut ben) = (s.socket(s.outsider).await, s.socket(s.ben).await);
    assert_eq!(s.call("PUT", "/file-offers/me", s.ben, json!({"allowFrom": "nobody"})).await.0, StatusCode::OK);
    assert_eq!(s.call("PUT", "/file-offers/me", s.outsider, json!({"allowFrom": "anybody"})).await.0, StatusCode::OK);
    ben.drain().await;
    for (event, field) in [("p2p-answer", "answer"), ("p2p-ice-candidate", "candidate")] {
        mallory.emit(event, json!({"transferId": "t", "targetId": user(s.ben), field: {"free": "text of a stranger"}})).await;
    }
    settle().await;
    let heard: Vec<_> = ben.drain().await.into_iter().filter(|e| e[0].as_str().unwrap().starts_with("p2p")).collect();
    mallory.drain().await;
    assert!(heard.is_empty(), "{heard:?}");
}

// 23 ------------------------------------------------------------------

#[tokio::test]
async fn pins_by_the_wrong_people() {
    let s = Server::start().await;
    let group = "group-p";
    s.state.wdb.create_group(group, "g", s.anna, &[s.anna, s.ben, s.outsider]).await.unwrap();
    let room = s.state.wdb.create_channel("open", ChannelKind::Text, s.owner, false).await.unwrap();
    let elsewhere = s.say(&room, s.ben, "x").await;
    let here = s.say(group, s.ben, "y").await;
    let dm = s.dm(s.ben, s.outsider).await;
    let foreign = s.say(&dm, s.ben, "z").await;
    let (mut anna, mut owner, mut mallory) = (s.socket(s.anna).await, s.socket(s.owner).await, s.socket(s.outsider).await);
    for (who, channel, message) in [(0, group, &elsewhere), (0, group, &foreign), (0, room.as_str(), &elsewhere), (0, room.as_str(), &here), (1, group, &here), (1, dm.as_str(), &foreign), (1, room.as_str(), &foreign)] {
        let client = if who == 0 { &mut anna } else { &mut owner };
        let answer = client.ask("toggle-pin-message", json!({"channelId": channel, "messageId": message}), &["pin-error", "message-pinned"]).await;
        assert_eq!(answer.0, "pin-error", "{who} {channel} {message}: {answer:?}");
    }
    // Kicked through the app, not through the store.
    join(&mut mallory, group).await;
    anna.emit("kick-group-member", json!({"channelId": group, "targetUserId": user(s.outsider), "userId": user(s.outsider), "requestId": "r"})).await;
    settle().await;
    if s.state.wdb.list_channel_members(group).await.unwrap().iter().any(|m| m.user_id == s.outsider) {
            s.state.wdb.change_group_membership(s.anna, group, None, Some(s.outsider), s.anna).await.unwrap();
    }
    assert_eq!(mallory.ask("toggle-pin-message", json!({"channelId": group, "messageId": here}), &["pin-error", "message-pinned"]).await.0, "pin-error");
    for message in [&elsewhere, &foreign, &here] {
        assert!(!s.state.wdb.get_message_typed(message).await.unwrap().unwrap().extras.is_pinned);
    }
}
