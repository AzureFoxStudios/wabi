//! What an independent review of the erase tried (December 2026): each of these
//! once took a file from the disk that was still needed, or told something
//! untrue about it. All accounts, rooms and files are made up.
#[path = "fixtures/deleted_files.rs"]
mod deleted_files;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
use axum::http::StatusCode;
use deleted_files::*;
use private_chat_server::Server;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use wabidb::engine::wabi_store::WabiStore;

async fn report(server: &Server, user: u64, room: &str, message: &str) -> String {
    let (status, answer) = server.call("POST", "/server-center/reports", user, json!({"channelId": room, "messageId": message, "reason": "Spam"})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    answer["report"]["id"].as_str().unwrap().to_owned()
}
async fn settle(server: &Server, user: u64, report: &str, status: &str) -> StatusCode {
    server.call("PUT", &format!("/server-center/reports/{report}/status"), user, json!({"status": status})).await.0
}
async fn goes(server: &Server, name: &str) -> bool {
    for _ in 0..300 { if !on_disk(server, name) { return true; } tokio::time::sleep(Duration::from_millis(10)).await; }
    false
}


/// A stored office document with this text.
fn document(text: &str) -> Value {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use yrs::{Doc, ReadTxn, StateVector, Text, Transact};
    let doc = Doc::new();
    let (title, body) = (doc.get_or_insert_text("title"), doc.get_or_insert_text("body"));
    { let mut t = doc.transact_mut(); title.insert(&mut t, 0, "Plan"); body.insert(&mut t, 0, text); }
    let update = STANDARD.encode(doc.transact().encode_state_as_update_v1(&StateVector::default()));
    json!({
        "id": "a-document", "ownerUserId": 1, "kind": "document", "format": "markdown", "title": "Plan", "mode": "live", "generation": 1,
        "accessRevision": 1, "sequence": 1, "grants": {}, "channelId": null, "channelRole": "viewer", "checkpoint": update,
        "updates": [], "reviews": [], "createdAt": 1, "updatedAt": 1,
    })
}

/// The use has to be saved while the server looks through its documents. How long that takes
/// depends on the machine: one that had decided too early is asked again, with less delay.
async fn saved_while_looking(in_document: bool) {
    for delay in [150, 50, 10] {
        if saved_before_the_decision(Duration::from_millis(delay), in_document).await { return; }
    }
    panic!("the server had always decided before the use was saved");
}
async fn saved_before_the_decision(delay: Duration, in_document: bool) -> bool {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let server = Arc::new(Server::start().await);
    erase_rule(&server, true);
    let (room, other) = (community_room(&server, "from").await, community_room(&server, "to").await);
    let (name, message) = post(&server, server.anna, &room).await;
    // A server with some documents, so that looking takes a moment.
    let state = server.state.wdb.engine().projection_state().clone();
    for n in 0..3000 {
        state.insert(wabidb::projections::workspace::INDEX, format!("filler:{n:05}").into_bytes(),
            json!({"update": STANDARD.encode(vec![7u8; 30_000])}).to_string().into_bytes(), 1);
    }
    let (mine, id, gone) = (server.clone(), room.clone(), message.clone());
    let delete = tokio::spawn(async move { deleted(&mine, mine.anna, &id, &gone).await });
    while !server.state.wdb.get_message_typed(&message).await.unwrap().is_none_or(|m| m.is_deleted) { tokio::time::sleep(Duration::from_millis(1)).await; }
    tokio::time::sleep(delay).await;
    if delete.is_finished() { return false; }
    if in_document {
        server.state.wdb.workspace_put(server.ben, "artifact:a-document", 0, server.ben, document(&format!("text /uploads/{name}"))).await.unwrap();
    } else {
        server.state.wdb.create_wiki_page(&other, "Page", &format!("![](/uploads/{name})"), server.ben, "", "page", 0).await.unwrap();
    }
    if delete.is_finished() { return false; }
    delete.await.unwrap();
    assert!(on_disk(&server, &name), "used by something saved BEFORE the file was closed, and erased");
    true
}
#[tokio::test(flavor = "multi_thread")]
async fn control_wiki_page_saved_while_looking() { saved_while_looking(false).await; }
#[tokio::test(flavor = "multi_thread")]
async fn document_saved_while_looking() { saved_while_looking(true).await; }

#[tokio::test(flavor = "multi_thread")]
async fn missing_server_center_destroys_held_evidence() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "r").await;
    let (name, message) = post(&server, server.anna, &room).await;
    report(&server, server.ben, &room, &message).await;
    deleted(&server, server.anna, &room, &message).await;
    assert!(on_disk(&server, &name));
    let copy = server.after_a_crash().await;
    assert!(on_disk(&copy, &name));
    let kept = std::fs::read(copy.file("server_center.json")).unwrap();
    std::fs::remove_file(copy.file("server_center.json")).unwrap();
    let again = copy.after_a_crash().await;
    std::fs::write(again.file("server_center.json"), kept).unwrap();
    assert!(on_disk(&again, &name), "the open report's evidence was erased while the server waits for its reports");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_request_leaves_the_rooms_files_open() {
    let server = Arc::new(Server::start().await);
    let room = community_room(&server, "r").await;
    let mut names = Vec::new();
    for _ in 0..5 { names.push(server.upload(&room, server.anna, BYTES).await); }
    let (mine, id) = (server.clone(), room.clone());
    let request = tokio::spawn(async move { mine.call("DELETE", &format!("/channels/{id}"), mine.owner, Value::Null).await });
    while server.state.wdb.get_channel(&room).await.unwrap().is_some() { tokio::task::yield_now().await; }
    request.abort(); // the caller hangs up, or the 30 seconds of /api are over
    let _ = request.await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    for name in &names { assert_eq!(opens(&server, name).await, StatusCode::GONE); }
}

