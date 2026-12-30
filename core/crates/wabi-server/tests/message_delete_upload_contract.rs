//! Deleting a message closes its files: each answers 410 "removed" from then
//! on. Only files its author uploaded into that very room, and only those that
//! nothing else uses. The bytes stay on the disk unless the owner's rule says to
//! erase them (`message_file_erase_contract`). All accounts, rooms and files are
//! made up.
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Request, StatusCode},
};
use private_chat_server::Server;
use serde_json::{json, Value};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tower::ServiceExt;
use wabi_server::{app_router::build_app_router, upload_uses::upload_in_use_elsewhere};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore, projections::messages::FileAttachmentRecord};

const BYTES: &[u8] = b"made-up picture bytes";

/// What a person's app would get for the file's address.
async fn opens(server: &Server, name: &str) -> StatusCode {
    let request = Request::get(format!("/uploads/{name}"))
        .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3001))))
        .body(Body::empty())
        .unwrap();
    build_app_router(server.state.clone()).oneshot(request).await.unwrap().status()
}

async fn community_room(server: &Server, name: &str) -> String {
    let id = server.state.wdb.create_channel(name, ChannelKind::Text, server.owner, false).await.unwrap();
    for user in [server.anna, server.ben, server.outsider] {
        server.state.wdb.add_channel_member(&id, user, wabidb::domain::MemberRole::Member).await.unwrap();
    }
    id
}

/// Send as the app does; the id the server gave the message.
async fn send(server: &Server, user: u64, room: &str, mut fields: Value) -> String {
    let mut socket = server.socket(user).await;
    fields["channelId"] = json!(room);
    fields["clientMessageId"] = json!(uuid::Uuid::new_v4().to_string());
    let (event, answer) = socket.ask("message", fields, &["message-accepted", "message-error"]).await;
    assert_eq!(event, "message-accepted", "{answer}");
    answer["messageId"].as_str().unwrap().to_owned()
}

async fn send_files(server: &Server, user: u64, room: &str, names: &[&str]) -> String {
    let files: Vec<Value> = names.iter()
        .map(|name| json!({"fileUrl": format!("/uploads/{name}"), "fileName": "a.txt", "fileSize": BYTES.len()}))
        .collect();
    send(server, user, room, json!({"type": "file", "text": "", "files": files})).await
}

async fn delete(server: &Server, user: u64, room: &str, message: &str) -> (String, Value) {
    server.socket(user).await
        .ask("delete-message", json!({"channelId": room, "messageId": message}), &["message-deleted", "delete-error"]).await
}

async fn deleted(server: &Server, user: u64, room: &str, message: &str) {
    let (event, answer) = delete(server, user, room, message).await;
    assert_eq!(event, "message-deleted", "{answer}");
}

