//! Small documents that the server keeps: lists of them, each with a name.
//!
//! What a document says only the server knows. Here it is a piece of JSON, under the
//! name of its list and a key in it.
//!
//! Older versions had each list in a file beside the database. Until the server has
//! taken that file over ([`take_over`]) the list is not here, and whoever asks for
//! something in it gets an error: "not known" must never pass for "there is none".

use crate::command::EventToWrite;
use crate::error::{Result, WabiError};
use crate::projections::handler::{DurableEvent, Projection};
use crate::store::ProjectionState;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const TABLE: &str = "server_notes";
pub const CHANGED: &str = "server_note_changed";

/// The devices of each account that takes part in the experimental encryption.
pub const ENCRYPTION_DEVICES: &str = "encryption_devices";
/// The private rooms with experimental encryption, and their wrapped keys.
pub const ENCRYPTED_ROOMS: &str = "encrypted_rooms";
/// Whether a new private room waits for encryption, or who chose readable text.
pub const NEW_ROOM_MODES: &str = "new_room_modes";
/// Who agreed to readable albums in a private room.
pub const ALBUM_AGREEMENTS: &str = "album_agreements";
/// Who deleted which direct chat for themselves.
pub const DELETED_CHATS: &str = "deleted_chats";

/// Every list there is. In a database that never had a change they are all here, with
/// nothing in them. When one is added, a database from before does not have it.
pub const LISTS: &[&str] = &[ENCRYPTION_DEVICES, ENCRYPTED_ROOMS, NEW_ROOM_MODES, ALBUM_AGREEMENTS, DELETED_CHATS];

/// The key of the row that says since when a list is here. No document has an empty one.
const HERE_SINCE: &str = "";

fn row_key(list: &str, key: &str) -> Vec<u8> {
    [list.as_bytes(), &[0], key.as_bytes()].concat()
}

// ---- The changes -----------------------------------------------------------

#[derive(Serialize, Deserialize)]
enum Change {
    Set { key: String, note: Value },
    Remove { key: String },
    /// What an older version kept in a file. From now on the list is here.
    TakeOver { notes: BTreeMap<String, Value>, at_micros: i64 },
}

fn event(list: &str, change: &Change) -> EventToWrite {
    EventToWrite {
        stream_id: list.to_owned(),
        event_type: CHANGED.to_owned(),
        payload: serde_json::to_vec(change).expect("JSON with texts as keys"),
    }
}

/// Put this document in the place of the one with the same key, if there is one.
pub fn set(list: &str, key: &str, note: Value) -> EventToWrite {
    event(list, &Change::Set { key: key.into(), note })
}

pub fn remove(list: &str, key: &str) -> EventToWrite {
    event(list, &Change::Remove { key: key.into() })
}

/// Take over what an older version kept in a file, once.
pub fn take_over(list: &str, notes: BTreeMap<String, Value>, at_micros: i64) -> EventToWrite {
    event(list, &Change::TakeOver { notes, at_micros })
}

fn refuse(reason: String) -> WabiError {
    WabiError::Validation { command: "server_note".into(), reason }
}

fn corrupt(list: &str, detail: impl ToString) -> WabiError {
    WabiError::Corrupt { location: format!("{TABLE}, {list}"), detail: detail.to_string() }
}

pub struct ServerNotesProjection;

impl Projection for ServerNotesProjection {
    fn event_type(&self) -> &str {
        CHANGED
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let list = event.stream_id.as_str();
        if !LISTS.contains(&list) {
            return Err(refuse(format!("there is no list {list}")));
        }
        let change = serde_json::from_slice(&event.payload).map_err(|error| corrupt(list, format!("{CHANGED} event: {error}")))?;
        let is_here = are_here(state, list)?;
        match change {
            Change::TakeOver { .. } if is_here => Err(refuse(format!("{list} is here already"))),
            Change::TakeOver { notes, at_micros } => {
                notes.iter().try_for_each(|(key, note)| put(state, list, key, note))?;
                state.insert(TABLE, row_key(list, HERE_SINCE), at_micros.to_string())
            }
            _ if !is_here => Err(not_here(list)),
            Change::Set { key, note } => put(state, list, &key, &note),
            Change::Remove { key } if key.is_empty() => Err(refuse("a document has a name".into())),
            Change::Remove { key } => state.remove(TABLE, &row_key(list, &key)).map(drop),
        }
    }
}

