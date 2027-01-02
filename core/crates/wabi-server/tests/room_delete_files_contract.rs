//! Deleting a community room closes the files uploaded in it, and erases them
//! within a minute, except a file something outside the deleted rooms still
//! uses. The owner's rule about the files of deleted messages has no say in it.
//! All accounts, rooms and files are made up.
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
use wabi_server::room_erase::finish_pending;
use wabi_server::upload_uses::{upload_in_use_elsewhere, upload_in_use_outside_rooms};
use wabidb::engine::wabi_store::WabiStore;

async fn delete_room(server: &Server, room: &str) -> Value {
    let (status, answer) = server.call("DELETE", &format!("/channels/{room}"), server.owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    answer
}

#[tokio::test(flavor = "multi_thread")]
async fn deleting_a_room_erases_its_files_and_keeps_what_another_room_uses() {
    let server = Server::start().await;
    erase_rule(&server, false);
    let (room, other) = (community_room(&server, "going").await, community_room(&server, "staying").await);
    let (alone, _) = post(&server, server.anna, &room).await;
    let (forwarded, _) = post(&server, server.anna, &room).await;
    send_files(&server, server.ben, &other, &[&forwarded]).await;
    let never_sent = server.upload(&room, server.ben, BYTES).await;
    let (elsewhere, _) = post(&server, server.anna, &other).await;
    // Closed before, when nothing was to be erased.
    let (earlier, message) = post(&server, server.anna, &room).await;
    deleted(&server, server.anna, &room, &message).await;
    assert!(opens(&server, &earlier).await == StatusCode::GONE && on_disk(&server, &earlier));

    let answer = delete_room(&server, &room).await;
    assert_eq!((&answer["filesStopped"], &answer["filesStillUsed"], &answer["filesNotStopped"]), (&json!(2), &json!(1), &json!(0)));
    assert_eq!(opens(&server, &alone).await, StatusCode::GONE);
    assert_eq!(opens(&server, &never_sent).await, StatusCode::GONE);
    assert_eq!(opens(&server, &forwarded).await, StatusCode::OK, "another room shows it");
    assert_eq!(opens(&server, &elsewhere).await, StatusCode::OK, "another room's own file");
    finish_pending(&server.state).await;
    for (name, there) in [(&alone, false), (&never_sent, false), (&earlier, false), (&forwarded, true), (&elsewhere, true)] {
        assert_eq!(on_disk(&server, name), there, "{name}");
    }
    let log = erase_log(&server);
    let by = |name: &str| log.iter().find(|line| line["filename"] == name).map(|line| (line["actorUserId"].as_u64(), line["authorUserId"].as_u64()));
    assert_eq!((log.len(), by(&alone), by(&never_sent)), (3, Some((Some(server.owner), Some(server.anna))), Some((Some(server.owner), Some(server.ben)))));
    assert!(log.iter().all(|line| line["channelId"] == room && line.get("messageId").is_none()), "{log:?}");
    assert_eq!(noted(&server), json!({"closings": []}));
    let again = server.after_a_crash().await;
    assert_eq!(opens(&again, &alone).await, StatusCode::GONE);
    assert_eq!(opens(&again, &forwarded).await, StatusCode::OK);
}

/// With a disk that was away, or from a backup: nobody may open them, and nobody would
/// have erased them.
#[tokio::test(flavor = "multi_thread")]
async fn files_that_are_away_when_their_room_is_deleted_go_when_they_come_back() {
    let server = Server::start().await;
    erase_rule(&server, false);
    let room = community_room(&server, "on another disk").await;
    let (closed_before, message) = post(&server, server.anna, &room).await;
    deleted(&server, server.anna, &room, &message).await;
    let (still_open, _) = post(&server, server.anna, &room).await;
    let names = [closed_before, still_open];
    let uploads = server.file("uploads");
    for name in &names {
        std::fs::rename(uploads.join(name), server.file(name)).unwrap();
    }
    delete_room(&server, &room).await;
    finish_pending(&server.state).await;
    assert_eq!((erase_log(&server).len(), noted(&server)), (0, json!({"closings": []})));

    for name in &names {
        std::fs::rename(server.file(name), uploads.join(name)).unwrap();
        assert_eq!(opens(&server, name).await, StatusCode::GONE);
    }
    wabi_server::lost_uploads::look_again(&server.state).await;
    assert!(names.iter().all(|name| !on_disk(&server, name)));
    let log = erase_log(&server);
    assert!(log.len() == 2 && log.iter().all(|line| line["cameBack"] == true), "{log:?}");
}

/// The log first: no file goes without a line that says who did it.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_cannot_be_erased_yet_is_tried_again() {
    let server = Server::start().await;
    let room = community_room(&server, "stubborn").await;
    let (name, _) = post(&server, server.anna, &room).await;
    let log = server.file("erased_message_files.jsonl");
    std::fs::create_dir(&log).unwrap();
    delete_room(&server, &room).await;
    finish_pending(&server.state).await;
    assert!(opens(&server, &name).await == StatusCode::GONE && on_disk(&server, &name));
    // A later start, and it can be written.
    let again = server.after_a_crash().await;
    std::fs::remove_dir(again.file("erased_message_files.jsonl")).unwrap();
    finish_pending(&again.state).await;
    assert!(!on_disk(&again, &name));
    assert_eq!((erase_log(&again).len(), noted(&again)), (1, json!({"closings": []})));
}

