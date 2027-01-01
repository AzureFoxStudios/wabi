//! What versions before layout 3 of the database kept in two files beside it
//! (`moved_files.rs`): the first start brings it in, once, and whoever goes back gets
//! the files again.
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use wabi_server::{moved_files::{self, write_old_files}, seen_files::SeenFiles, state::AppState};
use wabidb::{engine::wabi_store::WabiStore, projections::{channels::insert_raw_for_tests, server_notes as notes}};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/saved_notes.rs"]
mod saved_notes;
use private_chat_server::Server;

const FILES: [&str; 2] = ["conversation_hidden.json", "e2ee_state.json"];
const KEY: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

fn all(state: &AppState) -> BTreeMap<&'static str, BTreeMap<String, Value>> {
    notes::LISTS.iter().map(|list| (*list, notes::all(state.wdb.engine().projection_state(), list).unwrap())).collect()
}

/// A server on which something is in every list: Anna deleted her chat with Ben, and one
/// with another person waits for encryption. Each new chat has a mode, so both have.
async fn used() -> (Server, String, String) {
    let s = Server::start().await;
    let (deleted, waiting) = (s.dm(s.anna, s.ben).await, s.dm(s.anna, s.outsider).await);
    saved_notes::waits_for_encryption(&s.state, &deleted).await;
    s.say(&deleted, s.ben, "from before").await;
    let later = chrono::Utc::now().timestamp_micros() + 1;
    s.state.conversation_hidden.delete_for(&deleted, &[s.anna], later, &Default::default()).await.unwrap();
    saved_notes::waits_for_encryption(&s.state, &waiting).await;
    let device = json!({"deviceId": "device-of-anna", "label": "Phone", "encryptionPublicKey": KEY, "signingPublicKey": KEY});
    let (status, answer) = s.call("POST", "/e2ee/devices", s.anna, device).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let room = json!({"channelId": "group-1", "enabled": true, "epoch": 2, "membershipRevision": 5, "enabledByUserId": s.anna,
        "enabledAt": "2026-10-01T00:00:00Z", "rekeyedAt": "2026-10-02T00:00:00Z", "envelopes": []});
    saved_notes::write_note(&s.state, notes::ENCRYPTED_ROOMS, "group-1", room).await;
    saved_notes::write_note(&s.state, notes::ALBUM_AGREEMENTS, "group-1", json!([s.anna, s.ben])).await;
    (s, deleted, waiting)
}

/// As a version before leaves it: the files, and nothing of it in the database.
async fn as_before(s: &Server) {
    let written = write_old_files(&s.file("wabidb/wabi.sqlite3"), s.dir.path()).unwrap();
    assert_eq!(written.into_iter().collect::<BTreeMap<_, _>>(), FILES.map(|name| (name, true)).into());
    s.state.wdb.engine().change_tables(|tables| tables.clear_table(notes::TABLE)).await.unwrap();
}

#[tokio::test]
async fn the_first_start_brings_the_files_in_and_no_later_one_reads_them() {
    let (s, deleted, waiting) = used().await;
    let before = all(&s.state);
    assert!(before.values().all(|list| !list.is_empty()), "{before:?}");
    as_before(&s).await;
    let files = FILES.map(|name| std::fs::read(s.file(name)).unwrap());

    let s = s.after_a_crash().await;
    assert_eq!(all(&s.state), before);
    assert_eq!(FILES.map(|name| std::fs::read(s.file(name)).unwrap()), files, "they stay as they were");
    let holds = async |s: &Server| {
        assert_eq!(s.get(&format!("/messages/{deleted}"), s.anna).await.0, StatusCode::FORBIDDEN);
        assert_eq!(s.get(&format!("/messages/{deleted}"), s.ben).await.0, StatusCode::OK);
        let text = json!({"channel_id": waiting, "content": "readable"});
        assert_eq!(s.call("POST", "/messages", s.anna, text).await.0, StatusCode::FORBIDDEN);
        let devices = s.get("/e2ee/devices", s.anna).await.1;
        assert_eq!(devices["devices"][0]["deviceId"], "device-of-anna");
    };
    holds(&s).await;

    // From now on they may be anything.
    for name in FILES {
        std::fs::write(s.file(name), "{ damaged").unwrap();
    }
    let s = s.after_a_crash().await;
    holds(&s).await;
    for name in FILES {
        std::fs::remove_file(s.file(name)).unwrap();
    }
    let s = s.after_a_crash().await;
    holds(&s).await;
    assert_eq!(s.get("/admin/server-rules", s.owner).await.1["unreadableFiles"], json!([]));
    assert_eq!(all(&s.state), before);
}

/// Whoever goes back to a version before gets what is known now, not what it was at the
/// move.
#[tokio::test]
async fn the_way_back_writes_what_is_known_now() {
    let (s, deleted, _) = used().await;
    as_before(&s).await;
    let s = s.after_a_crash().await;
    s.state.conversation_hidden.reopen_for(&deleted, s.anna as i64).await.unwrap();
    let before = all(&s.state);
    as_before(&s).await;
    let hidden: Value = serde_json::from_slice(&std::fs::read(s.file(FILES[0])).unwrap()).unwrap();
    assert_eq!(hidden["channels"][&deleted][s.anna.to_string()]["deleted"], false);
    assert_eq!(all(&s.after_a_crash().await.state), before);
}

