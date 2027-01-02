//! The messages in layout 1: each as one encoded record, once by its id (`messages`) and once more
//! in the order of its room (`message_versions`). The versions with a log had them like that too.

use super::rows::{self, Table};
use crate::error::{Result, WabiError};
use crate::format::versioned::{self, RecordFormat};
use crate::projections::codec::readable;
use crate::projections::handler::{DurableEvent, Projection};
use crate::store::{end_of_prefix, ProjectionState};
use serde::{Deserialize, Serialize};

/// The record. The fields are in the order in which they came. Never change it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct OldMessage {
    pub message_id: String,
    pub channel_id: String,
    pub author_user_id: u64,
    pub author_device_id: String,
    pub created_at_micros: i64,
    pub body: String,
    pub idempotency_key: Option<String>,
    pub edit_history: Vec<(i64, String)>,
    pub edited_at_micros: Option<i64>,
    pub is_deleted: bool,
    // The oldest records end here, and the ones of two weeks in July 2026 after the next field.
    pub is_spoiler: bool,
    /// Address, name and size.
    pub files: Vec<(String, String, u64)>,
    // Version 1 ends here, and the last ones that were written before there were versions.
    pub is_pinned: bool,
    pub reply_to: Option<String>,
    pub gif_url: Option<String>,
    pub emoji_url: Option<String>,
    pub emoji_name: Option<String>,
    pub entities_json: Option<String>,
}

impl OldMessage {
    /// Take out everything a person wrote or attached. What stays says that there was a message:
    /// ids, room, author, times and the deleted mark.
    pub(in crate::import) fn erase_content(&mut self) {
        self.body.clear();
        self.edit_history.clear();
        self.files.clear();
        (self.is_spoiler, self.is_pinned) = (false, false);
        for text in
            [&mut self.reply_to, &mut self.gif_url, &mut self.emoji_url, &mut self.emoji_name, &mut self.entities_json]
        {
            *text = None;
        }
    }
}

const FORMAT: RecordFormat = RecordFormat::new(*b"MESG", "messages projection");

/// How many fields the records lack that were written before there were versions: the oldest
/// ones, the ones from July 2026, and the last ones, which are the same as version 1. In each of
/// these fields "nothing" is one zero byte.
const WITHOUT_A_VERSION_LACK: [usize; 3] = [8, 7, VERSION_1_LACKS];
const VERSION_1_LACKS: usize = 6;

pub(crate) fn decode(bytes: &[u8]) -> Result<OldMessage> {
    versioned::decode(
        &FORMAT,
        bytes,
        |version, body| match version {
            1 => Some(decode_without(&[VERSION_1_LACKS], body)),
            2 => Some(decode_without(&[0], body)),
            _ => None,
        },
        |body| decode_without(&WITHOUT_A_VERSION_LACK, body),
    )
}

fn corrupt(detail: impl Into<String>) -> WabiError {
    WabiError::Corrupt { location: FORMAT.location.into(), detail: detail.into() }
}

/// A record that lacks one of these numbers of fields at its end.
fn decode_without(lacks: &[usize], body: &[u8]) -> Result<OldMessage> {
    const MOST: usize = WITHOUT_A_VERSION_LACK[0];
    let filled = [body, &[0; MOST]].concat();
    let (message, left) = postcard::take_from_bytes(&filled)
        .map_err(|error| corrupt(format!("postcard decode failed: {error}")))?;
    match MOST.checked_sub(left.len()) {
        Some(lacked) if lacks.contains(&lacked) => Ok(message),
        _ => Err(corrupt("a message has more or fewer fields than its version")),
    }
}

/// Version 2 is written only for a message that has something in the fields version 1 lacks.
pub(crate) fn encode(message: &OldMessage) -> Vec<u8> {
    let mut bytes = versioned::encode(&FORMAT, 2, message);
    let texts = [&message.reply_to, &message.gif_url, &message.emoji_url, &message.emoji_name, &message.entities_json];
    if !message.is_pinned && texts.iter().all(|text| text.is_none()) {
        bytes[versioned::HEADER_LEN - 1] = 1;
        bytes.truncate(bytes.len() - VERSION_1_LACKS);
    }
    bytes
}

