//! The small documents that the server keeps (`wabidb::projections::server_notes`), for tests
//! that look at them or need one that no request makes.
#![allow(dead_code)]

use serde_json::{json, Value};
use wabi_server::state::AppState;
use wabidb::projections::server_notes as notes;

/// Put this text in the place of a document, also one that cannot be read.
pub async fn write_note(state: &AppState, list: &str, key: &str, text: impl ToString) {
    let (key, text) = (format!("{list}\0{key}"), text.to_string());
    state.wdb.engine().change_tables(move |tables| tables.insert(notes::TABLE, key.as_bytes(), text.as_bytes())).await.unwrap();
}

/// The text of a document.
pub fn read_note(state: &AppState, list: &str, key: &str) -> Option<String> {
    let found = state.wdb.engine().projection_state().get(notes::TABLE, format!("{list}\0{key}").as_bytes()).unwrap();
    found.map(|text| String::from_utf8(text).unwrap())
}

/// A private room that is new, so it waits for encryption.
pub async fn waits_for_encryption(state: &AppState, room: &str) {
    let mode = json!({"mode": "pending_encryption", "createdAt": "2026-12-22T00:00:00Z", "chosenByUserId": null, "consentingUserIds": []});
    write_note(state, notes::NEW_ROOM_MODES, room, mode).await;
}

/// All the server knows about the experimental encryption, as older versions had it in
/// `e2ee_state.json`.
pub fn encryption_state(state: &AppState) -> Value {
    let all = |list| notes::all::<Value>(state.wdb.engine().projection_state(), list).unwrap();
    let devices: Vec<Value> = all(notes::ENCRYPTION_DEVICES).into_values().flat_map(|devices| devices.as_array().unwrap().clone()).collect();
    json!({
        "devices": devices, "rooms": all(notes::ENCRYPTED_ROOMS),
        "newRoomPolicies": all(notes::NEW_ROOM_MODES), "albumAgreements": all(notes::ALBUM_AGREEMENTS),
    })
}
