//! Deleting a room erases what was in it: its messages, and everything its tools held.
//! A word that stood everywhere in the room is in nothing the server keeps afterwards,
//! and the room beside it has lost nothing. All accounts, rooms and texts are made up.
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

use axum::http::StatusCode;
use private_chat_server::Server;
use rusqlite::types::ValueRef;
use serde_json::{json, Value};
use wabi_server::room_erase::finish_pending;
use wabidb::{
    command::{CommandCommit, EventToWrite},
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
    projections::{deleted_rooms, lore::LoreBindingRecord},
};

async fn room(server: &Server, name: &str, kind: ChannelKind) -> String {
    let id = server.state.wdb.create_channel(name, kind, server.owner, false).await.unwrap();
    for user in [server.anna, server.ben] {
        server.state.wdb.add_channel_member(&id, user, MemberRole::Member).await.unwrap();
    }
    id
}

async fn ok(server: &Server, method: &str, path: &str, user: u64, body: Value) -> Value {
    let (status, answer) = server.call(method, path, user, body).await;
    assert!(status.is_success(), "{method} {path}: {status} {answer}");
    answer
}

/// The first text that stands under one of these names in an answer.
fn find(value: &Value, names: &[&str]) -> Option<String> {
    match value {
        Value::Object(map) => names.iter().find_map(|name| map.get(*name)?.as_str().map(str::to_owned))
            .or_else(|| map.values().find_map(|value| find(value, names))),
        Value::Array(list) => list.iter().find_map(|value| find(value, names)),
        _ => None,
    }
}

/// How many messages [`fill`] sends.
const SAID: u64 = 5;