// ---- The keys --------------------------------------------------------------

/// How the keys of all rows of a room begin, in both tables.
fn of_room(room: &str) -> Vec<u8> {
    [&(room.len() as u64).to_le_bytes(), room.as_bytes()].concat()
}

/// The key of a message in `messages`.
pub(in crate::import) fn key(room: &str, message_id: &str) -> Vec<u8> {
    [&of_room(room)[..], &(message_id.len() as u64).to_le_bytes(), message_id.as_bytes()].concat()
}

/// Its key in `message_versions`. The rows of a room are in the order of their times, and those of
/// one moment in the order of their changes.
pub(in crate::import) fn version_key(room: &str, created: i64, seq: u64, message_id: &str) -> Vec<u8> {
    let (created, seq, id_length) = (created.to_be_bytes(), seq.to_be_bytes(), (message_id.len() as u64).to_le_bytes());
    [&of_room(room)[..], &created, &seq, &id_length, message_id.as_bytes()].concat()
}

/// The time and the number of the change in such a key.
pub(in crate::import) fn place_in(version_key: &[u8], room: &str) -> Option<(i64, u64)> {
    let (_, place) = version_key.split_at_checked(8 + room.len())?;
    let (created, rest) = place.split_first_chunk()?;
    Some((i64::from_be_bytes(*created), u64::from_be_bytes(*rest.first_chunk()?)))
}

/// The number of the change that wrote a row of `message_versions`.
fn change_in(version_key: &[u8], room: &str) -> Option<u64> {
    place_in(version_key, room).map(|(_, seq)| seq)
}

// ---- The changes in a log --------------------------------------------------

/// What the changes of messages in a log do. Each brings the whole message as it was after the
/// change.
pub(in crate::import) struct MessagesProjection;

/// Store an edited or deleted message in place of everything stored for it, so the text that was
/// edited out or deleted is not kept. A deleted message is stored without its content, also when an
/// older version's event still has it.
fn replace_versions(state: &ProjectionState, mut message: OldMessage, commit_seq: u64) -> Result<()> {
    if message.is_deleted {
        message.erase_content();
    }
    state.erase(|sql| rows::delete_versions(sql, &message.channel_id, &message.message_id))?;
    store_version(state, &message, commit_seq)
}

/// Store one event's version of a message: it becomes the latest row, and a version row is added.
/// Both rows hold the same bytes and take their id from `message`, so the tables cannot disagree
/// about a message's id.
fn store_version(state: &ProjectionState, message: &OldMessage, commit_seq: u64) -> Result<()> {
    let (room, id, record) = (&message.channel_id, &message.message_id, encode(message));
    let version = version_key(room, message.created_at_micros, commit_seq, id);
    state.write(|sql| {
        rows::put_message(sql, &key(room, id), room, id, message.author_user_id, &record)?;
        rows::put_version(sql, &version, room, id, &record)
    })
}

impl Projection for MessagesProjection {
    fn event_type(&self) -> &str {
        "message_created"
    }

    fn event_types(&self) -> Vec<&str> {
        vec!["message_created", "message_edited", "message_deleted", "channel_messages_cleared"]
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        match event.event_type.as_str() {
            "message_created" => store_version(state, &Self::created(event)?, event.commit_seq),
            "message_edited" => replace_versions(state, decode(&event.payload)?, event.commit_seq),
            "message_deleted" => {
                let message = OldMessage { is_deleted: true, ..decode(&event.payload)? };
                replace_versions(state, message, event.commit_seq)
            }
            "channel_messages_cleared" => Self::clear(event, state),
            _ => Ok(()),
        }
    }
}

