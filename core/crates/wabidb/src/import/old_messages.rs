//! Messages as they were stored before layout 2 of the database: each as one
//! encoded record, once by its id (`messages`) and once more in the order of its
//! room (`message_versions`). The versions with a log did that, and so did layout 1.
//!
//! Only this file knows the old form. It takes the messages from the two tables
//! ([`bring_over`]) or from a log ([`FromTheLog`]), and writes the two tables for
//! the way back ([`write`]).

use super::cannot;
use crate::error::{Result, WabiError};
use crate::format::versioned::{self, RecordFormat};
use crate::projections::handler::{DurableEvent, Projection};
use crate::projections::messages::{
    DeletedBy, FileAttachmentRecord, MessageExtras, MessageRecord, CLEARED, CREATED, DELETED, EDITED,
};
use crate::store::messages::{self as rows, Found};
use crate::store::{sql_error, Opened, ProjectionState};
use rusqlite::{params, Connection, OptionalExtension};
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
    // The oldest records end here.
    pub is_spoiler: bool,
    /// Address, name and size.
    pub files: Vec<(String, String, u64)>,
    // Version 1 ends here, and what was written before there were versions.
    pub is_pinned: bool,
    pub reply_to: Option<String>,
    pub gif_url: Option<String>,
    pub emoji_url: Option<String>,
    pub emoji_name: Option<String>,
    pub entities_json: Option<String>,
}

const FORMAT: RecordFormat = RecordFormat::new(*b"MESG", "messages projection");

/// How many fields the oldest records lack, and version 1. In each of these
/// fields "nothing" is one zero byte.
const OLDEST_LACKS: usize = 8;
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
        |body| decode_without(&[VERSION_1_LACKS, OLDEST_LACKS], body),
    )
}

fn corrupt(detail: impl Into<String>) -> WabiError {
    WabiError::Corrupt { location: FORMAT.location.into(), detail: detail.into() }
}

/// A record that lacks one of these numbers of fields at its end.
fn decode_without(lacks: &[usize], body: &[u8]) -> Result<OldMessage> {
    let filled = [body, &[0; OLDEST_LACKS]].concat();
    let (message, left) = postcard::take_from_bytes(&filled)
        .map_err(|error| corrupt(format!("postcard decode failed: {error}")))?;
    match OLDEST_LACKS.checked_sub(left.len()) {
        Some(lacked) if lacks.contains(&lacked) => Ok(message),
        _ => Err(corrupt("a message has more or fewer fields than its version")),
    }
}

/// The bytes that the last version with a log wrote.
pub(crate) fn encode(message: &OldMessage) -> Vec<u8> {
    let mut bytes = versioned::encode(&FORMAT, 2, message);
    let texts = [&message.reply_to, &message.gif_url, &message.emoji_url, &message.emoji_name, &message.entities_json];
    if !message.is_pinned && texts.iter().all(|text| text.is_none()) {
        bytes[versioned::HEADER_LEN - 1] = 1;
        bytes.truncate(bytes.len() - VERSION_1_LACKS);
    }
    bytes
}

impl From<OldMessage> for MessageRecord {
    /// What this version keeps of it. Of a deleted one that is nothing that anybody
    /// wrote.
    fn from(old: OldMessage) -> Self {
        let message = Self {
            message_id: old.message_id,
            channel_id: old.channel_id,
            author_user_id: old.author_user_id,
            created_at_micros: old.created_at_micros,
            is_deleted: old.is_deleted,
            ..Self::default()
        };
        if old.is_deleted {
            let at = old.edited_at_micros.unwrap_or(old.created_at_micros);
            return Self { edited_at_micros: Some(at), ..message };
        }
        let file = |(file_url, file_name, file_size)| FileAttachmentRecord { file_url, file_name, file_size };
        Self {
            author_device_id: old.author_device_id,
            encrypted_body_ref: old.body,
            edited_at_micros: old.edited_at_micros,
            is_spoiler: old.is_spoiler,
            files: old.files.into_iter().map(file).collect(),
            extras: MessageExtras {
                is_pinned: old.is_pinned,
                reply_to: old.reply_to,
                gif_url: old.gif_url,
                emoji_url: old.emoji_url,
                emoji_name: old.emoji_name,
                entities_json: old.entities_json,
            },
            ..message
        }
    }
}