fn put(state: &ProjectionState, list: &str, key: &str, note: &Value) -> Result<()> {
    if key.is_empty() {
        return Err(refuse("a document has a name".into()));
    }
    state.insert(TABLE, row_key(list, key), serde_json::to_vec(note).expect("JSON"))
}

/// In a database that never had a change nobody wrote a document yet.
pub(crate) fn begin(state: &ProjectionState, at_micros: i64) -> Result<()> {
    LISTS.iter().try_for_each(|list| state.insert(TABLE, row_key(list, HERE_SINCE), at_micros.to_string()))
}

// ---- Reading ---------------------------------------------------------------

fn not_here(list: &str) -> WabiError {
    corrupt(list, "what an older version kept in a file is not taken over yet")
}

/// Whether the list is in the database. `false` until [`take_over`].
pub fn are_here(state: &ProjectionState, list: &str) -> Result<bool> {
    Ok(state.get(TABLE, &row_key(list, HERE_SINCE))?.is_some())
}

/// One document. `None`: there is none.
pub fn get<T: DeserializeOwned>(state: &ProjectionState, list: &str, key: &str) -> Result<Option<T>> {
    // First: a list that comes in between two looks would read as "there is none".
    if !are_here(state, list)? {
        return Err(not_here(list));
    }
    match state.get(TABLE, &row_key(list, key))? {
        Some(note) if !key.is_empty() => serde_json::from_slice(&note).map(Some).map_err(|error| corrupt(list, error)),
        _ => Ok(None),
    }
}

/// Every document of a list, by its key.
pub fn all<T: DeserializeOwned>(state: &ProjectionState, list: &str) -> Result<BTreeMap<String, T>> {
    let mut found = BTreeMap::new();
    each(state, list, |key, note| {
        found.insert(key.to_owned(), serde_json::from_slice(note).map_err(|error| corrupt(list, error))?);
        Ok(())
    })?;
    Ok(found)
}

/// The keys of a list.
pub fn keys(state: &ProjectionState, list: &str) -> Result<Vec<String>> {
    let mut found = Vec::new();
    each(state, list, |key, _| {
        found.push(key.to_owned());
        Ok(())
    })?;
    Ok(found)
}

fn each(state: &ProjectionState, list: &str, mut take: impl FnMut(&str, &[u8]) -> Result<()>) -> Result<()> {
    let (prefix, mut is_here) = (row_key(list, ""), false);
    state.try_prefix_scan(TABLE, &prefix, |key, note| {
        if key.len() == prefix.len() {
            is_here = true;
            return Ok(());
        }
        take(std::str::from_utf8(&key[prefix.len()..]).map_err(|error| corrupt(list, error))?, note)
    })?;
    if is_here { Ok(()) } else { Err(not_here(list)) }
}