/// What lies in the room is no use. What lies outside it, or cannot be told, is.
#[tokio::test(flavor = "multi_thread")]
async fn a_use_inside_the_room_does_not_count_and_every_other_does() {
    let server = Server::start().await;
    let state = &server.state;
    let (room, other) = (community_room(&server, "one").await, community_room(&server, "two").await);
    let gone = [room.clone()];
    let address = |name: &str| format!("/uploads/{name}");
    for (place, counts) in [(&room, false), (&other, true)] {
        let file = |what: &str| format!("{what}-{counts}.png");
        state.wdb.create_wiki_page(place, "Page", &address(&file("wiki")), server.anna, "", "page", 0).await.unwrap();
        let album = state.wdb.create_album("channel", place, "album", server.anna).await.unwrap();
        state.wdb.add_item(&album, &address(&file("album")), "a", None, None, None, server.anna).await.unwrap();
        state.wdb.create_incident(place, "t", &address(&file("incident")), "low", server.anna).await.unwrap();
        state.wdb.create_forum_thread(place, &address(&file("forum")), server.anna, Some("t"), None, None).await.unwrap();
        for board in [format!("channel:{place}"), format!("cad-review:{place}:x")] {
            let name = file(if board.starts_with("cad") { "review" } else { "board" });
            state.wdb.put_whiteboard_doc(&board, &json!({"boardId": board, "elements": [address(&name)]}).to_string()).await.unwrap();
        }
        state.session_messages.write().await.entry(place.clone()).or_default()
            .push(json!({"id": format!("live_{counts}"), "files": [{"file_url": address(&file("live"))}]}));
        server.say(place, server.anna, &address(&file("words"))).await;
        let slides = json!({"channelId": place, "slides": [{"body": address(&file("slide"))}]});
        state.wdb.workspace_put(server.anna, &format!("session:{}", uuid::Uuid::new_v4()), 0, server.anna, slides).await.unwrap();
        for what in ["wiki", "album", "forum", "incident", "board", "review", "live", "words", "slide"] {
            assert!(upload_in_use_elsewhere(state, &file(what), "").await, "{what} is a use");
            assert_eq!(upload_in_use_outside_rooms(state, &file(what), &gone).await, counts, "{what}");
        }
    }
    // Without a room: somebody's picture, a settings file, a place nobody thought of.
    state.wdb.update_user(server.anna, wabidb::domain::UserUpdate { profile_picture: Some(address("face.png")), ..Default::default() }).await.unwrap();
    setting(&server, "frontend_app_metadata", json!({"iconUrl": address("icon.png")}));
    let key = room.clone();
    state.wdb.engine().change_tables(move |state| {
        state.insert("some_later_store", key, "/uploads/later.png")?;
        // A row that cannot be read.
        state.insert("gallery_works", "broken", b"\xff\xff/uploads/broken.png")
    }).await.unwrap();
    for name in ["face.png", "icon.png", "later.png", "broken.png"] {
        assert!(upload_in_use_outside_rooms(state, name, &gone).await, "{name}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rooms_deleted_together_do_not_keep_each_others_files_or_live_messages() {
    let server = Server::start().await;
    let voice = server.state.wdb.create_channel("Voice", wabidb::domain::ChannelKind::Voice, server.owner, false).await.unwrap();
    let inside = community_room(&server, "Notes").await;
    server.state.wdb.update_channel(&inside, &json!({"parent_id": voice}), server.owner).await.unwrap();
    server.state.wdb.add_channel_member(&voice, server.anna, wabidb::domain::MemberRole::Member).await.unwrap();
    let name = server.upload(&inside, server.anna, BYTES).await;
    server.say(&voice, server.anna, &format!("/uploads/{name}")).await;
    let other = community_room(&server, "Elsewhere").await;
    for room in [&voice, &inside, &other] {
        server.state.session_messages.write().await.insert(room.clone(), vec![json!({"id": "live", "text": "never saved"})]);
    }
    let answer = delete_room(&server, &voice).await;
    assert_eq!(answer["filesStopped"], 1, "{answer}");
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
    // Messages that are never saved go with their room, and only with theirs.
    assert_eq!(server.state.session_messages.read().await.keys().collect::<Vec<_>>(), [&other]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_after_the_delete_is_finished_at_the_next_start() {
    let server = Server::start().await;
    let (gone, there) = (community_room(&server, "gone").await, community_room(&server, "there").await);
    let (first, _) = post(&server, server.anna, &gone).await;
    let (second, _) = post(&server, server.anna, &there).await;
    // Both were noted; the stop came after the first delete was saved.
    server.state.wdb.delete_channel(&gone, server.owner).await.unwrap();
    std::fs::write(server.file("upload_closings.json"), json!({"closings": [], "rooms": [{"rooms": [gone, there], "deleter": server.owner}]}).to_string()).unwrap();
    let again = server.after_a_crash().await;
    assert_eq!(opens(&again, &first).await, StatusCode::GONE);
    assert_eq!(opens(&again, &second).await, StatusCode::OK, "that room was not deleted");
    assert_eq!(noted(&again), json!({"closings": [], "room_files": [{"deleter": server.owner, "files": [first]}]}), "closed, and not erased yet");
    // And another stop in between.
    let again = again.after_a_crash().await;
    finish_pending(&again.state).await;
    assert!(!on_disk(&again, &first) && on_disk(&again, &second));
    assert_eq!(noted(&again), json!({"closings": []}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_delete_closes_nothing() {
    let server = Server::start().await;
    let room = community_room(&server, "kept").await;
    let (name, _) = post(&server, server.anna, &room).await;
    for user in [server.anna, server.admin] {
        let (status, _) = server.call("DELETE", &format!("/channels/{room}"), user, Value::Null).await;
        assert!(!status.is_success(), "{status}");
    }
    let dm = server.dm(server.anna, server.ben).await;
    let (private, _) = post(&server, server.anna, &dm).await;
    let (status, _) = server.call("DELETE", &format!("/channels/{dm}"), server.owner, Value::Null).await;
    assert!(!status.is_success(), "{status}");
    assert_eq!((opens(&server, &name).await, opens(&server, &private).await), (StatusCode::OK, StatusCode::OK));
}

/// A group ends when its last member leaves, and its files end like those of a room.
#[tokio::test(flavor = "multi_thread")]
async fn the_files_of_a_group_go_when_its_last_member_leaves() {
    let server = Server::start().await;
    server.state.wdb.create_group("group-files", "a group", server.anna, &[server.anna, server.ben]).await.unwrap();
    let (name, _) = post(&server, server.anna, "group-files").await;
    server.leave_group("group-files", server.anna).await;
    assert_eq!(opens(&server, &name).await, StatusCode::OK, "Ben is still there");
    server.leave_group("group-files", server.ben).await;
    // Nobody waits for this.
    for _ in 0..100 {
        if opens(&server, &name).await == StatusCode::GONE { break; }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
    finish_pending(&server.state).await;
    assert!(!on_disk(&server, &name));
    assert_eq!(noted(&server), json!({"closings": []}));
}

/// Reading everything stored takes a while, and the closing must not wait for anybody either.
#[tokio::test(flavor = "multi_thread")]
async fn many_files_close_without_the_membership_gate() {
    let server = std::sync::Arc::new(Server::start().await);
    let room = community_room(&server, "many").await;
    let mut names = Vec::new();
    for _ in 0..130 { names.push(server.upload(&room, server.anna, BYTES).await); }
    let mine = server.clone();
    let id = room.clone();
    let delete = tokio::spawn(async move { delete_room(&mine, &id).await });
    while server.state.wdb.get_channel(&room).await.unwrap().is_some() { tokio::time::sleep(std::time::Duration::from_millis(1)).await; }
    // A ban takes this gate, and everybody waits behind it.
    let _gate = server.state.membership_gate.write().await;
    let answer = tokio::time::timeout(std::time::Duration::from_secs(20), delete).await.expect("the closing does not need the gate").unwrap();
    assert_eq!(answer["filesStopped"], 130);
    for name in &names { assert!(server.state.upload_registry.is_revoked(name).await); }
}

/// Closing the breakout rooms of a voice room deletes them, so their files close
/// like those of any other deleted room.
#[tokio::test(flavor = "multi_thread")]
async fn closing_breakout_rooms_closes_their_files() {
    let server = Server::start().await;
    let voice = server.state.wdb.create_channel("stage", wabidb::domain::ChannelKind::Voice, server.owner, false).await.unwrap();
    for user in [server.anna, server.ben] {
        server.state.wdb.add_channel_member(&voice, user, wabidb::domain::MemberRole::Member).await.unwrap();
    }
    let mut owner = server.socket(server.owner).await;
    let rooms = json!({"parentChannelId": voice, "roomCount": 2});
    let (_, made) = owner.ask("create-breakout-rooms", rooms.clone(), &["breakout-rooms-created", "breakout-rooms-error"]).await;
    let breakout = made["rooms"][0]["id"].as_str().unwrap_or_else(|| panic!("{made}")).to_owned();
    let other = community_room(&server, "staying").await;
    let (alone, _) = post(&server, server.anna, &breakout).await;
    let (forwarded, _) = post(&server, server.anna, &breakout).await;
    send_files(&server, server.ben, &other, &[&forwarded]).await;
    let parents = server.upload(&voice, server.anna, BYTES).await;

    let (event, answer) = owner.ask("close-breakout-rooms", rooms, &["breakout-rooms-closed", "breakout-rooms-error"]).await;
    assert_eq!(event, "breakout-rooms-closed", "{answer}");
    // It is done after everybody else may go on.
    for _ in 0..100 {
        if opens(&server, &alone).await == StatusCode::GONE { break; }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(opens(&server, &alone).await, StatusCode::GONE);
    assert_eq!(opens(&server, &forwarded).await, StatusCode::OK, "another room shows it");
    assert_eq!(opens(&server, &parents).await, StatusCode::OK, "the voice room is still there");
    finish_pending(&server.state).await;
    assert!(!on_disk(&server, &alone) && on_disk(&server, &forwarded) && on_disk(&server, &parents));
}

async fn delete_chat(server: &Server, user: u64, dm: &str) {
    let (event, answer) = server.socket(user).await.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    assert_eq!(event, "dm-deleted", "{answer}");
}

/// Everybody deleted their private chat. Its files go with it, except those that
/// somebody put to use somewhere else.
#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_private_chat_takes_no_file_that_is_used_elsewhere() {
    let server = Server::start().await;
    let dm = server.dm(server.anna, server.ben).await;
    let room = community_room(&server, "staying").await;
    let (alone, _) = post(&server, server.anna, &dm).await;
    let (forwarded, _) = post(&server, server.anna, &dm).await;
    send_files(&server, server.ben, &room, &[&forwarded]).await;
    let (on_a_page, _) = post(&server, server.anna, &dm).await;
    server.state.wdb.create_wiki_page(&room, "Page", &format!("![](/uploads/{on_a_page})"), server.anna, "", "page", 0).await.unwrap();
    // What only the chat itself names is no use, whatever part of it does.
    let (noted, _) = post(&server, server.anna, &dm).await;
    server.say(&dm, server.ben, &format!("/uploads/{noted}")).await;
    let album = server.state.wdb.create_album("dm", &dm, "album", server.anna).await.unwrap();
    server.state.wdb.add_item(&album, &format!("/uploads/{noted}"), "a", None, None, None, server.anna).await.unwrap();
    let note = json!({"content": json!({"title": "Plan", "text": format!("/uploads/{noted}")}).to_string()});
    let (status, answer) = server.call("POST", &format!("/conversation-notes/{dm}"), server.anna, note).await;
    assert_eq!(status, StatusCode::OK, "{answer}");

    delete_chat(&server, server.anna, &dm).await;
    for name in [&alone, &forwarded, &on_a_page, &noted] {
        assert_eq!(opens(&server, name).await, StatusCode::OK, "one of them still has the chat");
    }
    delete_chat(&server, server.ben, &dm).await;
    for _ in 0..100 {
        if server.state.wdb.get_channel(&dm).await.unwrap().is_none() { break; }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(server.state.wdb.get_channel(&dm).await.unwrap().is_none(), "the chat is erased completely");
    for name in [&forwarded, &on_a_page] {
        assert_eq!(opens(&server, name).await, StatusCode::OK, "somebody else still shows it");
        assert!(on_disk(&server, name));
    }
    for name in [&alone, &noted] {
        assert_eq!(opens(&server, name).await, StatusCode::GONE);
        assert!(!on_disk(&server, name), "the bytes of a deleted private chat go");
    }
}