impl From<MessageRecord> for OldMessage {
    fn from(message: MessageRecord) -> Self {
        let extras = message.extras;
        Self {
            message_id: message.message_id,
            channel_id: message.channel_id,
            author_user_id: message.author_user_id,
            author_device_id: message.author_device_id,
            created_at_micros: message.created_at_micros,
            body: message.encrypted_body_ref,
            idempotency_key: None,
            edit_history: Vec::new(),
            edited_at_micros: message.edited_at_micros,
            is_deleted: message.is_deleted,
            is_spoiler: message.is_spoiler,
            files: message.files.into_iter().map(|file| (file.file_url, file.file_name, file.file_size)).collect(),
            is_pinned: extras.is_pinned,
            reply_to: extras.reply_to,
            gif_url: extras.gif_url,
            emoji_url: extras.emoji_url,
            emoji_name: extras.emoji_name,
            entities_json: extras.entities_json,
        }
    }
}

// ---- The two tables --------------------------------------------------------

/// The key of a message in `messages`.
pub(super) fn key(room: &str, message_id: &str) -> Vec<u8> {
    let (room_length, id_length) = ((room.len() as u64).to_le_bytes(), (message_id.len() as u64).to_le_bytes());
    [&room_length, room.as_bytes(), &id_length, message_id.as_bytes()].concat()
}

/// Its key in `message_versions`. The rows of a room are in the order of their
/// times, and those of one moment in the order of their changes.
fn version_key(room: &str, created: i64, seq: u64, message_id: &str) -> Vec<u8> {
    let (room_length, id_length) = ((room.len() as u64).to_le_bytes(), (message_id.len() as u64).to_le_bytes());
    [&room_length, room.as_bytes(), &created.to_be_bytes(), &seq.to_be_bytes(), &id_length, message_id.as_bytes()].concat()
}

/// The time and the number of the change in such a key.
fn place_in(version_key: &[u8], room: &str) -> Option<(i64, u64)> {
    let (_, place) = version_key.split_at_checked(8 + room.len())?;
    let (created, rest) = place.split_first_chunk()?;
    Some((i64::from_be_bytes(*created), u64::from_be_bytes(*rest.first_chunk()?)))
}

/// A record that nobody can read, as the `rest` of a row of today. It keeps no server
/// from its update. The message stays what it was: it has its place, its author and its
/// time, it goes when that is over, and no list shows it, because
/// `projections::messages::Rest` does not know this field. Its bytes are there for
/// whoever goes back, or finds a way to read them, each as the character with its number:
/// so the name of a file is still found in them.
#[derive(Serialize, Deserialize)]
struct Unreadable {
    unreadable: String,
}

impl Unreadable {
    fn rest(record: &[u8]) -> String {
        let unreadable = record.iter().map(|byte| char::from(*byte)).collect();
        serde_json::to_string(&Self { unreadable }).expect("a text")
    }

    /// The record for a message of today that cannot be read: the one that it was made
    /// from, or else everything that is there, which is no record.
    fn record(message: &rows::Stored) -> Vec<u8> {
        let rest = message.rest.as_deref().unwrap_or_default();
        let record: Option<Vec<u8>> = serde_json::from_str::<Self>(rest)
            .ok()
            .and_then(|kept| kept.unreadable.chars().map(|byte| u8::try_from(byte).ok()).collect());
        record.unwrap_or_else(|| [message.body.as_bytes(), rest.as_bytes()].concat())
    }
}

/// Store a message in the tables of today, in place of what there is for it.
fn store(sql: &Connection, message: OldMessage, seq: u64) -> Result<()> {
    let message = MessageRecord::from(message);
    let room = message.channel_id.clone();
    let found = if message.is_deleted {
        Found::Deleted(rows::Deleted {
            n: 0,
            id: message.message_id,
            author: message.author_user_id,
            created: message.created_at_micros,
            at: message.edited_at_micros.unwrap_or(message.created_at_micros),
            seq,
            reason: DeletedBy::Unknown as i64,
        })
    } else {
        Found::There(message.to_store(None))
    };
    rows::put(sql, &room, found)
}