async fn role(server: &Server, user: u64, role: &str) {
    let row = json!({"userId": user, "workspaceId": "default-workspace", "role": role, "assignedBy": server.owner});
    server.state.wdb.ingest_event("rbac", "assign_role", &row).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_authors_delete_closes_the_file_and_keeps_its_bytes() {
    let server = Server::start().await;
    let room = community_room(&server, "one").await;
    let name = server.upload(&room, server.anna, BYTES).await;
    let message = send_files(&server, server.anna, &room, &[&name]).await;
    assert_eq!(opens(&server, &name).await, StatusCode::OK);
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
    assert_eq!(std::fs::read(server.file("uploads").join(&name)).unwrap(), BYTES, "closed, not erased");
    let noted: Value = serde_json::from_slice(&std::fs::read(server.file("upload_closings.json")).unwrap()).unwrap();
    assert_eq!(noted, json!({"closings": []}), "nothing is left to finish");
    // It stays closed after a restart.
    let again = server.after_a_crash().await;
    assert_eq!(opens(&again, &name).await, StatusCode::GONE);
}

#[tokio::test(flavor = "multi_thread")]
async fn staff_who_may_remove_the_message_close_its_file() {
    let server = Server::start().await;
    let room = community_room(&server, "staff").await;
    role(&server, server.ben, "Moderator").await;
    role(&server, server.outsider, "Moderator").await;

    let name = server.upload(&room, server.anna, BYTES).await;
    let message = send_files(&server, server.anna, &room, &[&name]).await;
    deleted(&server, server.ben, &room, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE, "a moderator outranks the author");

    let name = server.upload(&room, server.outsider, BYTES).await;
    let message = send_files(&server, server.outsider, &room, &[&name]).await;
    assert_eq!(delete(&server, server.ben, &room, &message).await.0, "delete-error", "equal rank");
    assert_eq!(opens(&server, &name).await, StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_peer_admins_file_closes_only_with_the_owners_switch() {
    let server = Server::start().await;
    let room = community_room(&server, "peers").await;
    role(&server, server.ben, "Admin").await;
    let name = server.upload(&room, server.ben, BYTES).await;
    let message = send_files(&server, server.ben, &room, &[&name]).await;
    let (event, answer) = delete(&server, server.admin, &room, &message).await;
    assert_eq!((event.as_str(), &answer["code"]), ("delete-error", &json!("rank")));
    assert_eq!(opens(&server, &name).await, StatusCode::OK);
    std::fs::write(server.file("admin_policies.json"), json!({"staff_peer_actions": {"adminsOnAdmins": true}}).to_string()).unwrap();
    deleted(&server, server.admin, &room, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_known_author_the_owners_delete_closes_nothing() {
    let server = Server::start().await;
    let room = community_room(&server, "unknown").await;
    let name = server.upload(&room, server.anna, BYTES).await;
    // Only in memory, from an author id nobody can read.
    let id = format!("live_{}", uuid::Uuid::new_v4());
    server.state.session_messages.write().await.entry(room.clone()).or_default()
        .push(json!({"id": id, "userId": "someone", "fileUrl": format!("/uploads/{name}")}));
    deleted(&server, server.owner, &room, &id).await;
    assert_eq!(opens(&server, &name).await, StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_somebody_still_uses_stays_open() {
    let server = Server::start().await;
    let room = community_room(&server, "uses").await;
    let other = community_room(&server, "other").await;
    role(&server, server.ben, "Moderator").await;

    // Forwarded: the same address in a second message, in another room.
    let name = server.upload(&room, server.anna, BYTES).await;
    let first = send_files(&server, server.anna, &room, &[&name]).await;
    let forwarded = send_files(&server, server.outsider, &other, &[&name]).await;
    deleted(&server, server.ben, &room, &first).await;
    assert_eq!(opens(&server, &name).await, StatusCode::OK, "forwarded");
    // The forward is not the uploader's message: its delete closes nothing.
    deleted(&server, server.ben, &other, &forwarded).await;
    assert_eq!(opens(&server, &name).await, StatusCode::OK, "another person's file");

    // In an album, until the item is taken out and a second message goes.
    let name = server.upload(&room, server.anna, BYTES).await;
    let first = send_files(&server, server.anna, &room, &[&name]).await;
    let second = send_files(&server, server.anna, &room, &[&name]).await;
    let album = server.state.wdb.create_album("channel", &room, "album", server.anna).await.unwrap();
    let item = server.state.wdb.add_item(&album, &format!("/uploads/{name}"), "a", None, None, None, server.anna).await.unwrap();
    deleted(&server, server.ben, &room, &first).await;
    assert_eq!(opens(&server, &name).await, StatusCode::OK, "in an album and a second message");
    server.state.wdb.delete_item(&album, &item, server.anna).await.unwrap();
    deleted(&server, server.anna, &room, &second).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE, "nothing uses it any more");

    // Linked in the words of a message, and as somebody's profile picture.
    let name = server.upload(&room, server.anna, BYTES).await;
    let first = send_files(&server, server.anna, &room, &[&name]).await;
    let words = server.say(&other, server.outsider, &format!("look at /uploads/{name}")).await;
    deleted(&server, server.anna, &room, &first).await;
    assert_eq!(opens(&server, &name).await, StatusCode::OK, "linked in words");
    server.state.wdb.delete_message(&words, 0).await.unwrap();
    assert!(!upload_in_use_elsewhere(&server.state, &name, "").await);
}

#[tokio::test(flavor = "multi_thread")]
async fn every_place_that_shows_a_file_counts_as_a_use() {
    let server = Server::start().await;
    let state = &server.state;
    let room = community_room(&server, "places").await;
    let address = |name: &str| format!("/uploads/{name}");
    let unused = |name: &'static str| async move { assert!(!upload_in_use_elsewhere(state, name, "").await, "{name} before") };
    let used = |name: &'static str| async move { assert!(upload_in_use_elsewhere(state, name, "").await, "{name}") };

    unused("wiki-old.png").await;
    let page = state.wdb.create_wiki_page(&room, "Page", &format!("![]({})", address("wiki-old.png")), server.anna, "", "page", 0).await.unwrap();
    used("wiki-old.png").await;

    unused("avatar.png").await;
    state.wdb.update_user(server.anna, wabidb::domain::UserUpdate { profile_picture: Some(address("avatar.png")), ..Default::default() }).await.unwrap();
    used("avatar.png").await;

    unused("icon.png").await;
    std::fs::write(server.file("admin_policies.json"), json!({"frontend_app_metadata": {"iconUrl": address("icon.png")}}).to_string()).unwrap();
    used("icon.png").await;

    unused("note.png").await;
    std::fs::write(server.file("conversation_notes.json"), json!({"notes": [{"content": address("note.png")}]}).to_string()).unwrap();
    used("note.png").await;

    unused("live.png").await;
    state.session_messages.write().await.entry(room.clone()).or_default()
        .push(json!({"id": "live_1", "files": [{"file_url": address("live.png")}]}));
    used("live.png").await;
    assert!(!upload_in_use_elsewhere(state, "live.png", "live_1").await, "its own message");

    // A row that cannot be read, in a place that is.
    unused("broken.png").await;
    state.wdb.engine().change_tables(|state| state.insert("album_items", "broken", b"\xff\xff/uploads/broken.png")).await.unwrap();
    used("broken.png").await;
    // A place no one thought of yet.
    state.wdb.engine().change_tables(|state| state.insert("some_later_store", "k", "/uploads/later.png")).await.unwrap();
    used("later.png").await;
    let _ = page;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_old_wiki_version_keeps_its_picture_until_the_page_goes() {
    let server = Server::start().await;
    let state = &server.state;
    let room = community_room(&server, "wiki").await;
    let page = state.wdb.create_wiki_page(&room, "Page", "![](/uploads/old-version.png)", server.anna, "", "page", 0).await.unwrap();
    state.wdb.update_wiki_page(&room, &page, "Page", "no picture", server.anna, "", "page", 0).await.unwrap();
    assert!(upload_in_use_elsewhere(state, "old-version.png", "").await, "the old version can be opened");
    state.wdb.delete_wiki_page(&room, &page, server.owner).await.unwrap();
    assert!(!upload_in_use_elsewhere(state, "old-version.png", "").await);
}

#[tokio::test(flavor = "multi_thread")]
async fn retention_and_the_orphan_purge_close_nothing() {
    let server = Server::start().await;
    let room = community_room(&server, "retention").await;
    for actor in [0, 75] {
        let name = server.upload(&room, server.anna, BYTES).await;
        let message = send_files(&server, server.anna, &room, &[&name]).await;
        server.state.wdb.delete_message(&message, actor).await.unwrap();
        assert_eq!(opens(&server, &name).await, StatusCode::OK, "actor {actor}");
    }
    // The real clean-up two hours later, in a room that keeps messages for one hour.
    let path = format!("/channels/{room}/retention");
    assert_eq!(server.call("PUT", &path, server.owner, json!({"retention": "1h"})).await.0, StatusCode::OK);
    let name = server.upload(&room, server.anna, BYTES).await;
    let message = send_files(&server, server.anna, &room, &[&name]).await;
    let later = chrono::Utc::now().timestamp_micros() + 2 * 3_600_000_000;
    wabi_server::api::retention_policy::sweep(&server.state, Some(&room), later, &mut Default::default()).await.unwrap();
    assert!(server.state.wdb.get_message_typed(&message).await.unwrap().unwrap().is_deleted);
    assert_eq!(opens(&server, &name).await, StatusCode::OK, "whether this should close is the owner's choice");
}

#[tokio::test(flavor = "multi_thread")]
async fn in_a_dm_only_the_author_closes_a_file() {
    let server = Server::start().await;
    let dm = server.dm(server.anna, server.ben).await;
    let name = server.upload(&dm, server.anna, BYTES).await;
    let message = send_files(&server, server.anna, &dm, &[&name]).await;
    for other in [server.ben, server.admin, server.owner] {
        let mut socket = server.socket(other).await;
        socket.emit("delete-message", json!({"channelId": dm, "messageId": message})).await;
        let heard = socket.drain().await;
        assert!(!heard.iter().any(|event| event[0] == "message-deleted"), "{heard:?}");
    }
    assert_eq!(opens(&server, &name).await, StatusCode::OK);
    deleted(&server, server.anna, &dm, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
}

#[tokio::test(flavor = "multi_thread")]
async fn every_file_of_a_message_closes_also_after_a_restart_or_in_a_live_room() {
    let server = Server::start().await;
    let room = community_room(&server, "many").await;
    let (a, b) = (server.upload(&room, server.anna, BYTES).await, server.upload(&room, server.anna, BYTES).await);
    let message = send_files(&server, server.anna, &room, &[&a, &b]).await;
    // As after a restart: only what is stored is left.
    server.state.session_messages.write().await.clear();
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!((opens(&server, &a).await, opens(&server, &b).await), (StatusCode::GONE, StatusCode::GONE));

    let (a, b) = (server.upload(&room, server.anna, BYTES).await, server.upload(&room, server.anna, BYTES).await);
    let live = format!("live_{}", uuid::Uuid::new_v4());
    server.state.session_messages.write().await.entry(room.clone()).or_default().push(json!({
        "id": live, "userId": format!("user-{}", server.anna),
        "files": [{"fileUrl": format!("/uploads/{a}")}, {"file_url": format!("/uploads/{b}")}],
    }));
    deleted(&server, server.owner, &room, &live).await;
    assert_eq!((opens(&server, &a).await, opens(&server, &b).await), (StatusCode::GONE, StatusCode::GONE));
}

/// The server cannot read an encrypted message, but it is told which files
/// belong to it.
#[tokio::test(flavor = "multi_thread")]
async fn an_encrypted_message_closes_its_files_stored_or_live() {
    let server = Server::start().await;
    let dm = server.dm(server.anna, server.ben).await;
    let secret = "wabi-e2ee:v1:made-up-envelope";
    let (stored, live) = (server.upload(&dm, server.anna, BYTES).await, server.upload(&dm, server.anna, BYTES).await);
    let record = [FileAttachmentRecord { file_url: format!("/uploads/{stored}"), file_name: "encrypted.bin".into(), file_size: 0 }];
    let message = server.state.wdb.send_message(&dm, server.anna, secret, false, &record).await.unwrap();
    deleted(&server, server.anna, &dm, &message).await;
    assert_eq!(opens(&server, &stored).await, StatusCode::GONE);

    let (one, two) = ("live_encrypted-one", "live_encrypted-two");
    for id in [one, two] {
        server.state.session_messages.write().await.entry(dm.clone()).or_default()
            .push(json!({"id": id, "userId": format!("user-{}", server.anna), "text": secret, "encrypted": true, "files": []}));
        server.state.live_encrypted_files.remember(id, vec![live.clone()]);
    }
    deleted(&server, server.anna, &dm, one).await;
    assert_eq!(opens(&server, &live).await, StatusCode::OK, "the second message has it too");
    deleted(&server, server.anna, &dm, two).await;
    assert_eq!(opens(&server, &live).await, StatusCode::GONE);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_naming_a_file_of_another_room_or_kind_closes_nothing() {
    let server = Server::start().await;
    let room = community_room(&server, "here").await;
    let elsewhere = community_room(&server, "elsewhere").await;
    let name = server.upload(&elsewhere, server.anna, BYTES).await;
    let message = send_files(&server, server.anna, &room, &[&name, "unknown.png"]).await;
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!(opens(&server, &name).await, StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread")]
async fn two_messages_with_one_file_deleted_at_the_same_moment_close_it() {
    let server = Arc::new(Server::start().await);
    let room = community_room(&server, "twice").await;
    for round in 0..5 {
        let name = server.upload(&room, server.anna, BYTES).await;
        let one = send_files(&server, server.anna, &room, &[&name]).await;
        let two = send_files(&server, server.anna, &room, &[&name]).await;
        tokio::join!(deleted(&server, server.anna, &room, &one), deleted(&server, server.owner, &room, &two));
        assert_eq!(opens(&server, &name).await, StatusCode::GONE, "round {round}");
        // The same message twice at once: one delete, no error that matters.
        let name = server.upload(&room, server.anna, BYTES).await;
        let one = send_files(&server, server.anna, &room, &[&name]).await;
        tokio::join!(delete(&server, server.anna, &room, &one), delete(&server, server.owner, &room, &one));
        assert_eq!(opens(&server, &name).await, StatusCode::GONE, "same message, round {round}");
    }
}

/// Whichever comes first, nobody is left with a message whose picture closed
/// after it was already saved.
#[tokio::test(flavor = "multi_thread")]
async fn a_forward_saved_during_the_delete_keeps_the_file() {
    let server = Arc::new(Server::start().await);
    let room = community_room(&server, "race").await;
    let other = community_room(&server, "race-other").await;
    for round in 0..15u64 {
        let name = server.upload(&room, server.anna, BYTES).await;
        let message = send_files(&server, server.anna, &room, &[&name]).await;
        let mut socket = server.socket(server.anna).await;
        let record = [FileAttachmentRecord { file_url: format!("/uploads/{name}"), file_name: "a".into(), file_size: 1 }];
        let forward = async {
            tokio::time::sleep(Duration::from_micros(300 * round)).await;
            let open_before = !server.state.upload_registry.is_revoked(&name).await;
            server.state.wdb.send_message(&other, server.ben, "", false, &record).await.unwrap();
            // The forward is saved. If the file was open then, it stays open.
            (open_before, !server.state.upload_registry.is_revoked(&name).await)
        };
        let ((_, open_when_saved), _) = tokio::join!(
            forward,
            socket.ask("delete-message", json!({"channelId": room, "messageId": message}), &["message-deleted", "delete-error"])
        );
        if open_when_saved {
            assert_eq!(opens(&server, &name).await, StatusCode::OK, "round {round}: closed under a saved forward");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_download_under_way_finishes() {
    use http_body_util::BodyExt;
    let server = Server::start().await;
    let room = community_room(&server, "download").await;
    let big: &'static [u8] = Box::leak(vec![7u8; 1_500_000].into_boxed_slice());
    let name = server.upload(&room, server.anna, big).await;
    let message = send_files(&server, server.anna, &room, &[&name]).await;
    let request = Request::get(format!("/uploads/{name}")).header(header::ACCEPT_ENCODING, "identity")
        .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3001)))).body(Body::empty()).unwrap();
    let mut body = build_app_router(server.state.clone()).oneshot(request).await.unwrap().into_body();
    let mut read = body.frame().await.unwrap().unwrap().into_data().unwrap().len();
    deleted(&server, server.anna, &room, &message).await;
    while let Some(frame) = body.frame().await {
        read += frame.unwrap().into_data().unwrap().len();
    }
    assert_eq!(read, big.len());
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
}

/// One look for all of them: how long it takes must not grow with their number.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_with_many_files_closes_exactly_the_unused_ones() {
    let server = Server::start().await;
    let room = community_room(&server, "many").await;
    let mut names = Vec::new();
    for _ in 0..40 {
        names.push(server.upload(&room, server.anna, BYTES).await);
    }
    let message = send_files(&server, server.anna, &room, &names.iter().map(String::as_str).collect::<Vec<_>>()).await;
    // Used in a message, in the words of another, on a page and as a picture.
    send_files(&server, server.ben, &room, &[&names[3]]).await;
    server.say(&room, server.ben, &format!("see /uploads/{} here", names[17])).await;
    server.state.wdb.create_wiki_page(&room, "page", &format!("![](/uploads/{})", names[20]), server.ben, "", "", 0).await.unwrap();
    std::fs::write(server.file("some_settings.json"), json!({"picture": format!("/uploads/{}", names[39])}).to_string()).unwrap();
    deleted(&server, server.anna, &room, &message).await;
    for (at, name) in names.iter().enumerate() {
        let expected = if [3, 17, 20, 39].contains(&at) { StatusCode::OK } else { StatusCode::GONE };
        assert_eq!(opens(&server, name).await, expected, "file {at}");
    }
}

/// An address with an encoded letter opens the same file, so it is a use too.
#[tokio::test(flavor = "multi_thread")]
async fn an_encoded_name_counts_as_a_use() {
    let server = Server::start().await;
    let room = community_room(&server, "encoded").await;
    for words in [false, true] {
        let name = server.upload(&room, server.anna, BYTES).await;
        let message = send_files(&server, server.anna, &room, &[&name]).await;
        let encoded = name.replace('.', "%2e");
        if words {
            server.say(&room, server.ben, &format!("see /uploads/{encoded} here")).await;
        } else {
            send_files(&server, server.ben, &room, &[&encoded]).await;
        }
        deleted(&server, server.anna, &room, &message).await;
        assert_eq!(opens(&server, &name).await, StatusCode::OK, "in words: {words}");
    }
}

/// Nobody can delete a message twice, so a close that a stop cut short is
/// finished at the next start.
#[tokio::test(flavor = "multi_thread")]
async fn a_close_that_was_cut_short_is_finished_at_the_next_start() {
    let server = Server::start().await;
    let room = community_room(&server, "stopped").await;
    let mut closings = Vec::new();
    let mut names = Vec::new();
    for gone in [true, false] {
        let name = server.upload(&room, server.anna, BYTES).await;
        let message = send_files(&server, server.anna, &room, &[&name]).await;
        if gone {
            server.state.wdb.delete_message(&message, server.anna).await.unwrap();
        }
        assert_eq!(opens(&server, &name).await, StatusCode::OK);
        closings.push(json!({"channel_id": room, "message_id": message, "author": server.anna, "deleter": server.anna, "files": [name]}));
        names.push(name);
    }
    std::fs::write(server.file("upload_closings.json"), json!({"closings": closings}).to_string()).unwrap();
    let again = server.after_a_crash().await;
    assert_eq!(opens(&again, &names[0]).await, StatusCode::GONE, "its message is gone");
    assert_eq!(opens(&again, &names[1]).await, StatusCode::OK, "its message was never deleted");
    let left: Value = serde_json::from_slice(&std::fs::read(again.file("upload_closings.json")).unwrap()).unwrap();
    assert_eq!(left, json!({"closings": []}));
}

/// A bot's post carries no files, it can only write an address. Removing the post
/// closes what the bot uploaded for it, with a room or without.
#[tokio::test(flavor = "multi_thread")]
async fn a_removed_bot_post_closes_the_bots_own_files_it_names() {
    let server = Server::start().await;
    let (room, other) = (community_room(&server, "bots").await, community_room(&server, "elsewhere").await);
    for id in [&room, &other] {
        server.state.wdb.add_channel_member(id, server.bot, wabidb::domain::MemberRole::Member).await.unwrap();
    }
    let (here, nowhere, there) = (server.upload(&room, server.bot, BYTES).await, server.upload("", server.bot, BYTES).await, server.upload(&other, server.bot, BYTES).await);
    let (still_used, annas) = (server.upload("", server.bot, BYTES).await, server.upload(&room, server.anna, BYTES).await);
    let text = format!("See /uploads/{here}, (https://chat.example/uploads/{nowhere}?v=1) /uploads/{there} /uploads/{annas} and /uploads/{still_used}.");
    let post = server.say(&room, server.bot, &text).await;
    server.say(&other, server.ben, &format!("I kept /uploads/{still_used}")).await;
    deleted(&server, server.admin, &room, &post).await;
    assert_eq!(opens(&server, &here).await, StatusCode::GONE);
    assert_eq!(opens(&server, &nowhere).await, StatusCode::GONE);
    for name in [&there, &annas, &still_used] {
        assert_eq!(opens(&server, name).await, StatusCode::OK, "of another room, of a person, or still used");
    }
    // As Markdown and sentences write it.
    for (before, after) in [("_", "_"), ("**", "**"), ("", "-"), ("", "..."), ("[pic](", ")")] {
        let name = server.upload(&room, server.bot, BYTES).await;
        let post = server.say(&room, server.bot, &format!("See {before}/uploads/{name}{after}")).await;
        deleted(&server, server.admin, &room, &post).await;
        assert_eq!(opens(&server, &name).await, StatusCode::GONE, "{before}…{after}");
    }
    // For a person an address in a text is only an address, as before.
    let hers = server.upload(&room, server.anna, BYTES).await;
    let message = server.say(&room, server.anna, &format!("/uploads/{hers}")).await;
    deleted(&server, server.anna, &room, &message).await;
    assert_eq!(opens(&server, &hers).await, StatusCode::OK);
}

/// Closing the files can take a while and ends with a wait for the membership
/// gate. A ban holds that gate and then asks for the sign-ins: a delete that
/// still held its own would stop the ban, and everybody behind it, for good.
#[tokio::test(flavor = "multi_thread")]
async fn a_delete_that_waits_to_tell_people_does_not_hold_up_the_sign_ins() {
    let server = Arc::new(Server::start().await);
    let room = community_room(&server, "ban-meets-delete").await;
    let mut names = Vec::new();
    for _ in 0..20 { names.push(server.upload(&room, server.anna, BYTES).await); }
    let message = send_files(&server, server.anna, &room, &names.iter().map(String::as_str).collect::<Vec<_>>()).await;
    let mut socket = server.socket(server.anna).await;
    let state = server.state.clone();
    let gate = state.membership_gate.clone();
    // Somebody reading: the ban below waits for them, and the delete's last step behind the ban.
    let reader = gate.clone().read_owned().await;
    let ban = async {
        while !state.wdb.get_message_typed(&message).await.unwrap().is_some_and(|row| row.is_deleted) {
            tokio::time::sleep(Duration::from_micros(200)).await;
        }
        let writer = tokio::spawn(gate.clone().write_owned());
        while gate.try_read().is_ok() { tokio::task::yield_now().await; }
        for name in &names {
            while !state.upload_registry.is_revoked(name).await { tokio::time::sleep(Duration::from_millis(2)).await; }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let free = tokio::time::timeout(Duration::from_secs(3), state.revocations.write()).await.is_ok();
        drop(reader);
        drop(writer.await.unwrap());
        free
    };
    let (free, (event, answer)) = tokio::join!(
        ban,
        socket.ask("delete-message", json!({"channelId": room, "messageId": message}), &["message-deleted", "delete-error"])
    );
    assert_eq!(event, "message-deleted", "{answer}");
    assert!(free, "the delete kept its sign-in check while it waited for the membership gate");
}
