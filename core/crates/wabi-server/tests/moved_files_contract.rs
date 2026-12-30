//! What versions before layout 3 of the database kept in two files beside it
//! (`moved_files.rs`): the first start brings it in, once, and whoever goes back gets
//! the files again.
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use wabi_server::{moved_files::write_old_files, state::AppState};
use wabidb::{engine::wabi_store::WabiStore, projections::server_notes as notes};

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
/// with another person waits for encryption.
async fn used() -> (Server, String, String) {
    let s = Server::start().await;
    let (deleted, waiting) = (s.dm(s.anna, s.ben).await, s.dm(s.anna, s.outsider).await);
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
    assert_eq!(written.iter().copied().collect::<std::collections::BTreeSet<_>>(), FILES.into());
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