/// Every record of a table with the old form: its room, its id and its bytes.
fn each(sql: &Connection, table: &str, mut each: impl FnMut(&str, &str, &[u8]) -> Result<bool>) -> Result<()> {
    let mut statement =
        sql.prepare(&format!("SELECT channel_id, message_id, record FROM {table}")).map_err(sql_error)?;
    let mut found = statement.query([]).map_err(sql_error)?;
    while let Some(row) = found.next().map_err(sql_error)? {
        let (room, id): (String, String) = (row.get(0).map_err(sql_error)?, row.get(1).map_err(sql_error)?);
        let record: Vec<u8> = row.get(2).map_err(sql_error)?;
        if !each(&room, &id, &record)? {
            break;
        }
    }
    Ok(())
}

/// What the two tables have of a message: its record, and the message in it when it can be
/// read. Both have the same one. In a file that was copied while it changed they can contradict
/// each other. Then `latest`, the one from `messages`, counts if it is of this message, and
/// otherwise the last one that has a place in the room.
fn record_of(
    sql: &Connection,
    old: &str,
    (room, id): (&str, &str),
    latest: Option<Vec<u8>>,
) -> Result<(Vec<u8>, Option<OldMessage>)> {
    let read = |record: &Vec<u8>| decode(record).ok().filter(|it| it.channel_id == room && it.message_id == id);
    if let Some(message) = latest.as_ref().and_then(read) {
        return Ok((latest.unwrap_or_default(), Some(message)));
    }
    let find = format!(
        "SELECT record FROM {old}message_versions WHERE channel_id = ?1 AND message_id = ?2 ORDER BY key DESC LIMIT 1"
    );
    let placed: Option<Vec<u8>> = sql
        .prepare_cached(&find)
        .and_then(|mut statement| statement.query_row([room, id], |row| row.get(0)).optional())
        .map_err(sql_error)?;
    let message = placed.as_ref().and_then(read);
    let record = if message.is_some() { placed } else { latest.or(placed) };
    Ok((record.unwrap_or_default(), message))
}

/// The message with this id in the tables of today.
fn find(sql: &Connection, (room, id): (&str, &str)) -> Result<Option<Found>> {
    match rows::room(sql, room)? {
        Some(room) => rows::find_in(sql, room, id),
        None => Ok(None),
    }
}

/// How many messages there are today, also deleted ones.
fn count(sql: &Connection) -> Result<i64> {
    let both = "SELECT (SELECT count(*) FROM main.messages) + (SELECT count(*) FROM main.deleted_messages)";
    sql.query_row(both, [], |row| row.get(0)).map_err(sql_error)
}

/// Take the messages from two tables of the old form, in the order in which the
/// pages of a room had them. `old` is how the names of the tables begin.
pub(super) fn bring_over(sql: &Connection, old: &str) -> Result<()> {
    let take = |room: &str, id: &str, latest: Option<(i64, Vec<u8>)>, (created, seq): (i64, u64)| -> Result<()> {
        let (author, latest) = latest.unzip();
        let (record, message) = record_of(sql, old, (room, id), latest)?;
        if let Some(message) = message {
            return store(sql, message, seq);
        }
        tracing::warn!("message {id} of room {room} cannot be read, and could not before; it stays as it is");
        let (rest, flags) = (Some(Unreadable::rest(&record)), rows::flag::MAY_NAME_FILES);
        let (id, author) = (id.to_owned(), author.unwrap_or(0) as u64);
        rows::put(sql, room, Found::There(rows::Stored { id, author, created, flags, rest, ..rows::Stored::default() }))
    };
    let mut statement = sql
        .prepare(&format!(
            "SELECT version.key, version.channel_id, version.message_id, latest.author_user_id, latest.record \
             FROM {old}message_versions AS version LEFT JOIN {old}messages AS latest \
             ON latest.message_id = version.message_id AND latest.channel_id = version.channel_id ORDER BY version.key"
        ))
        .map_err(sql_error)?;
    let read = |row: &rusqlite::Row<'_>| -> rusqlite::Result<(Vec<u8>, String, String, Option<(i64, Vec<u8>)>)> {
        let latest = match (row.get(3)?, row.get(4)?) {
            (Some(author), Some(record)) => Some((author, record)),
            _ => None,
        };
        Ok((row.get(0)?, row.get(1)?, row.get(2)?, latest))
    };
    let (mut found, mut only_placed) = (statement.query([]).map_err(sql_error)?, 0);
    while let Some(row) = found.next().map_err(sql_error)? {
        let (key, room, id, latest) = read(row).map_err(sql_error)?;
        if latest.is_none() && find(sql, (&room, &id))?.is_none() {
            only_placed += 1;
        }
        take(&room, &id, latest, place_in(&key, &room).unwrap_or_default())?;
    }
    let there: i64 =
        sql.query_row(&format!("SELECT count(*) FROM {old}messages"), [], |row| row.get(0)).map_err(sql_error)?;
    if count(sql)? - only_placed == there {
        return Ok(());
    }
    // No page showed the others. They go to the end of their rooms.
    let mut statement = sql
        .prepare(&format!(
            "SELECT channel_id, message_id, author_user_id, record FROM {old}messages AS latest WHERE NOT EXISTS \
             (SELECT 1 FROM {old}message_versions AS version \
              WHERE version.channel_id = latest.channel_id AND version.message_id = latest.message_id) ORDER BY key"
        ))
        .map_err(sql_error)?;
    let mut found = statement.query([]).map_err(sql_error)?;
    while let Some(row) = found.next().map_err(sql_error)? {
        let read = || -> rusqlite::Result<(String, String, (i64, Vec<u8>))> {
            Ok((row.get(0)?, row.get(1)?, (row.get(2)?, row.get(3)?)))
        };
        let (room, id, latest) = read().map_err(sql_error)?;
        take(&room, &id, Some(latest), (0, 0))?;
    }
    Ok(())
}