#[tokio::test(flavor = "multi_thread")]
async fn report_about_a_message_showing_the_file_as_gif() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let (room, other) = (community_room(&server, "a").await, community_room(&server, "b").await);
    let (name, message) = post(&server, server.anna, &room).await;
    let extras = wabidb::domain::MessageExtras { gif_url: Some(format!("/uploads/{name}")), ..Default::default() };
    let shown = server.state.wdb.send_message_with_extras(&other, server.ben, "look", false, &[], extras, format!("msg_{}", uuid::Uuid::new_v4().simple())).await.unwrap().0;
    report(&server, server.outsider, &other, &shown).await;
    deleted(&server, server.ben, &other, &shown).await;
    deleted(&server, server.anna, &room, &message).await;
    assert!(on_disk(&server, &name), "an open report about a message that showed it");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_log_blames_somebody_who_closed_no_report() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "r").await;
    let (name, message) = post(&server, server.anna, &room).await;
    let first = report(&server, server.ben, &room, &message).await;
    let unrelated = server.say(&room, server.anna, "words").await;
    let second = report(&server, server.ben, &room, &unrelated).await;
    deleted(&server, server.anna, &room, &message).await;
    let copy = server.after_a_crash().await;
    let mut saved: Value = serde_json::from_slice(&std::fs::read(copy.file("server_center.json")).unwrap()).unwrap();
    let soon = (chrono::Utc::now() + chrono::Duration::seconds(6)).to_rfc3339();
    for r in saved["reports"].as_array_mut().unwrap() { if r["id"] == json!(first) { r["evidenceExpiresAt"] = json!(soon); } }
    std::fs::write(copy.file("server_center.json"), saved.to_string()).unwrap();
    let copy = copy.after_a_crash().await;
    assert!(on_disk(&copy, &name));
    tokio::time::sleep(Duration::from_secs(7)).await;
    assert_eq!(settle(&copy, copy.admin, &second, "resolved").await, StatusCode::OK);
    assert!(goes(&copy, &name).await);
    let log = erase_log(&copy);
    assert!(log[0].get("reportClosedByUserId").is_none(), "the admin closed no report: {log:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_word_about_a_waiting_file_keeps_it_for_good() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "r").await;
    let (name, message) = post(&server, server.anna, &room).await;
    let id = report(&server, server.ben, &room, &message).await;
    deleted(&server, server.anna, &room, &message).await;
    let words = server.say(&room, server.ben, &format!("/uploads/{name}")).await;
    settle(&server, server.owner, &id, "resolved").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    deleted(&server, server.ben, &room, &words).await;
    let again = server.after_a_crash().await;
    assert!(!on_disk(&again, &name));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_linked_settings_file_is_not_read() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "r").await;
    let (name, message) = post(&server, server.anna, &room).await;
    std::fs::create_dir(server.file("config")).unwrap();
    std::fs::write(server.file("config/conversation_notes.json"), json!({"notes": [{"content": format!("/uploads/{name}")}]}).to_string()).unwrap();
    std::os::unix::fs::symlink(server.file("config/conversation_notes.json"), server.file("conversation_notes.json")).unwrap();
    deleted(&server, server.anna, &room, &message).await;
    assert!(on_disk(&server, &name));
}

