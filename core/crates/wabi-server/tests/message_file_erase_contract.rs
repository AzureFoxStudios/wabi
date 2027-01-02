//! The owner's rule "erase the files of a deleted message from the disk"
//! (`erase_deleted_message_files`): off until the owner turns it on, and then
//! only what a delete closed, never what something still uses, never while a
//! member's report needs it, and each with a line that says who caused it. All
//! accounts, rooms and files are made up.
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
use wabi_server::room_erase::finish_pending;
use wabidb::engine::wabi_store::WabiStore;

/// Whether the file went within a few seconds.
async fn goes(server: &Server, name: &str) -> bool {
    for _ in 0..400 {
        if !on_disk(server, name) { return true; }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

/// Long enough for a task that would erase it.
async fn stays(server: &Server, name: &str) -> bool {
    tokio::time::sleep(Duration::from_millis(400)).await;
    on_disk(server, name)
}

async fn report(server: &Server, user: u64, room: &str, message: &str) -> String {
    let (status, answer) = server.call("POST", "/server-center/reports", user, json!({"channelId": room, "messageId": message, "reason": "Spam"})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(!answer.to_string().contains("/uploads/") && !answer.to_string().contains("eportFiles"), "{answer}");
    answer["report"]["id"].as_str().unwrap().to_owned()
}

async fn settle(server: &Server, user: u64, report: &str, status: &str) -> StatusCode {
    server.call("PUT", &format!("/server-center/reports/{report}/status"), user, json!({"status": status})).await.0
}

/// Change what the server holds about its reports, as time would.
async fn change_reports(server: &Server, change: impl Fn(&mut Value)) -> Server {
    let copy = server.after_a_crash().await;
    let path = copy.file("server_center.json");
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    saved["reports"].as_array_mut().unwrap().iter_mut().for_each(&change);
    std::fs::write(&path, saved.to_string()).unwrap();
    copy
}

#[tokio::test(flavor = "multi_thread")]
async fn off_nothing_is_erased_and_on_the_file_goes_with_a_line_who_did_it() {
    let server = Server::start().await;
    let room = community_room(&server, "one").await;
    let (before, message) = post(&server, server.anna, &room).await;
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!(opens(&server, &before).await, StatusCode::GONE);
    assert!(on_disk(&server, &before), "the rule is off on a new server");

    erase_rule(&server, true);
    role(&server, server.ben, "Moderator").await;
    let (own, first) = post(&server, server.anna, &room).await;
    let (removed, second) = post(&server, server.anna, &room).await;
    deleted(&server, server.anna, &room, &first).await;
    deleted(&server, server.ben, &room, &second).await;
    for name in [&own, &removed] {
        assert_eq!(opens(&server, name).await, StatusCode::GONE);
        assert!(!on_disk(&server, name));
    }
    assert!(on_disk(&server, &before), "closed before the rule was on");
    let log = erase_log(&server);
    let line = |at: usize| (log[at]["actorUserId"].as_u64(), log[at]["authorUserId"].as_u64(), log[at]["messageId"].as_str(), log[at]["channelId"].as_str(), log[at]["filename"].as_str());
    assert_eq!(log.len(), 2, "{log:?}");
    assert_eq!(line(0), (Some(server.anna), Some(server.anna), Some(first.as_str()), Some(room.as_str()), Some(own.as_str())));
    assert_eq!(line(1), (Some(server.ben), Some(server.anna), Some(second.as_str()), Some(room.as_str()), Some(removed.as_str())));
    assert_eq!(noted(&server), json!({"closings": []}));
    // A start finds closed files without their bytes in order.
    let again = server.after_a_crash().await;
    assert_eq!(opens(&again, &own).await, StatusCode::GONE);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rule_that_cannot_be_read_erases_nothing() {
    for damaged in [r#"{"auth_policy":{"mode":"open"},"erase_deleted_message_files":{"eraseFromDisk":"yes"}}"#, r#"{"erase_deleted_message_files":true}"#, "{ broken"] {
        let server = Server::start().await;
        let room = community_room(&server, "damaged").await;
        let (name, message) = post(&server, server.anna, &room).await;
        std::fs::write(server.file("admin_policies.json"), damaged).unwrap();
        // The author's own delete; what else a damaged file stops is not asked here.
        let (event, _) = delete(&server, server.anna, &room, &message).await;
        assert_eq!(event, "message-deleted");
        assert!(on_disk(&server, &name), "{damaged}");
    }
}

/// Every place the server knows: one use goes, the other keeps the file open and on the disk.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_used_twice_survives_the_removal_of_one_use() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let wdb = &server.state.wdb;
    let (room, other) = (community_room(&server, "uses").await, community_room(&server, "elsewhere").await);
    let mut kept = Vec::new();
    for place in ["forward", "second message", "quote", "words", "album", "wiki", "old wiki page", "forum", "board", "document", "note", "avatar", "sticker", "gallery", "icon", "live message", "bot"] {
        let (name, message) = post(&server, server.anna, &room).await;
        let address = format!("/uploads/{name}");
        match place {
            "forward" => { send_files(&server, server.ben, &other, &[&name]).await; }
            "second message" => { send_files(&server, server.anna, &room, &[&name]).await; }
            // A quote names the message and never the file, so what it answers may go; the answer brings the file along itself.
            "quote" => {
                let extras = wabidb::domain::MessageExtras { reply_to: Some(message.clone()), gif_url: Some(address), ..Default::default() };
                wdb.send_message_with_extras(&room, server.ben, "look", false, &[], extras, format!("msg_{}", uuid::Uuid::new_v4().simple())).await.unwrap();
            }
            "words" => { server.say(&other, server.ben, &format!("see https://chat.example{address}?v=1")).await; }
            "album" => {
                let album = wdb.create_album("channel", &other, "album", server.anna).await.unwrap();
                wdb.add_item(&album, &address, "a", None, None, None, server.anna).await.unwrap();
            }
            "wiki" => { wdb.create_wiki_page(&other, "Page", &format!("![]({address})"), server.anna, "", "page", 0).await.unwrap(); }
            "old wiki page" => {
                let page = wdb.create_wiki_page(&other, "Old", &address, server.anna, "", "old", 0).await.unwrap();
                wdb.update_wiki_page(&other, &page, "Old", "nothing", server.anna, "", "old", 0).await.unwrap();
            }
            "forum" => { wdb.create_forum_thread(&other, &address, server.anna, Some("t"), None, None).await.unwrap(); }
            "board" => { wdb.put_whiteboard_doc(&format!("channel:{other}"), &json!({"elements": [{"src": address}]}).to_string()).await.unwrap(); }
            "document" => {
                use base64::{engine::general_purpose::STANDARD, Engine};
                let (key, text) = (name.clone(), json!({"update": STANDARD.encode(format!("\u{1}text {address} "))}).to_string());
                wdb.engine().change_tables(|state| state.insert(wabidb::projections::workspace::INDEX, key, text)).await.unwrap();
            }
            "note" => { std::fs::write(server.file("conversation_notes.json"), json!({"notes": [{"content": address}]}).to_string()).unwrap(); }
            "avatar" => { wdb.update_user(server.ben, wabidb::domain::UserUpdate { profile_picture: Some(address), ..Default::default() }).await.unwrap(); }
            // Stickers and emoji, and the works of a gallery, by the name of their index.
            "sticker" => {
                let (key, row) = (name.clone(), json!({"url": address}).to_string());
                wdb.engine().change_tables(|state| state.insert("emotes", key, row)).await.unwrap();
            }
            "gallery" => { wdb.upload_gallery_work(&other, "w", "", &address, "image/png", "art", false, server.anna).await.unwrap(); }
            "icon" => setting(&server, "frontend_app_metadata", json!({"iconUrl": address})),
            "live message" => server.state.session_messages.write().await.entry(other.clone()).or_default().push(json!({"id": "live_other", "files": [{"file_url": address}]})),
            "bot" => { server.say(&other, server.bot, &format!("Kept: {address}.")).await; }
            _ => unreachable!(),
        }
        deleted(&server, server.anna, &room, &message).await;
        assert_eq!(opens(&server, &name).await, StatusCode::OK, "{place}");
        assert!(on_disk(&server, &name), "{place}");
        kept.push((place, name));
    }
    assert_eq!(erase_log(&server), Vec::<Value>::new());
    let again = server.after_a_crash().await;
    for (place, name) in kept.iter().filter(|(place, _)| !["document", "sticker", "live message"].contains(place)) {
        assert_eq!(opens(&again, name).await, StatusCode::OK, "{place}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn staff_erase_only_below_them_and_never_in_private_chats() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "ranks").await;
    // Admins may act on each other here: the peer's delete closes, and erases nothing.
    setting(&server, "staff_peer_actions", json!({"adminsOnAdmins": true}));
    role(&server, server.ben, "Admin").await;
    let (peer, message) = post(&server, server.ben, &room).await;
    deleted(&server, server.admin, &room, &message).await;
    assert_eq!(opens(&server, &peer).await, StatusCode::GONE);
    assert!(stays(&server, &peer).await, "a peer is not below them");

    let dm = server.dm(server.anna, server.outsider).await;
    let (private, message) = post(&server, server.anna, &dm).await;
    for other in [server.outsider, server.admin, server.owner] {
        let mut socket = server.socket(other).await;
        socket.emit("delete-message", json!({"channelId": dm, "messageId": message})).await;
        socket.drain().await;
    }
    assert_eq!(opens(&server, &private).await, StatusCode::OK);
    assert!(on_disk(&server, &private));
    deleted(&server, server.anna, &dm, &message).await;
    assert!(!on_disk(&server, &private), "its author may");
    let log = erase_log(&server);
    assert_eq!(log.len(), 1);
    assert!(log[0].get("channelId").is_none() && !log[0].to_string().contains("dm-"), "a private chat is not named: {log:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_encrypted_file_goes_too() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let dm = server.dm(server.anna, server.ben).await;
    let name = server.upload(&dm, server.anna, BYTES).await;
    let record = [wabidb::projections::messages::FileAttachmentRecord { file_url: format!("/uploads/{name}"), file_name: "encrypted.bin".into(), file_size: 0 }];
    let message = server.state.wdb.send_message(&dm, server.anna, "wabi-e2ee:v1:made-up", false, &record).await.unwrap();
    deleted(&server, server.anna, &dm, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
    assert!(!on_disk(&server, &name));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_open_report_keeps_the_bytes_until_it_is_closed() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "reports").await;
    role(&server, server.outsider, "Moderator").await;
    let (name, message) = post(&server, server.anna, &room).await;
    let (one, two) = (report(&server, server.ben, &room, &message).await, report(&server, server.outsider, &room, &message).await);
    deleted(&server, server.outsider, &room, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE, "nobody opens it meanwhile");
    assert!(on_disk(&server, &name));
    let (_, list) = server.get("/server-center/reports", server.owner).await;
    assert!(!list.to_string().contains(&name), "staff are not told the file's name: {list}");

    assert_eq!(settle(&server, server.outsider, &one, "reviewing").await, StatusCode::OK);
    assert_eq!(settle(&server, server.outsider, &one, "dismissed").await, StatusCode::OK);
    assert!(stays(&server, &name).await, "the second report is open");
    assert_eq!(settle(&server, server.anna, &two, "resolved").await, StatusCode::FORBIDDEN);
    // Also after a restart in between.
    let again = server.after_a_crash().await;
    assert!(on_disk(&again, &name));
    assert_eq!(settle(&again, again.admin, &two, "resolved").await, StatusCode::OK);
    assert!(goes(&again, &name).await);
    let log = erase_log(&again);
    assert_eq!((log.len(), log[0]["actorUserId"].as_u64(), log[0]["reportClosedByUserId"].as_u64()), (1, Some(server.outsider), Some(server.admin)), "{log:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn evidence_that_is_removed_or_ran_out_lets_the_file_go() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "evidence").await;
    let (name, message) = post(&server, server.anna, &room).await;
    let id = report(&server, server.ben, &room, &message).await;
    deleted(&server, server.owner, &room, &message).await;
    assert!(on_disk(&server, &name));

    // It ran out while the server was off: the next start erases it.
    let past = (chrono::Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
    let later = change_reports(&server, |report| report["evidenceExpiresAt"] = json!(past)).await;
    let later = later.after_a_crash().await;
    assert!(!on_disk(&later, &name));
    assert!(erase_log(&later)[0].get("reportClosedByUserId").is_none());

    let (status, answer) = server.call("DELETE", &format!("/server-center/reports/{id}/evidence"), server.owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(goes(&server, &name).await);
}

/// A closed report, and a flag that only a word filter raised, hold nothing.
#[tokio::test(flavor = "multi_thread")]
async fn only_a_members_open_report_holds() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "closed").await;
    let (name, message) = post(&server, server.anna, &room).await;
    let id = report(&server, server.ben, &room, &message).await;
    assert_eq!(settle(&server, server.owner, &id, "resolved").await, StatusCode::OK);
    deleted(&server, server.owner, &room, &message).await;
    assert!(!on_disk(&server, &name));

    let (name, message) = post(&server, server.anna, &room).await;
    report(&server, server.ben, &room, &message).await;
    let flagged = change_reports(&server, |report| { report["source"] = json!("safety_flag"); report["status"] = json!("open"); }).await.after_a_crash().await;
    deleted(&flagged, server.owner, &room, &message).await;
    assert!(!on_disk(&flagged, &name));
}

/// The same server, as if this report were from before its files were noted.
async fn before_files_were_noted(server: &Server, report: &str, name: &str) -> Server {
    let older = server.after_a_crash().await;
    let mut saved: Value = serde_json::from_slice(&std::fs::read(older.file("server_center.json")).unwrap()).unwrap();
    assert_eq!(saved["reportFiles"][report], json!([name]));
    saved.as_object_mut().unwrap().remove("reportFiles");
    std::fs::write(older.file("server_center.json"), saved.to_string()).unwrap();
    older.after_a_crash().await
}

/// The message of such a report can have gone with its room. Nobody knows any more which
/// files it had.
#[tokio::test(flavor = "multi_thread")]
async fn an_old_report_from_a_deleted_room_holds_the_file_too() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let (room, other) = (community_room(&server, "from").await, community_room(&server, "to").await);
    let (name, message) = post(&server, server.anna, &room).await;
    let forward = send_files(&server, server.ben, &other, &[&name]).await;
    let id = report(&server, server.outsider, &other, &forward).await;
    let server = before_files_were_noted(&server, &id, &name).await;
    let (status, answer) = server.call("DELETE", &format!("/channels/{other}"), server.owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
    assert!(stays(&server, &name).await);
    assert_eq!(settle(&server, server.owner, &id, "dismissed").await, StatusCode::OK);
    assert!(goes(&server, &name).await);
}

/// A deleted room takes its files with it, also while the rule is off. What a report is about
/// waits until that is closed.
#[tokio::test(flavor = "multi_thread")]
async fn a_report_holds_a_file_of_a_deleted_room_too() {
    let server = Server::start().await;
    erase_rule(&server, false);
    let room = community_room(&server, "reported").await;
    let (name, message) = post(&server, server.anna, &room).await;
    let (other, _) = post(&server, server.anna, &room).await;
    let id = report(&server, server.ben, &room, &message).await;
    let (status, answer) = server.call("DELETE", &format!("/channels/{room}"), server.owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    finish_pending(&server.state).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
    assert!(on_disk(&server, &name) && !on_disk(&server, &other));
    assert_eq!(settle(&server, server.owner, &id, "resolved").await, StatusCode::OK);
    finish_pending(&server.state).await;
    assert!(!on_disk(&server, &name));
    assert_eq!(noted(&server), json!({"closings": []}));
}

/// The report is about another message that had the same file, and that is gone too.
#[tokio::test(flavor = "multi_thread")]
async fn a_report_about_a_forward_holds_the_file_too() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let (room, other) = (community_room(&server, "from").await, community_room(&server, "to").await);
    let (name, message) = post(&server, server.anna, &room).await;
    let forward = send_files(&server, server.ben, &other, &[&name]).await;
    let id = report(&server, server.outsider, &other, &forward).await;
    let older = before_files_were_noted(&server, &id, &name).await;
    for server in [&server, &older] {
        deleted(server, server.ben, &other, &forward).await;
        deleted(server, server.anna, &room, &message).await;
        assert_eq!(opens(server, &name).await, StatusCode::GONE);
        assert!(stays(server, &name).await);
        assert_eq!(settle(server, server.owner, &id, "dismissed").await, StatusCode::OK);
        assert!(goes(server, &name).await);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn switching_the_rule_off_keeps_what_was_waiting_for_good() {
    let server = Server::start().await;
    let room = community_room(&server, "switched").await;
    erase_rule(&server, true);
    let (name, message) = post(&server, server.anna, &room).await;
    let id = report(&server, server.ben, &room, &message).await;
    deleted(&server, server.anna, &room, &message).await;
    let (status, answer) = server.call("POST", "/admin/policies/erase_deleted_message_files", server.owner, json!({"eraseFromDisk": false})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(noted(&server), json!({"closings": []}), "nothing waits any more");
    erase_rule(&server, true);
    assert_eq!(settle(&server, server.owner, &id, "resolved").await, StatusCode::OK);
    assert!(stays(&server, &name).await, "it was closed before the rule was turned on again");
}

/// The log first, the closing first of all: whatever fails, no file is gone that
/// the server still takes for there, and none goes without a line.
#[tokio::test(flavor = "multi_thread")]
async fn without_a_line_in_the_log_nothing_goes_and_it_is_tried_again() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "log").await;
    let (name, message) = post(&server, server.anna, &room).await;
    let log = server.file("erased_message_files.jsonl");
    std::fs::create_dir(&log).unwrap();
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
    assert!(on_disk(&server, &name));
    std::fs::remove_dir(&log).unwrap();
    // A line that a stop cut in half does not spoil the next one.
    std::fs::write(&log, r#"{"atMic"#).unwrap();
    let again = server.after_a_crash().await;
    assert!(!on_disk(&again, &name), "the next start tries again");
    let text = std::fs::read_to_string(again.file("erased_message_files.jsonl")).unwrap();
    assert_eq!(text.lines().count(), 2);
    assert_eq!(serde_json::from_str::<Value>(text.lines().last().unwrap()).unwrap()["filename"], json!(name));
}

/// Every moment a stop can come: noted, closed, logged, erased.
#[tokio::test(flavor = "multi_thread")]
async fn a_stop_between_closing_and_erasing_is_finished_at_the_next_start() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "stopped").await;
    let mut rows = Vec::new();
    for moment in ["deleted", "noted", "closed", "erased", "there"] {
        let (name, message) = post(&server, server.anna, &room).await;
        if moment != "there" { server.state.wdb.delete_message(&message, server.anna).await.unwrap(); }
        if ["closed", "erased"].contains(&moment) { server.state.upload_registry.revoke_canonical(&name, server.state.wdb.engine(), server.anna).await.unwrap(); }
        if moment == "erased" { std::fs::remove_file(server.file("uploads").join(&name)).unwrap(); }
        rows.push((moment, name, message));
    }
    let closings: Vec<Value> = rows.iter().filter(|row| row.0 != "erased").map(|(_, name, message)| json!({"channel_id": room, "message_id": message, "author": server.anna, "deleter": server.anna, "files": [name], "erase": true, "community": true})).collect();
    let waiting: Vec<Value> = rows.iter().filter(|row| ["noted", "closed", "erased"].contains(&row.0)).map(|(_, name, message)| json!({"message_id": message, "channel_id": room, "author": server.anna, "deleter": server.anna, "files": [name]})).collect();
    std::fs::write(server.file("upload_closings.json"), json!({"closings": closings, "waiting": waiting}).to_string()).unwrap();
    let again = server.after_a_crash().await;
    for (moment, name, _) in &rows {
        let there = *moment == "there";
        assert_eq!(opens(&again, name).await, if there { StatusCode::OK } else { StatusCode::GONE }, "{moment}");
        assert_eq!(on_disk(&again, name), there, "{moment}");
    }
    assert_eq!(noted(&again), json!({"closings": []}));
    assert_eq!(erase_log(&again).len(), 3, "one line for each that was still there");
    // And once more: a start with everything done.
    let third = again.after_a_crash().await;
    assert_eq!(erase_log(&third).len(), 3);
}

/// A note from before the rule was on, and a rule that was turned off since.
#[tokio::test(flavor = "multi_thread")]
async fn a_finished_closing_erases_only_what_was_to_be_erased() {
    let server = Server::start().await;
    let room = community_room(&server, "finished").await;
    let (name, message) = post(&server, server.anna, &room).await;
    server.state.wdb.delete_message(&message, server.anna).await.unwrap();
    let mut closing = json!({"channel_id": room, "message_id": message, "author": server.anna, "deleter": server.anna, "files": [name]});
    for (rule, noted) in [(true, false), (false, true)] {
        erase_rule(&server, rule);
        closing["erase"] = json!(noted);
        std::fs::write(server.file("upload_closings.json"), json!({"closings": [closing]}).to_string()).unwrap();
        let again = server.after_a_crash().await;
        assert_eq!(opens(&again, &name).await, StatusCode::GONE);
        assert!(on_disk(&again, &name), "rule {rule}, noted {noted}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn two_deletes_at_once_erase_once_and_a_forward_meanwhile_keeps_the_file() {
    let server = Arc::new(Server::start().await);
    erase_rule(&server, true);
    let (room, other) = (community_room(&server, "twice").await, community_room(&server, "away").await);
    for round in 0..4 {
        let (name, one) = post(&server, server.anna, &room).await;
        let two = send_files(&server, server.anna, &room, &[&name]).await;
        tokio::join!(deleted(&server, server.anna, &room, &one), deleted(&server, server.owner, &room, &two));
        assert_eq!(opens(&server, &name).await, StatusCode::GONE, "round {round}");
        assert!(!on_disk(&server, &name));
        assert_eq!(erase_log(&server).iter().filter(|line| line["filename"] == json!(name)).count(), 1);
    }
    for round in 0..8 {
        let (name, message) = post(&server, server.anna, &room).await;
        let forward = async {
            tokio::time::sleep(Duration::from_millis(round * 3)).await;
            server.state.wdb.send_message(&other, server.ben, &format!("/uploads/{name}"), false, &[]).await.unwrap();
        };
        tokio::join!(deleted(&server, server.anna, &room, &message), forward);
        // Saved in time it keeps the file; too late it names one that is closed. Never open without its bytes.
        assert_eq!(opens(&server, &name).await == StatusCode::OK, on_disk(&server, &name), "round {round}");
    }
}

/// A message that names a file whose upload has not ended, deleted at once.
#[tokio::test(flavor = "multi_thread")]
async fn a_delete_during_the_upload_leaves_no_bytes_behind() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "early").await;
    let (name, message) = post(&server, server.anna, &room).await;
    // The bytes are still in the private folder, as between the record and the rename.
    let staged = server.file("uploads").join(".tmp").join(&name[..36]);
    std::fs::rename(server.file("uploads").join(&name), &staged).unwrap();
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
    std::fs::rename(&staged, server.file("uploads").join(&name)).unwrap();
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
    let again = server.after_a_crash().await;
    assert!(!on_disk(&again, &name), "it was still noted");
}

/// A live backup holds everything still while it copies: a delete waits for it,
/// so the copy has the file and the record that says it is there, or neither.
#[tokio::test(flavor = "multi_thread")]
async fn a_delete_during_a_live_backup_waits_until_the_copy_is_made() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let room = community_room(&server, "backup").await;
    let (name, message) = post(&server, server.anna, &room).await;
    let mut socket = server.socket(server.anna).await;
    let copying = server.state.instance_operations.quiesce().await.unwrap();
    socket.emit("delete-message", json!({"channelId": room, "messageId": message})).await;
    assert!(stays(&server, &name).await);
    let copy = server.after_a_crash().await;
    drop(copying);
    socket.first(&["message-deleted"]).await;
    assert!(!on_disk(&server, &name));
    // The copy starts, with the message and its file as they were.
    assert_eq!(opens(&copy, &name).await, StatusCode::OK);
    assert_eq!(server.after_a_crash().await.state.upload_registry.is_revoked(&name).await, true);
}