/// How the messages differ from the ones in two tables of the old form. `None`:
/// each of them is there with everything that is kept of it, and there is no other.
pub(super) fn difference(sql: &Connection, old: &str) -> Result<Option<String>> {
    let compare = |table: &str, is_latest: bool| -> Result<(i64, Option<String>)> {
        let (mut messages, mut other) = (0, None);
        each(sql, table, |room, id, record| {
            let (record, message) = record_of(sql, old, (room, id), is_latest.then(|| record.to_vec()))?;
            let is_same = match (message, find(sql, (room, id))?) {
                (Some(wanted), Some(found)) => MessageRecord::of(room.to_owned(), found)? == MessageRecord::from(wanted),
                (None, Some(Found::There(found))) => Unreadable::record(&found) == record,
                _ => false,
            };
            messages += 1;
            if !is_same {
                other = Some(format!("message {id} is not the same"));
            }
            Ok(is_same)
        })?;
        Ok((messages, other))
    };
    let (mut before, mut other) = compare(&format!("{old}messages"), true)?;
    let now = count(sql)?;
    if other.is_none() && now != before {
        let only_placed = format!(
            "{old}message_versions AS version WHERE NOT EXISTS (SELECT 1 FROM {old}messages AS latest \
             WHERE latest.channel_id = version.channel_id AND latest.message_id = version.message_id) \
             GROUP BY channel_id, message_id"
        );
        let (more, another) = compare(&only_placed, false)?;
        (before, other) = (before + more, another);
    }
    if other.is_some() {
        return Ok(other);
    }
    Ok((now != before).then(|| format!("there were {before} messages, and now there are {now}")))
}

/// The number of the last change that a message has in a file of the old form, and its
/// record. `None` when it is not there, or when its two rows do not say the same: that is
/// what a file looks like that was copied while it changed.
fn latest(old: &Connection, room: &str, id: &str) -> Result<Option<(u64, Vec<u8>)>> {
    let mut found = None::<(u64, Vec<u8>)>;
    (|| -> rusqlite::Result<()> {
        let mut statement = old.prepare_cached(
            "SELECT version.key, latest.record FROM messages AS latest JOIN message_versions AS version \
             ON version.record = latest.record \
             WHERE latest.key = ?1 AND version.channel_id = ?2 AND version.message_id = ?3",
        )?;
        let mut rows = statement.query(params![key(room, id), room, id])?;
        while let Some(row) = rows.next()? {
            let (key, record): (Vec<u8>, Vec<u8>) = (row.get(0)?, row.get(1)?);
            let seq = place_in(&key, room).map(|(_, seq)| seq);
            if let Some(seq) = seq.filter(|seq| found.as_ref().is_none_or(|(last, _)| last < seq)) {
                found = Some((seq, record));
            }
        }
        Ok(())
    })()
    .map_err(sql_error)?;
    Ok(found)
}

pub(super) fn last_change(old: &Connection, room: &str, id: &str) -> Result<Option<u64>> {
    Ok(latest(old, room, id)?.map(|(seq, _)| seq))
}

