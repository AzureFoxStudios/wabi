//! Deleting a community room closes the files uploaded in it: each answers 410
//! "removed" from then on, except a file something outside the deleted rooms
//! still uses. Nothing is erased, also with the owner's rule to erase the files
//! of deleted messages. All accounts, rooms and files are made up.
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
use wabi_server::upload_uses::{upload_in_use_elsewhere, upload_in_use_outside_rooms};
use wabidb::engine::wabi_store::WabiStore;

async fn delete_room(server: &Server, room: &str) -> Value {
    let (status, answer) = server.call("DELETE", &format!("/channels/{room}"), server.owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    answer
}

#[tokio::test(flavor = "multi_thread")]
async fn deleting_a_room_closes_its_files_and_keeps_what_another_room_uses() {
    let server = Server::start().await;
    erase_rule(&server, true);
    let (room, other) = (community_room(&server, "going").await, community_room(&server, "staying").await);
    let (alone, _) = post(&server, server.anna, &room).await;
    let (forwarded, _) = post(&server, server.anna, &room).await;
    send_files(&server, server.ben, &other, &[&forwarded]).await;
    let never_sent = server.upload(&room, server.ben, BYTES).await;
    let (elsewhere, _) = post(&server, server.anna, &other).await;

    let answer = delete_room(&server, &room).await;
    assert_eq!((&answer["filesStopped"], &answer["filesStillUsed"], &answer["filesNotStopped"]), (&json!(2), &json!(1), &json!(0)));
    assert_eq!(opens(&server, &alone).await, StatusCode::GONE);
    assert_eq!(opens(&server, &never_sent).await, StatusCode::GONE);
    assert_eq!(opens(&server, &forwarded).await, StatusCode::OK, "another room shows it");
    assert_eq!(opens(&server, &elsewhere).await, StatusCode::OK, "another room's own file");
    for name in [&alone, &never_sent, &forwarded] {
        assert!(on_disk(&server, name), "nothing is erased by deleting a room");
    }
    assert_eq!(erase_log(&server), Vec::<Value>::new());
    assert_eq!(noted(&server), json!({"closings": []}));
    let again = server.after_a_crash().await;
    assert_eq!(opens(&again, &alone).await, StatusCode::GONE);
    assert_eq!(opens(&again, &forwarded).await, StatusCode::OK);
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
        for what in ["wiki", "album", "forum", "incident", "board", "review", "live", "words"] {
            assert!(upload_in_use_elsewhere(state, &file(what), "").await, "{what} is a use");
            assert_eq!(upload_in_use_outside_rooms(state, &file(what), &gone).await, counts, "{what}");
        }
    }
    // Without a room: somebody's picture, a settings file, a place nobody thought of.
    state.wdb.update_user(server.anna, wabidb::domain::UserUpdate { profile_picture: Some(address("face.png")), ..Default::default() }).await.unwrap();
    setting(&server, "frontend_app_metadata", json!({"iconUrl": address("icon.png")}));
    state.wdb.engine().projection_state().insert("some_later_store", room.as_bytes().to_vec(), b"/uploads/later.png".to_vec(), 1);
    // A row that cannot be read.
    state.wdb.engine().projection_state().insert("gallery_works", b"broken".to_vec(), b"\xff\xff/uploads/broken.png".to_vec(), 1);
    for name in ["face.png", "icon.png", "later.png", "broken.png"] {
        assert!(upload_in_use_outside_rooms(state, name, &gone).await, "{name}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rooms_deleted_together_do_not_keep_each_others_files() {
    let server = Server::start().await;
    let voice = server.state.wdb.create_channel("Voice", wabidb::domain::ChannelKind::Voice, server.owner, false).await.unwrap();
    let inside = community_room(&server, "Notes").await;
    server.state.wdb.update_channel(&inside, &json!({"parent_id": voice}), server.owner).await.unwrap();
    server.state.wdb.add_channel_member(&voice, server.anna, wabidb::domain::MemberRole::Member).await.unwrap();
    let name = server.upload(&inside, server.anna, BYTES).await;
    server.say(&voice, server.anna, &format!("/uploads/{name}")).await;
    let answer = delete_room(&server, &voice).await;
    assert_eq!(answer["filesStopped"], 1, "{answer}");
    assert_eq!(opens(&server, &name).await, StatusCode::GONE);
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