impl MessagesProjection {
    /// The message that a `message_created` event stores.
    pub(in crate::import) fn created(event: &DurableEvent) -> Result<OldMessage> {
        let mut message = decode(&event.payload)?;
        // The first versions left it to the number of the change.
        if message.message_id.trim().is_empty() {
            message.message_id = format!("msg_{:x}", event.commit_seq);
        }
        Ok(message)
    }

    /// Every message of a room was deleted.
    fn clear(event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Cleared {
            channel_id: String,
            cleared_at_micros: i64,
        }
        let clear: Cleared = serde_json::from_slice(&event.payload)
            .map_err(|error| corrupt(format!("a change that empties a room cannot be read: {error}")))?;
        if clear.channel_id.is_empty() || clear.channel_id != event.stream_id {
            return Err(corrupt("a change that empties a room is in the stream of another one"));
        }
        let mut messages = Vec::new();
        Self::each(state, Table::Messages, &clear.channel_id, |_key, record| {
            let message = decode(record)?;
            if !message.is_deleted {
                messages.push(message);
            }
            Ok(())
        })?;
        for message in messages {
            let message = OldMessage { is_deleted: true, edited_at_micros: Some(clear.cleared_at_micros), ..message };
            replace_versions(state, message, event.commit_seq)?;
        }
        Ok(())
    }

    /// Every row that a room has in a table.
    fn each(
        state: &ProjectionState,
        table: Table,
        room: &str,
        mut each: impl FnMut(&[u8], &[u8]) -> Result<()>,
    ) -> Result<()> {
        let from = of_room(room);
        let to = end_of_prefix(&from);
        state.read(|sql| {
            rows::scan(sql, table, &from, to.as_deref(), false, |key, record| each(key, record).map(|()| true))
        })
    }

    /// The last change that a message has. `None` when it is not there, or when its two rows do not
    /// say the same: that is what a file looks like that was copied while it changed.
    pub(in crate::import) fn last_change(state: &ProjectionState, room: &str, id: &str) -> Result<Option<u64>> {
        state.read(|sql| {
            let versions = rows::versions_as_stored(sql, &key(room, id), room, id)?;
            Ok(versions.iter().filter_map(|key| change_in(key, room)).max())
        })
    }

    /// The first of the changes that deleted everything in a room which left a message there: one
    /// that is older, and not deleted. `changes` are in order.
    pub(in crate::import) fn not_cleared(state: &ProjectionState, room: &str, changes: &[u64]) -> Result<Option<u64>> {
        let mut found = None::<u64>;
        Self::each(state, Table::MessageVersions, room, |key, record| {
            let last = change_in(key, room).unwrap_or(u64::MAX);
            let next = changes.get(changes.partition_point(|change| *change <= last)).copied();
            if let Some(next) = next.filter(|next| found.is_none_or(|found| *next < found)) {
                if readable("message_versions", key, decode(record)).is_some_and(|message| !message.is_deleted) {
                    found = Some(next);
                }
            }
            Ok(())
        })?;
        Ok(found)
    }

    /// Versions before 28 December 2026 kept every version of a message, and what a deleted one had
    /// said. Leave of each message what [`replace_versions`] leaves.
    pub(in crate::import) fn erase_what_was_replaced(state: &ProjectionState) -> Result<()> {
        let mut messages = state.read(rows::messages_with_versions)?;
        state.read(|sql| {
            rows::scan(sql, Table::Messages, &[], None, false, |key, record| {
                if let Some(message) = readable("messages", key, decode(record)).filter(|message| message.is_deleted) {
                    messages.insert((message.channel_id, message.message_id));
                }
                Ok(true)
            })
        })?;
        for (room, id) in messages {
            let seq = Self::last_change(state, &room, &id)?;
            let record = state.read(|sql| rows::get(sql, Table::Messages, &key(&room, &id)))?;
            if let (Some(seq), Some(record)) = (seq, record) {
                replace_versions(state, decode(&record)?, seq)?;
            }
        }
        Ok(())
    }
}