/// The first of the changes that deleted everything in a room which left a message there: one
/// that is older, and not deleted. `changes` are in order.
pub(super) fn not_cleared(old: &Connection, room: &str, changes: &[u64]) -> Result<Option<u64>> {
    let ids: Vec<String> = old
        .prepare_cached("SELECT DISTINCT message_id FROM message_versions WHERE channel_id = ?1")
        .and_then(|mut statement| statement.query_map([room], |row| row.get(0))?.collect())
        .map_err(sql_error)?;
    let mut found = None::<u64>;
    for id in ids {
        let Some((last, record)) = latest(old, room, &id)? else { continue };
        let next = changes.get(changes.partition_point(|change| *change <= last)).copied();
        let is_first = next.is_some_and(|next| found.is_none_or(|found| next < found));
        // One that cannot be read is no doubt.
        if is_first && decode(&record).is_ok_and(|message| !message.is_deleted) {
            found = next;
        }
    }
    Ok(found)
}

/// Write the messages of the database `here` into two tables of the old form.
pub(super) fn write(here: &Connection, old: &Connection) -> Result<()> {
    let mut messages = old
        .prepare("INSERT INTO messages (key, channel_id, message_id, author_user_id, record) VALUES (?1, ?2, ?3, ?4, ?5)")
        .map_err(sql_error)?;
    let mut versions = old
        .prepare("INSERT INTO message_versions (key, channel_id, message_id, record) VALUES (?1, ?2, ?3, ?4)")
        .map_err(sql_error)?;
    rows::each(here, |room, found| {
        // That version puts messages of one moment into this order.
        let place = rows::place(found.n()) as u64;
        let (id, author, created) = match &found {
            Found::There(message) => (message.id.clone(), message.author, message.created),
            Found::Deleted(line) => (line.id.clone(), line.author, line.created),
        };
        let record = match found {
            // That version cannot read it either.
            Found::There(message) if !MessageRecord::can_be_read(&message) => Unreadable::record(&message),
            found => encode(&MessageRecord::of(room.clone(), found)?.into()),
        };
        let version = version_key(&room, created, place, &id);
        messages
            .execute(params![key(&room, &id), room, id, author as i64, record])
            .and_then(|_| versions.execute(params![version, room, id, record]))
            .map(drop)
            .map_err(sql_error)
    })
}

// ---- Layout 1 of the database ----------------------------------------------

/// Bring a database of layout 1 up to layout 2: the two tables of the old form
/// become the ones of today. All of it, or nothing.
pub(crate) fn upgrade(opened: &Opened) -> Result<()> {
    if opened.layout != 1 {
        return Ok(());
    }
    let began = std::time::Instant::now();
    tracing::warn!("the messages get a new form in the database now, once. Do not stop the server");
    let done = opened.change(opened.readers.applied_commit_seq(), |state| {
        state.write(|sql| {
            let run = |text: &str| sql.execute_batch(text).map_err(sql_error);
            run("ALTER TABLE messages RENAME TO old_messages; ALTER TABLE message_versions RENAME TO old_message_versions")?;
            run(rows::TABLES)?;
            bring_over(sql, "old_")?;
            super::check(difference(sql, "old_")?)?;
            run("DROP TABLE old_messages; DROP TABLE old_message_versions; PRAGMA user_version = 2")
        })
    });
    match done {
        Ok(()) => {
            tracing::warn!("the messages have their new form, after {:.1} s", began.elapsed().as_secs_f64());
            Ok(())
        }
        Err(error @ WabiError::Database { .. }) if !super::is_full(&error) => Err(error),
        Err(error) => {
            let why = if super::is_full(&error) {
                "there is not enough room on the disk; make room and start again".to_owned()
            } else {
                format!("{error}. The version that ran before starts as it did")
            };
            Err(cannot(format!("the messages could not get the form of this version: {why}"), "Nothing was changed"))
        }
    }
}

/// Look at every message of a database of layout 1, and hand on the ids of those
/// that cannot be read.
pub(crate) fn unreadable(sql: &Connection, mut cannot_be_read: impl FnMut(String, WabiError)) -> Result<()> {
    each(sql, "messages", |_, id, record| {
        if let Err(error) = decode(record) {
            cannot_be_read(id.to_owned(), error);
        }
        Ok(true)
    })
}

// ---- The changes in a log --------------------------------------------------