/// Whether Anna can write readable text in each of these private chats. She cannot while
/// one waits for encryption.
async fn take_readable_text(s: &Server, rooms: &[String]) -> Vec<bool> {
    let mut found = Vec::new();
    for room in rooms {
        let (status, answer) = s.call("POST", "/messages", s.anna, json!({"channel_id": room, "content": "readable"})).await;
        assert!(status == StatusCode::OK || answer.to_string().contains("Encryption is pending"), "{status} {answer}");
        found.push(status == StatusCode::OK);
    }
    found
}

/// Two private chats without a mode: a new one, and one from before each new chat had one.
async fn without_a_mode(s: &Server) -> Vec<String> {
    let rooms = vec![s.dm(s.anna, s.outsider).await, s.dm(s.anna, s.admin).await];
    let mut old = s.state.wdb.get_channel(&rooms[1]).await.unwrap().unwrap();
    old.created_at_micros = 1_790_000_000_000_000;
    let (id, row) = (rooms[1].clone(), serde_json::to_vec(&old).unwrap());
    s.state.wdb.engine().change_tables(move |tables| insert_raw_for_tests(tables, &id, &row)).await.unwrap();
    rooms
}

/// An older version that lost the file took that for "nothing is encrypted", and wrote a new
/// one when the next app came. So a chat that it should name and does not is no readable one.
#[tokio::test]
async fn a_chat_that_the_file_should_name_waits_for_encryption() {
    let s = Server::start().await;
    let mut rooms = without_a_mode(&s).await;
    rooms.push(s.dm(s.anna, s.ben).await);
    s.say(&rooms[2], s.ben, "wabi-e2ee-v1:e30").await;
    as_before(&s).await;
    let now = s.after_a_crash().await;
    assert_eq!(take_readable_text(&now, &rooms).await, [false, true, false]);
    assert_eq!(take_readable_text(&now.after_a_crash().await, &rooms).await, [false, true, false]);

    // Without any file the owner is asked. Going on opens no chat.
    std::fs::remove_file(s.file(FILES[1])).unwrap();
    let now = s.after_a_crash().await;
    assert!(now.state.seen_files.waits_for(FILES[1]));
    moved_files::go_on_without(&now.state.wdb, &now.state.config.data_dir, &now.state.seen_files, FILES[1]).await.unwrap();
    let now = now.after_a_crash().await;
    assert!(!now.state.seen_files.is_waiting());
    assert_eq!(take_readable_text(&now, &rooms).await, [false; 3]);
}

/// When no encrypted message is stored, nothing shows that the file is missing. Each chat
/// that was made since new ones have a mode waits for encryption then. An older one does on a
/// server that had a version with the file. Elsewhere it is a readable one, and stays so.
#[tokio::test]
async fn without_the_file_no_chat_opens_that_should_have_a_mode() {
    let s = Server::start().await;
    let rooms = without_a_mode(&s).await;
    // It was encrypted, and its only message is gone by now.
    let sealed = s.say(&rooms[0], s.anna, "wabi-e2ee-v1:e30").await;
    s.state.wdb.erase_messages(&rooms[0], &[sealed], 0).await.unwrap();
    as_before(&s).await;
    FILES.iter().for_each(|name| std::fs::remove_file(s.file(name)).unwrap());
    let now = s.after_a_crash().await;
    assert!(!now.state.seen_files.is_waiting());
    assert_eq!(take_readable_text(&now, &rooms).await, [false; 2]);

    std::fs::remove_file(s.file("seen_files.json")).unwrap();
    assert_eq!(take_readable_text(&s.after_a_crash().await, &rooms).await, [false, true]);
    // A first start that is cut off leaves its own list. That says nothing about before.
    SeenFiles::open(s.dir.path(), &s.file("blacklist"));
    assert!(s.file("seen_files.json").is_file());
    let now = s.after_a_crash().await;
    assert_eq!(take_readable_text(&now, &rooms).await, [false, true]);
    assert!(!std::fs::read_to_string(now.file("seen_files.json")).unwrap().contains("just_made"), "only until a start is done");
}

/// The files say what people delete from then on, so they do not stay for good.
#[tokio::test]
async fn the_files_go_when_the_server_has_run_on_ten_different_days() {
    let (s, ..) = used().await;
    as_before(&s).await;
    let s = s.after_a_crash().await;
    let before = all(&s.state);
    let forget = async |day, may_go| moved_files::forget(&s.state.wdb, &s.state.seen_files, day, may_go).await.unwrap();
    for day in 1..10 {
        assert!(!forget(day, true).await, "day {day}");
    }
    assert!(!forget(10, false).await, "the older files of the database are still there");
    assert!(FILES.iter().all(|name| s.file(name).is_file()));
    // Somebody put another one there. Nothing reads it, and it may be the only copy.
    std::fs::write(s.file(FILES[0]), "{}").unwrap();
    assert!(forget(11, true).await);
    assert_eq!(FILES.map(|name| s.file(name).exists()), [true, false]);
    std::fs::remove_file(s.file(FILES[0])).unwrap();
    let s = s.after_a_crash().await;
    assert!(!s.state.seen_files.is_waiting(), "nobody misses them");
    assert_eq!(all(&s.state), before);
}