#[tokio::test(flavor = "multi_thread")]
async fn reported_names_stay_after_the_evidence_is_removed() {
    let server = Server::start().await;
    let room = community_room(&server, "r").await;
    let (name, message) = post(&server, server.anna, &room).await;
    let id = report(&server, server.ben, &room, &message).await;
    let (status, _) = server.call("DELETE", &format!("/server-center/reports/{id}/evidence"), server.owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!std::fs::read_to_string(server.file("server_center.json")).unwrap().contains(&name));
}

/// No race. A document whose text was changed from one file's address to another's, the
/// way the app stores it (frontend session.ts `updateText`: only what differs).
#[tokio::test(flavor = "multi_thread")]
async fn a_document_whose_address_was_edited() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact};
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "from").await;
    let (old, _) = post(&server, server.anna, &room).await;
    let (new, message) = post(&server, server.anna, &room).await;
    let doc = Doc::new();
    let (title, body) = (doc.get_or_insert_text("title"), doc.get_or_insert_text("body"));
    { let mut t = doc.transact_mut(); title.insert(&mut t, 0, "Plan"); body.insert(&mut t, 0, &format!("![](/uploads/{old})")); }
    let first = STANDARD.encode(doc.transact().encode_state_as_update_v1(&StateVector::default()));
    let id = uuid::Uuid::new_v4().to_string();
    let (status, answer) = server.call("POST", "/workspace/artifacts", server.ben, json!({"id": id, "kind": "document", "format": "markdown", "mode": "live", "update": first})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let generation = answer["meta"]["generation"].clone();
    let before = doc.transact().state_vector();
    let (was, now) = (format!("![](/uploads/{old})"), format!("![](/uploads/{new})"));
    let (a, b) = (was.as_bytes(), now.as_bytes());
    let start = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let end = a[start..].iter().rev().zip(b[start..].iter().rev()).take_while(|(x, y)| x == y).count();
    { let mut t = doc.transact_mut(); body.remove_range(&mut t, start as u32, (a.len() - end - start) as u32); body.insert(&mut t, start as u32, &now[start..now.len() - end]); }
    assert_eq!(body.get_string(&doc.transact()), now);
    let second = STANDARD.encode(doc.transact().encode_state_as_update_v1(&before));
    let (status, answer) = server.call("POST", &format!("/workspace/artifacts/{id}/sync"), server.ben, json!({"update": second, "generation": generation})).await;
    assert_eq!((status, &answer["accepted"]), (StatusCode::OK, &json!(true)), "{answer}");
    deleted(&server, server.anna, &room, &message).await;
    assert!(on_disk(&server, &new), "a saved document shows it");
}


/// A stored document that nobody can build any more may name anything.
#[tokio::test(flavor = "multi_thread")]
async fn a_document_that_cannot_be_read_counts_as_a_use() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "from").await;
    let (name, message) = post(&server, server.anna, &room).await;
    server.state.wdb.workspace_put(server.ben, "artifact:broken", 0, server.ben, json!({"title": "Plan"})).await.unwrap();
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::OK);
    assert!(on_disk(&server, &name));
}

/// A settings file set aside as damaged may be put back by somebody.
#[tokio::test(flavor = "multi_thread")]
async fn a_settings_file_that_was_set_aside_counts_and_a_dead_link_too() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "from").await;
    let (name, message) = post(&server, server.anna, &room).await;
    std::fs::write(server.file("conversation_notes.json.damaged-20261223T000000000"), format!("half /uploads/{name}")).unwrap();
    deleted(&server, server.anna, &room, &message).await;
    assert!(on_disk(&server, &name));
    let (name, message) = post(&server, server.anna, &room).await;
    std::os::unix::fs::symlink("/nowhere/at/all.json", server.file("linked.json")).unwrap();
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::OK);
}