/// What the changes of messages in a log do. Each brings the whole message as it
/// was after the change.
pub(super) struct FromTheLog;

/// The message that a `message_created` change brings.
pub(super) fn created(event: &DurableEvent) -> Result<OldMessage> {
    let mut message = decode(&event.payload)?;
    // The first versions left it to the number of the change.
    if message.message_id.trim().is_empty() {
        message.message_id = format!("msg_{:x}", event.commit_seq);
    }
    Ok(message)
}

impl Projection for FromTheLog {
    fn event_type(&self) -> &str {
        CREATED
    }

    fn event_types(&self) -> Vec<&str> {
        vec![CREATED, EDITED, DELETED, CLEARED]
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        if event.event_type == CLEARED {
            return clear(event, state);
        }
        let mut message = if event.event_type == CREATED { created(event)? } else { decode(&event.payload)? };
        message.is_deleted |= event.event_type == DELETED;
        state.write(|sql| store(sql, message, event.commit_seq))
    }
}

/// `channel_messages_cleared`: every message of a room was deleted.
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
    state.write(|sql| match rows::room(sql, &clear.channel_id)? {
        Some(room) => {
            let reason = DeletedBy::Unknown as i64;
            rows::delete(sql, room, clear.cleared_at_micros, event.commit_seq, reason).map(drop)
        }
        None => Ok(()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::back;
    use std::path::Path;

    fn message(room: &str, id: &str, created_at_micros: i64) -> OldMessage {
        MessageRecord {
            message_id: id.into(),
            channel_id: room.into(),
            author_user_id: 7,
            created_at_micros,
            encrypted_body_ref: format!("words of {id}"),
            ..Default::default()
        }
        .into()
    }

    /// A deleted one, as older versions kept it: with its text.
    fn deleted(room: &str, id: &str, created_at_micros: i64, at: i64) -> OldMessage {
        OldMessage { is_deleted: true, edited_at_micros: Some(at), ..message(room, id, created_at_micros) }
    }

    /// A file with the two tables. Each message has the number of its last change.
    fn old_file(path: &Path, messages: &[(u64, OldMessage)]) {
        let sql = Connection::open(path).unwrap();
        sql.execute_batch(back::TABLES).unwrap();
        for (seq, message) in messages {
            let (room, id, record) = (&message.channel_id, &message.message_id, encode(message));
            sql.execute(
                "INSERT OR REPLACE INTO messages (key, channel_id, message_id, author_user_id, record) VALUES (?1, ?2, ?3, 7, ?4)",
                params![key(room, id), room, id, record],
            )
            .unwrap();
            sql.execute(
                "INSERT INTO message_versions (key, channel_id, message_id, record) VALUES (?1, ?2, ?3, ?4)",
                params![version_key(room, message.created_at_micros, *seq, id), room, id, record],
            )
            .unwrap();
        }
    }

    /// The tables of today with what is in such a file.
    fn brought_over(path: &Path) -> Connection {
        let sql = Connection::open_in_memory().unwrap();
        sql.execute_batch(rows::TABLES).unwrap();
        sql.execute("ATTACH DATABASE ?1 AS old", [path.to_str().unwrap()]).unwrap();
        bring_over(&sql, "old.").unwrap();
        assert_eq!(difference(&sql, "old.").unwrap(), None);
        sql
    }

    /// The messages of a room as its pages show them, and the places of the deleted ones.
    fn room(sql: &Connection, room: &str) -> Vec<String> {
        let mut found = Vec::new();
        rows::each(sql, |of, message| {
            if of == room {
                let mark = if matches!(message, Found::Deleted(_)) { "-" } else { "" };
                found.push((message.n(), format!("{mark}{}", message.id())));
            }
            Ok(())
        })
        .unwrap();
        found.sort();
        found.into_iter().map(|(_, id)| id).collect()
    }

    #[test]
    fn the_pages_of_a_room_stay_in_their_order_there_and_back() {
        let dir = tempfile::tempdir().unwrap();
        let (first, second) = (dir.path().join("first"), dir.path().join("second"));
        old_file(
            &first,
            &[
                (5, message("room", "c", 10)),
                (3, message("room", "a", 20)),
                (2, message("room", "b", 20)),
                (4, message("other", "x", 1)),
                // Its number is the one of a later edit.
                (9, message("room", "d", 5)),
                (8, deleted("room", "e", 15, 30)),
            ],
        );
        let here = brought_over(&first);
        assert_eq!(room(&here, "room"), ["d", "c", "-e", "b", "a"]);
        assert_eq!(room(&here, "other"), ["x"]);
        let id = Some(Found::Deleted(rows::Deleted {
            n: rows::find(&here, "e").unwrap()[0].1.n(),
            id: "e".into(),
            author: 7,
            created: 15,
            at: 30,
            seq: 8,
            reason: DeletedBy::Unknown as i64,
        }));
        assert_eq!(rows::find(&here, "e").unwrap().pop().map(|(_, found)| found), id);

        let old = Connection::open(&second).unwrap();
        old.execute_batch(back::TABLES).unwrap();
        write(&here, &old).unwrap();
        drop(old);
        let again = brought_over(&second);
        assert_eq!(room(&again, "room"), room(&here, "room"));
        assert_eq!(room(&again, "other"), ["x"]);
    }

    #[test]
    fn a_message_with_two_places_in_its_room_comes_over_once() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("old");
        let latest = OldMessage { body: "the latest words".into(), ..message("room", "a", 10) };
        old_file(&file, &[(1, message("room", "a", 10)), (2, message("room", "b", 10)), (3, latest)]);
        let here = brought_over(&file);
        assert_eq!(room(&here, "room"), ["a", "b"]);
        let Found::There(found) = rows::find(&here, "a").unwrap().remove(0).1 else { panic!() };
        assert_eq!(found.body, "the latest words");
    }

    /// The comparison is what says that nothing was lost.
    #[test]
    fn the_comparison_notices_every_difference() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("old");
        let whole = OldMessage {
            author_device_id: "phone".into(),
            edited_at_micros: Some(12),
            is_spoiler: true,
            files: vec![("/uploads/a.png".into(), "a.png".into(), 5)],
            reply_to: Some("b".into()),
            ..message("room", "a", 10)
        };
        old_file(&file, &[(1, whole), (2, message("room", "b", 20)), (3, deleted("room", "c", 30, 40))]);
        let here = brought_over(&file);
        for change in [
            "UPDATE messages SET body = body || '!' WHERE id = 'a'",
            "UPDATE messages SET author = 8 WHERE id = 'a'",
            "UPDATE messages SET created = 11 WHERE id = 'a'",
            "UPDATE messages SET edited = NULL WHERE id = 'a'",
            "UPDATE messages SET flags = 0 WHERE id = 'a'",
            "UPDATE messages SET rest = NULL WHERE id = 'a'",
            "UPDATE messages SET rest = replace(rest, '5', '6') WHERE id = 'a'",
            "UPDATE messages SET id = 'z' WHERE id = 'a'",
            "UPDATE message_rooms SET id = 'other'",
            "DELETE FROM messages WHERE id = 'b'",
            "INSERT INTO messages (n, id, author, created, flags, body) VALUES (1, 'z', 7, 1, 0, '')",
            "INSERT INTO messages (n, id, author, created, flags, body) SELECT n, id, author, created, 0, '' FROM deleted_messages",
            "UPDATE deleted_messages SET at = 41",
            "UPDATE deleted_messages SET author = 8",
            "UPDATE deleted_messages SET created = 31",
            "DELETE FROM deleted_messages",
        ] {
            here.execute_batch("SAVEPOINT one").unwrap();
            assert_eq!(here.execute(change, []).unwrap(), 1, "{change}");
            assert!(difference(&here, "old.").unwrap().is_some(), "{change}");
            here.execute_batch("ROLLBACK TO one; RELEASE one").unwrap();
        }
        assert_eq!(difference(&here, "old.").unwrap(), None);
    }

    /// It is no reason not to start, and it is not lost: here nobody can read it, and there
    /// nobody could.
    #[test]
    fn a_message_that_nobody_can_read_comes_over_as_it_is_and_goes_back() {
        let dir = tempfile::tempdir().unwrap();
        let (first, second) = (dir.path().join("first"), dir.path().join("second"));
        let there = [(1, message("room", "a", 10)), (2, message("room", "b", 20)), (3, message("room", "c", 30))];
        old_file(&first, &there);
        let old = Connection::open(&first).unwrap();
        let damaged = b"MESG\0\xff\x01\"\\ no /uploads/a.png".to_vec();
        for table in ["messages", "message_versions"] {
            old.execute(&format!("UPDATE {table} SET record = ?1 WHERE message_id = 'b'"), [&damaged]).unwrap();
        }
        drop(old);
        let here = brought_over(&first);
        assert_eq!(room(&here, "room"), ["a", "b", "c"]);
        let found = || rows::find(&here, "b").unwrap().remove(0).1;
        let Found::There(row) = found() else { panic!() };
        assert_eq!((row.author, row.created, row.body.as_str()), (7, 20, ""));
        let told = MessageRecord::of("room".into(), found()).unwrap_err().to_string();
        assert!(told.contains("message b"), "{told}");
        for (from, to, difference_named) in [("no", "on", Some("message b")), ("on", "no", None)] {
            here.execute("UPDATE messages SET rest = replace(rest, ?1, ?2) WHERE id = 'b'", [from, to]).unwrap();
            let told = difference(&here, "old.").unwrap();
            assert_eq!(told.map(|told| told.contains("message b")), difference_named.map(|_| true));
        }
        // This one got damaged here.
        here.execute("UPDATE messages SET rest = '{' WHERE id = 'c'", []).unwrap();

        let old = Connection::open(&second).unwrap();
        old.execute_batch(back::TABLES).unwrap();
        write(&here, &old).unwrap();
        let record = |id: &str| -> Vec<u8> {
            old.query_row("SELECT record FROM messages WHERE message_id = ?1", [id], |row| row.get(0)).unwrap()
        };
        assert_eq!((record("a"), record("b")), (encode(&there[0].1), damaged));
        assert!(decode(&record("c")).is_err());
        here.execute("ATTACH DATABASE ?1 AS back", [second.to_str().unwrap()]).unwrap();
        assert_eq!(difference(&here, "back.").unwrap(), None);
    }

    /// Such a file was copied while it changed. Where the log has the messages they come from
    /// there, and where it does not, this is what is left of them.
    #[test]
    fn two_tables_that_contradict_each_other_give_all_that_they_have() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("old");
        let there = [("room", "a"), ("room", "b"), ("room", "c"), ("other", "d"), ("room", "e")];
        let there = there.into_iter().zip(1..).map(|((room, id), seq)| (seq, message(room, id, seq as i64 * 10)));
        old_file(&file, &there.collect::<Vec<_>>());
        let old = Connection::open(&file).unwrap();
        old.execute_batch(
            "DELETE FROM messages WHERE message_id = 'a';
             DELETE FROM message_versions WHERE message_id IN ('b', 'd');
             UPDATE messages SET record = (SELECT record FROM messages WHERE message_id = 'e') WHERE message_id = 'c'",
        )
        .unwrap();
        drop(old);
        let here = brought_over(&file);
        // Nothing says where `b` stood.
        assert_eq!((room(&here, "room"), room(&here, "other")), (["a", "c", "e", "b"].map(String::from).to_vec(), vec!["d".into()]));
        for id in ["a", "b", "c", "d", "e"] {
            let Found::There(found) = rows::find(&here, id).unwrap().remove(0).1 else { panic!("{id}") };
            assert_eq!(found.body, format!("words of {id}"));
            here.execute_batch("SAVEPOINT one").unwrap();
            assert_eq!(here.execute("DELETE FROM messages WHERE id = ?1", [id]).unwrap(), 1);
            assert!(difference(&here, "old.").unwrap().is_some(), "{id}");
            here.execute_batch("ROLLBACK TO one; RELEASE one").unwrap();
        }
    }

    #[test]
    fn a_record_with_more_or_fewer_fields_than_its_version_is_refused() {
        let plain = message("room", "a", 10);
        let pinned = OldMessage { is_pinned: true, reply_to: Some("b".into()), ..plain.clone() };
        let version = |bytes: &[u8]| bytes[versioned::HEADER_LEN - 1];
        for (message, of_version) in [(plain, 1), (pinned, 2)] {
            let bytes = encode(&message);
            assert_eq!(version(&bytes), of_version);
            assert_eq!(decode(&bytes).unwrap(), message);
            let mut other = bytes.clone();
            other[versioned::HEADER_LEN - 1] = 3 - of_version;
            let (shorter, longer) = (&bytes[..bytes.len() - 1], [&bytes[..], &[0]].concat());
            for wrong in [&other[..], shorter, &longer] {
                assert!(decode(wrong).is_err(), "version {of_version}: {wrong:?}");
            }
        }
    }
}