/// For the check of a whole database: whether this row can be read.
pub(super) fn is_readable(key: &[u8], note: &[u8]) -> Result<()> {
    let mut parts = key.splitn(2, |byte| *byte == 0);
    let list = String::from_utf8_lossy(parts.next().unwrap_or_default());
    match parts.next() {
        Some(b"") => std::str::from_utf8(note).ok().and_then(|since| since.parse::<i64>().ok()).map(drop)
            .ok_or_else(|| corrupt(&list, "since when it is here")),
        Some(_) => serde_json::from_slice::<Value>(note).map(drop).map_err(|error| corrupt(&list, error)),
        None => Err(corrupt(&list, "a key without a list")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn apply(state: &ProjectionState, event: EventToWrite) -> Result<()> {
        let EventToWrite { stream_id, event_type, payload } = event;
        ServerNotesProjection.apply(&DurableEvent { commit_seq: 1, stream_id, event_type, payload }, state)
    }

    #[test]
    fn a_list_is_unknown_until_it_is_taken_over() {
        let state = ProjectionState::new();
        assert!(get::<Value>(&state, DELETED_CHATS, "dm-1").is_err());
        assert!(all::<Value>(&state, DELETED_CHATS).is_err());
        assert!(apply(&state, set(DELETED_CHATS, "dm-1", json!({"8": 1}))).is_err(), "nobody writes into it meanwhile");
        assert!(apply(&state, remove(DELETED_CHATS, "dm-1")).is_err());

        let from_the_file = BTreeMap::from([("dm-1".to_owned(), json!({"8": 1})), ("dm-2".to_owned(), json!({}))]);
        apply(&state, take_over(DELETED_CHATS, from_the_file.clone(), 5)).unwrap();
        assert_eq!(all::<Value>(&state, DELETED_CHATS).unwrap(), from_the_file);
        assert_eq!(get::<Value>(&state, DELETED_CHATS, "dm-3").unwrap(), None);
        assert!(!are_here(&state, ENCRYPTED_ROOMS).unwrap(), "each list for itself");
        assert!(apply(&state, take_over(DELETED_CHATS, BTreeMap::new(), 6)).is_err(), "only once");
    }

    #[test]
    fn a_document_is_replaced_and_removed_in_its_own_list_only() {
        let state = ProjectionState::new();
        begin(&state, 1).unwrap();
        for list in LISTS {
            apply(&state, set(list, "a", json!([list]))).unwrap();
        }
        apply(&state, set(NEW_ROOM_MODES, "a", json!("other"))).unwrap();
        apply(&state, set(NEW_ROOM_MODES, "ab", json!(2))).unwrap();
        apply(&state, remove(ALBUM_AGREEMENTS, "a")).unwrap();
        assert_eq!(all::<Value>(&state, NEW_ROOM_MODES).unwrap(), BTreeMap::from([("a".to_owned(), json!("other")), ("ab".to_owned(), json!(2))]));
        assert_eq!(keys(&state, NEW_ROOM_MODES).unwrap(), ["a", "ab"]);
        assert!(keys(&state, ALBUM_AGREEMENTS).unwrap().is_empty());
        assert_eq!(get::<Value>(&state, ENCRYPTED_ROOMS, "a").unwrap(), Some(json!([ENCRYPTED_ROOMS])));
        assert!(apply(&state, set("something_else", "a", json!(1))).is_err());
        assert!(apply(&state, set(NEW_ROOM_MODES, "", json!(1))).is_err());
        assert!(apply(&state, remove(NEW_ROOM_MODES, "")).is_err());
        assert_eq!(get::<Value>(&state, NEW_ROOM_MODES, "").unwrap(), None);
    }

    #[test]
    fn a_document_that_cannot_be_read_is_an_error() {
        let state = ProjectionState::new();
        begin(&state, 1).unwrap();
        state.insert(TABLE, row_key(ENCRYPTED_ROOMS, "dm-1"), "{ damaged").unwrap();
        assert!(get::<Value>(&state, ENCRYPTED_ROOMS, "dm-1").is_err());
        assert!(all::<Value>(&state, ENCRYPTED_ROOMS).is_err());
        assert!(is_readable(&row_key(ENCRYPTED_ROOMS, "dm-1"), b"{ damaged").is_err());
        assert!(is_readable(&row_key(ENCRYPTED_ROOMS, ""), b"1").is_ok());
        assert!(is_readable(b"nothing", b"1").is_err());
    }
}