/// A client can store an attachment with a whole address, or with a slash too few or
/// too many. The app shows all of them, so each keeps the file.
#[tokio::test(flavor = "multi_thread")]
async fn an_attachment_with_an_unusual_address_keeps_the_file_after_a_restart() {
    let mut server = Server::start().await;
    erase_rule(&server, true);
    let (room, other) = (community_room(&server, "from").await, community_room(&server, "to").await);
    let mut posted = Vec::new();
    for before in ["https://chat.example/uploads/", "uploads/", "//uploads/"] {
        let (name, message) = post(&server, server.anna, &room).await;
        let mut socket = server.socket(server.ben).await;
        let file = json!({"fileUrl": format!("{before}{name}"), "fileName": "a.txt", "fileSize": BYTES.len()});
        let (event, answer) = socket.ask("message", json!({"type": "file", "text": "", "files": [file], "channelId": other,
            "clientMessageId": uuid::Uuid::new_v4().to_string()}), &["message-accepted", "message-error"]).await;
        assert_eq!(event, "message-accepted", "{answer}");
        posted.push((before, name, message));
    }
    // After it nothing is in memory that names the file by chance.
    server = server.after_a_crash().await;
    for (before, name, message) in posted {
        deleted(&server, server.anna, &room, &message).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(on_disk(&server, &name), "{before}: another room shows it");
        assert_eq!(opens(&server, &name).await, StatusCode::OK, "{before}");
    }
}

/// Another program than the app may store the whole address of a file. When it is the
/// address of this very server the message holds the short one, so the file is closed with
/// it. Every other address stays as it was written.
#[tokio::test(flavor = "multi_thread")]
async fn a_whole_address_of_this_server_is_stored_short_and_closes_with_its_message() {
    let server = Server::start().await;
    let room = community_room(&server, "r").await;
    let live = community_room(&server, "live").await;
    assert_eq!(server.call("PUT", &format!("/channels/{live}/retention"), server.owner, json!({"retention": "live"})).await.0, StatusCode::OK);
    let send = async |host: &str, room: &str, address: &str| {
        let mut socket = server.socket_at(host, server.anna).await;
        let file = json!({"fileUrl": address, "fileName": "a.txt", "fileSize": BYTES.len()});
        let (event, answer) = socket.ask("message", json!({"type": "file", "text": format!("see {address}"), "files": [file], "channelId": room,
            "clientMessageId": uuid::Uuid::new_v4().to_string()}), &["message-accepted", "message-error"]).await;
        assert_eq!(event, "message-accepted", "{answer}");
        answer["messageId"].as_str().unwrap().to_owned()
    };
    let stored = async |message: &str| server.state.wdb.get_message_typed(message).await.unwrap().unwrap();
    for (host, before) in [
        ("chat.example", "https://chat.example"), ("chat.example", "http://chat.example"), ("Chat.Example", "HTTPS://chat.EXAMPLE"),
        ("chat.example", "https://chat.example:443"), ("chat.example:80", "http://chat.example"), ("chat.example:3001", "http://chat.example:3001"), ("[::1]:3001", "http://[::1]:3001"),
    ] {
        let name = server.upload(&room, server.anna, BYTES).await;
        let message = send(host, &room, &format!("{before}/uploads/{name}")).await;
        let saved = stored(&message).await;
        assert_eq!(saved.files[0].file_url, format!("/uploads/{name}"), "{before}");
        assert_eq!(saved.content, format!("see {before}/uploads/{name}"), "the words stay as they were written");
        deleted(&server, server.anna, &room, &message).await;
        for _ in 0..200 {
            if opens(&server, &name).await == StatusCode::GONE { break; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(opens(&server, &name).await, StatusCode::GONE, "{before}: the file of a deleted message still opens");
    }
    // Kept in memory only: the same.
    let name = server.upload(&live, server.anna, BYTES).await;
    send("chat.example", &live, &format!("https://chat.example/uploads/{name}")).await;
    let shown = server.state.session_messages.read().await[&live].last().unwrap().clone();
    assert_eq!(shown["files"][0]["fileUrl"], json!(format!("/uploads/{name}")));

    let name = server.upload(&room, server.anna, BYTES).await;
    for (host, address) in [
        ("chat.example", format!("https://other.example/uploads/{name}")), ("chat.example", format!("https://chat.example.evil.example/uploads/{name}")),
        ("chat.example", format!("https://chat.example@other.example/uploads/{name}")), ("chat.example", format!("https://a@chat.example/uploads/{name}")),
        ("chat.example", format!("https://chat.example:3001/uploads/{name}")), ("chat.example", format!("ftp://chat.example/uploads/{name}")),
        ("chat.example", format!("https://chat.example/x/uploads/{name}")), ("chat.example", format!("https://chat.example/uploads/{name}/more")),
        // On this server, but no file of it.
        ("chat.example", "https://chat.example/uploads/nobody-has-this.txt".to_owned()),
        ("other.example", "https://other.example/uploads/of-another-server.txt".to_owned()),
    ] {
        let message = send(host, &room, &address).await;
        assert_eq!(stored(&message).await.files[0].file_url, address);
    }
}