/// Use every tool of a Project, with this word in everything that it keeps.
async fn fill(server: &Server, room: &str, word: &str) {
    let (owner, anna, ben, store) = (server.owner, server.anna, server.ben, &server.state.wdb);
    let operation = || uuid::Uuid::new_v4().to_string();
    let first = server.say(room, anna, word).await;
    store.add_reaction(&first, ben, "👍").await.unwrap();
    for n in 1..SAID {
        server.say(room, ben, &format!("{word} {n}")).await;
    }

    let page = ok(server, "POST", &format!("/wiki/{room}/pages"), owner, json!({"title": word, "body": word})).await;
    let page = find(&page, &["page_id", "pageId"]).unwrap_or_else(|| panic!("{page}"));
    store.update_wiki_page(room, &page, word, &format!("{word}, corrected"), owner, "", "page", 0).await.unwrap();

    let forum = format!("/forum/{room}");
    let thread = ok(server, "POST", &format!("{forum}/threads"), anna, json!({"title": word, "body": word, "tags": [], "category": word})).await;
    let thread = find(&thread, &["post_id", "postId", "thread_id", "threadId"]).unwrap_or_else(|| panic!("{thread}"));
    let answer = ok(server, "POST", &format!("{forum}/threads/{thread}/posts"), ben, json!({"body": word})).await;
    let answer = find(&answer, &["post_id", "postId"]).unwrap_or_else(|| panic!("{answer}"));
    ok(server, "POST", &format!("{forum}/threads/{thread}/posts/{answer}/vote"), anna, json!({"direction": "up"})).await;
    ok(server, "POST", &format!("{forum}/threads/{thread}/posts/{answer}/solution"), anna, Value::Null).await;
    ok(server, "PUT", &format!("{forum}/labels"), owner, json!({"labels": [{"name": word, "about": word}]})).await;
    ok(server, "POST", &format!("{forum}/threads/{thread}/posts/{thread}/award"), ben, json!({"why": word})).await;

    let work = store.upload_gallery_work(room, word, word, "/uploads/none.png", "image/png", word, false, anna).await.unwrap();
    store.add_gallery_feedback(room, &work, word, 1.0, 1.0, ben).await.unwrap();
    let album = store.create_album("channel", room, word, anna).await.unwrap();
    store.add_item(&album, "/uploads/none.png", word, Some(word), None, None, anna).await.unwrap();
    store.create_incident(room, word, word, "low", anna).await.unwrap();
    for board in [format!("channel:{room}"), format!("cad-review:{room}:drawing")] {
        store.put_whiteboard_doc(&board, &json!({"boardId": board, "version": 1, "elements": [{"id": "a", "text": word}]}).to_string()).await.unwrap();
    }
    let call = format!("channel:{room}");
    store.create_call_session(call.clone(), room.into(), "audio-call".into(), anna, 8, word.into()).await.unwrap();
    store.join_call_session(call.clone(), anna, format!("user-{anna}"), true).await.unwrap();
    store.emit_call_signal(call, anna, "offer".into(), None, word.into(), 1).await.unwrap();
    store.upsert_webhook(room, word, "https://example.org/hook").await.unwrap();

    let meetings = format!("/meetings/{room}");
    let soon = chrono::Utc::now().timestamp_millis() + 3_600_000;
    let meeting = ok(server, "POST", &meetings, anna, json!({"operationId": operation(), "title": word, "note": word, "startsAtMillis": soon, "lengthMinutes": 30})).await;
    let meeting = find(&meeting, &["meetingId"]).unwrap_or_else(|| panic!("{meeting}"));
    ok(server, "POST", &format!("{meetings}/{meeting}/answer"), ben, json!({"coming": "yes", "forMove": 0})).await;

    let project = format!("/projects/{room}");
    let card = ok(server, "POST", &format!("{project}/tasks"), owner, json!({"operationId": operation(), "title": word, "description": word, "status": "todo", "priority": "medium"})).await;
    let card = find(&card, &["taskId", "task_id"]).unwrap_or_else(|| panic!("{card}"));
    ok(server, "POST", &format!("{project}/tasks/{card}/claim"), owner, json!({"expectedRevision": 1})).await;
    ok(server, "POST", &format!("{project}/decisions"), owner, json!({"operationId": operation(), "question": word, "answer": word, "reason": word})).await;
    ok(server, "POST", &format!("{project}/reviews"), owner, json!({"operationId": operation(), "title": word, "kind": "artwork", "summary": word})).await;
    ok(server, "POST", &format!("{project}/handovers"), owner, json!({"operationId": operation(), "taskId": card, "done": word, "left": word})).await;
    ok(server, "POST", &format!("{project}/automations"), owner, json!({"operationId": operation(), "name": word, "trigger": {"kind": "card_ready"}, "card": {"title": word, "description": word, "priority": "medium"}})).await;
    ok(server, "POST", &format!("{project}/workroom/me"), owner, json!({"state": "working", "note": word})).await;

    let (files, by) = (deleted_rooms::number_of(room).unwrap(), anna as i64);
    store.lore_commit(files, "a1", word, word, word, by).await.unwrap();
    store.lore_file_change(files, word, "upload", Some(word), "a1", by).await.unwrap();
    store.lore_mint_token(&format!("token-{room}"), files, by, word, 1).await.unwrap();
    store.lore_set_binding(&LoreBindingRecord {
        channel_id: files, repo_channel_id: files, path: format!("/{word}"), branch: word.into(), mode: "stage".into(),
        allowed_types: vec![word.into()], auto_stage: false, updated_by: by, updated_at_micros: 1,
    }).await.unwrap();

    let presentation = json!({"channelId": room, "slides": [{"title": word}], "questions": [{"text": word}]});
    store.workspace_put(owner, &format!("session:{}", operation()), 0, owner, presentation).await.unwrap();
    settings_from_an_older_version(server, room, word).await;
}

/// Older versions wrote down what somebody had put into the settings of a room.
async fn settings_from_an_older_version(server: &Server, room: &str, word: &str) {
    let payload = json!({"channel_id": room, "settings": {"channel_id": room, "name": word, "description": word}});
    server.state.wdb.engine().run_command(CommandCommit {
        caller_user_id: server.owner,
        command_name: "update_channel_settings".into(),
        idempotency_key: None,
        room_owner_precondition: None,
        essential: true,
        events: vec![EventToWrite {
            stream_id: format!("channel_settings:{room}"),
            event_type: "channel_settings_updated".into(),
            payload: serde_json::to_vec(&payload).unwrap(),
        }],
    }).await.unwrap();
}

/// Where this word stands in what the server keeps: the tables of the database and the
/// small files beside it. Uploaded files are not looked at: they stay, and only their
/// links close.
async fn places_with(server: &Server, word: &str) -> Vec<String> {
    let holds = |bytes: &[u8]| bytes.windows(word.len()).any(|part| part.eq_ignore_ascii_case(word.as_bytes()));
    let copy = tempfile::tempdir().unwrap();
    let rows = copy.path().join("rows.sqlite3");
    server.state.wdb.engine().copy_to(rows.clone()).await.unwrap();
    let database = rusqlite::Connection::open(&rows).unwrap();
    let mut tables = database.prepare("select name from sqlite_master where type = 'table' order by name").unwrap();
    let tables: Vec<String> = tables.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
    let mut found: Vec<String> = tables.into_iter().filter(|table| {
        let mut every = database.prepare(&format!("select * from \"{table}\"")).unwrap();
        let columns = every.column_count();
        let mut rows = every.query([]).unwrap();
        while let Some(row) = rows.next().unwrap() {
            if (0..columns).any(|column| matches!(row.get_ref(column).unwrap(), ValueRef::Text(bytes) | ValueRef::Blob(bytes) if holds(bytes))) {
                return true;
            }
        }
        false
    }).collect();
    let mut folders = vec![server.dir.path().to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_file() && holds(&std::fs::read(&path).unwrap()) {
                found.push(path.file_name().unwrap().to_string_lossy().into_owned());
            } else if path.is_dir() && !path.ends_with("wabidb") && !path.ends_with("uploads") {
                folders.push(path);
            }
        }
    }
    found
}

#[tokio::test(flavor = "multi_thread")]
async fn a_word_from_a_deleted_room_is_nowhere_and_its_neighbour_is_whole() {
    let server = Server::start().await;
    let (gone, stays) = (room(&server, "one", ChannelKind::Planning).await, room(&server, "two", ChannelKind::Planning).await);
    fill(&server, &gone, "quokkaphone").await;
    fill(&server, &stays, "numbatlamp").await;
    assert_eq!(deleted_rooms::unlisted_tables(server.state.wdb.engine().projection_state()), Vec::<String>::new(), "say in deleted_rooms.rs whether something in them belongs to a room");
    let before = places_with(&server, "numbatlamp").await;
    assert_eq!(places_with(&server, "quokkaphone").await, before);
    assert!(before.len() >= 25, "nearly every tool, and the labels: {before:?}");
    // The meetings of every room, and who comes to them.
    let meetings = || server.state.wdb.meetings_now(chrono::Utc::now().timestamp_millis()).unwrap().iter().map(|row| row.channel_id.clone()).collect::<Vec<_>>();
    let answers = || server.state.wdb.engine().projection_state().index_len(wabidb::projections::meetings::ANSWER_INDEX).unwrap();
    assert_eq!((meetings().len(), answers()), (2, 4));

    let answer = ok(&server, "DELETE", &format!("/channels/{gone}"), server.owner, Value::Null).await;
    assert_eq!((&answer["messagesErased"], &answer["stillErasing"]), (&json!(SAID), &json!(false)), "{answer}");
    assert_eq!(places_with(&server, "quokkaphone").await, Vec::<String>::new());
    assert_eq!(places_with(&server, "numbatlamp").await, before);
    assert_eq!(server.state.wdb.list_messages_typed(&stays, 50).await.unwrap().len() as u64, SAID);
    assert_eq!((meetings(), answers()), (vec![stays.clone()], 2));

    // Whoever was let in before the delete comes too late.
    let (store, word) = (&server.state.wdb, "dunnartcomb");
    assert!(store.send_message(&gone, server.anna, word, false, &[]).await.is_err());
    assert!(store.create_wiki_page(&gone, word, word, server.anna, "", word, 0).await.is_err());
    assert!(store.create_forum_thread(&gone, word, server.anna, Some(word), None, None).await.is_err());
    assert!(store.put_whiteboard_doc(&format!("channel:{gone}"), &json!({"text": word}).to_string()).await.is_err());
    let files = deleted_rooms::number_of(&gone).unwrap();
    assert!(store.lore_commit(files, "b2", word, word, word, 1).await.is_err());
    assert!(store.lore_file_change(files, word, "upload", None, "b2", 1).await.is_err());
    assert!(store.lore_mint_token("late", files, 1, word, 1).await.is_err());
    assert_eq!(places_with(&server, word).await, Vec::<String>::new());
    // Its number is not given again: the next room begins empty.
    assert_ne!(room(&server, "three", ChannelKind::Text).await, gone);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_answer_counts_the_messages_of_every_room_that_went() {
    let server = Server::start().await;
    let voice = room(&server, "stage", ChannelKind::Voice).await;
    let inside = room(&server, "notes", ChannelKind::Text).await;
    server.state.wdb.update_channel(&inside, &json!({"parent_id": voice}), server.owner).await.unwrap();
    for n in 0..3 { server.say(&voice, server.anna, &format!("wallaby {n}")).await; }
    let deleted = server.say(&inside, server.anna, "wallaby, deleted before").await;
    server.say(&inside, server.ben, "wallaby").await;
    server.state.wdb.delete_message(&deleted, server.anna).await.unwrap();

    let answer = ok(&server, "DELETE", &format!("/channels/{voice}"), server.owner, Value::Null).await;
    assert_eq!((&answer["messagesErased"], &answer["stillErasing"]), (&json!(4), &json!(false)), "one was gone already: {answer}");
    assert_eq!(places_with(&server, "wallaby").await, Vec::<String>::new());

    // A folder that keeps its rooms takes no message along.
    let folder = room(&server, "folder", ChannelKind::Category).await;
    let kept = room(&server, "kept", ChannelKind::Text).await;
    server.state.wdb.update_channel(&kept, &json!({"parent_id": folder}), server.owner).await.unwrap();
    server.say(&kept, server.anna, "wallaby").await;
    let answer = ok(&server, "DELETE", &format!("/channels/{folder}?preserve_children=true"), server.owner, Value::Null).await;
    assert_eq!(answer["messagesErased"], 0, "{answer}");
    assert_eq!(server.state.wdb.list_messages_typed(&kept, 50).await.unwrap().len(), 1);
}

/// What the overview of the admins says about deleted rooms, the newest first.
async fn recorded(server: &Server) -> Vec<Value> {
    let stats = ok(server, "GET", "/admin/stats", server.owner, Value::Null).await;
    stats["recentAudit"].as_array().unwrap().iter().filter(|line| line["action"] == "channels_deleted").cloned().collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn staff_reads_who_deleted_how_much_and_when_and_no_name() {
    let server = Server::start().await;
    let folder = room(&server, "quokkacorner", ChannelKind::Category).await;
    for (name, said) in [("quokkatalk", 1), ("quokkanotes", 2)] {
        let inside = room(&server, name, ChannelKind::Text).await;
        server.state.wdb.update_channel(&inside, &json!({"parent_id": folder}), server.owner).await.unwrap();
        for _ in 0..said { server.say(&inside, server.anna, "quokkaphone").await; }
    }
    let gone = room(&server, "quokkahall", ChannelKind::Text).await;

    // One press, one line, however many rooms went with it.
    let before = chrono::Utc::now().timestamp_micros();
    ok(&server, "DELETE", &format!("/channels/{folder}"), server.owner, Value::Null).await;
    let lines = recorded(&server).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!((&lines[0]["action"], &lines[0]["performedBy"]), (&json!("channels_deleted"), &json!("owner")));
    assert_eq!(lines[0]["details"], "1 folder, 2 channels, 3 messages");
    assert_eq!(lines[0]["deleted"], json!({"folders": 1, "channels": 2, "messages": 3}));
    let at = chrono::DateTime::parse_from_rfc3339(lines[0]["createdAt"].as_str().unwrap()).unwrap().timestamp_micros();
    assert!((before..=chrono::Utc::now().timestamp_micros()).contains(&at), "{at}");

    ok(&server, "DELETE", &format!("/channels/{gone}"), server.owner, Value::Null).await;
    assert_eq!(recorded(&server).await[0]["details"], "1 channel");
    assert_eq!(places_with(&server, "quokka").await, Vec::<String>::new(), "a name of it is nowhere, this list included");

    // Somebody else pressed a moment later: there was nothing left to delete.
    server.call("DELETE", &format!("/channels/{gone}"), server.owner, Value::Null).await;
    // And a group that ends with its last person is nobody's business here.
    server.state.wdb.create_group("group-small", "quokkagroup", server.anna, &[server.anna, server.ben]).await.unwrap();
    for user in [server.anna, server.ben] { server.leave_group("group-small", user).await; }
    goes_soon(&server, "quokkagroup").await;
    assert_eq!(recorded(&server).await.len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_after_the_delete_is_made_good_at_the_next_start() {
    let server = Server::start().await;
    let gone = room(&server, "gone", ChannelKind::Planning).await;
    fill(&server, &gone, "quokkaphone").await;
    // The delete is saved, and nothing after it.
    server.state.wdb.delete_channel(&gone, server.owner).await.unwrap();
    let again = server.after_a_crash().await;
    assert!(places_with(&again, "quokkaphone").await.len() > 1);
    finish_pending(&again.state).await;
    assert_eq!(places_with(&again, "quokkaphone").await, Vec::<String>::new());
    let kept = deleted_rooms::get(again.state.wdb.engine().projection_state(), &gone).unwrap().unwrap();
    assert_eq!((kept.by_user, kept.messages), (server.owner, SAID));
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_breakout_rooms_erases_what_was_said_in_them() {
    let server = Server::start().await;
    let voice = room(&server, "stage", ChannelKind::Voice).await;
    let mut owner = server.socket(server.owner).await;
    let (_, made) = owner.ask("create-breakout-rooms", json!({"parentChannelId": voice, "roomCount": 2}), &["breakout-rooms-created", "breakout-rooms-error"]).await;
    let breakout = made["rooms"][0]["id"].as_str().unwrap_or_else(|| panic!("{made}")).to_owned();
    server.say(&breakout, server.owner, "quokkaphone").await;
    server.say(&voice, server.owner, "numbatlamp").await;
    owner.ask("close-breakout-rooms", json!({"parentChannelId": voice}), &["breakout-rooms-closed", "breakout-rooms-error"]).await;
    goes_soon(&server, "quokkaphone").await;
    assert_eq!(places_with(&server, "numbatlamp").await.len(), 1);
}

/// For what goes without anybody waiting for it.
async fn goes_soon(server: &Server, word: &str) {
    for _ in 0..100 {
        if places_with(server, word).await.is_empty() { return; }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("{word} is still in {:?}", places_with(server, word).await);
}

/// Then nobody can open it any more. Until then everything in it stays.
#[tokio::test(flavor = "multi_thread")]
async fn a_group_is_erased_when_its_last_member_leaves() {
    let server = Server::start().await;
    let (store, made) = (&server.state.wdb, uuid::Uuid::new_v4());
    let (gone, stays) = (format!("group-{made}"), "group-stays".to_owned());
    let mut notes = Vec::new();
    for (group, word) in [(&gone, "quokkaphone"), (&stays, "numbatlamp")] {
        store.create_group(group, word, server.anna, &[server.anna, server.ben]).await.unwrap();
        let message = server.say(group, server.anna, word).await;
        store.add_reaction(&message, server.ben, "👍").await.unwrap();
        let album = store.create_album("dm", group, word, server.anna).await.unwrap();
        store.add_item(&album, "/uploads/none.png", word, Some(word), None, None, server.anna).await.unwrap();
        store.put_whiteboard_doc(&format!("channel:{group}"), &json!({"elements": [{"id": "a", "text": word}]}).to_string()).await.unwrap();
        notes.push(json!({"id": word, "channelId": group, "authorUserId": server.anna, "content": word, "encrypted": false, "createdAt": 1, "updatedAt": 1, "revision": 1}));
    }
    std::fs::write(server.file("conversation_notes.json"), json!({"notes": notes}).to_string()).unwrap();
    let before = places_with(&server, "numbatlamp").await;
    assert!(before.len() >= 6, "{before:?}");

    server.leave_group(&gone, server.anna).await;
    assert_eq!(places_with(&server, "quokkaphone").await, before, "Ben is still there");
    server.leave_group(&gone, server.ben).await;
    goes_soon(&server, "quokkaphone").await;
    assert_eq!(places_with(&server, "numbatlamp").await, before);

    // An app that never heard that it was made asks for it once more.
    let again = json!({"requestId": made, "groupName": "quokkaphone", "userIds": [format!("user-{}", server.ben)]});
    let (_, answer) = server.socket(server.anna).await.ask("create-group", again, &["group-operation-result"]).await;
    assert_eq!(answer["code"], "CONFLICT", "{answer}");
    assert_eq!(places_with(&server, "quokkaphone").await, Vec::<String>::new());

    // Here the last one left too, and the server stopped before anything else.
    store.change_group_membership(server.anna, &stays, None, Some(server.anna), server.ben).await.unwrap();
    store.change_group_membership(server.ben, &stays, None, Some(server.ben), 0).await.unwrap();
    let started = server.after_a_crash().await;
    assert!(places_with(&started, "numbatlamp").await.len() > 1);
    finish_pending(&started.state).await;
    assert_eq!(places_with(&started, "numbatlamp").await, Vec::<String>::new());
}

/// A private chat ends in its own way (`conversation_erase`), and the same two people can
/// begin again under the same name.
#[tokio::test(flavor = "multi_thread")]
async fn a_private_chat_is_not_noted_as_a_deleted_room() {
    let server = Server::start().await;
    let dm = server.dm(server.anna, server.ben).await;
    server.say(&dm, server.anna, "one").await;
    server.state.wdb.delete_channel(&dm, server.anna).await.unwrap();
    assert_eq!(deleted_rooms::get(server.state.wdb.engine().projection_state(), &dm).unwrap(), None);
    assert_eq!(server.dm(server.anna, server.ben).await, dm);
    server.say(&dm, server.ben, "two").await;
    let (status, _) = server.call("DELETE", &format!("/channels/{dm}"), server.owner, Value::Null).await;
    assert_ne!(status, StatusCode::OK);
}
