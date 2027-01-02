//! Messages: what a change does to them, and how they are read. The rows are in
//! `store::messages`.
//!
//! Only the event that makes a message carries it. The others say what changes:
//! so two changes of the same message cannot undo each other, and a delete does
//! not write the text once more.

use crate::command::EventToWrite;
use crate::error::{Result, WabiError};
use crate::projections::codec::readable;
use crate::projections::handler::{DurableEvent, Projection};
use crate::projections::{deleted_rooms, keep_times, reactions};
use crate::projections::upload_uses::{address_ends_in, Names};
use crate::store::messages::{self as rows, flag, Found, Most, Span, Stored, Until};
use crate::store::ProjectionState;
use rusqlite::Connection;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::time::Instant;

pub use crate::domain::MessageExtras;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FileAttachmentRecord {
    pub file_url: String,
    pub file_name: String,
    pub file_size: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MessageRecord {
    pub message_id: String,
    pub channel_id: String,
    pub author_user_id: u64,
    pub author_device_id: String,
    pub created_at_micros: i64,
    /// The text, or the envelope of an encrypted room.
    pub encrypted_body_ref: String,
    /// Of a deleted one: when it was deleted.
    pub edited_at_micros: Option<i64>,
    /// It has nothing any more that anybody wrote.
    pub is_deleted: bool,
    /// Hidden behind a veil until somebody opens it.
    pub is_spoiler: bool,
    pub files: Vec<FileAttachmentRecord>,
    /// Pin, reply, GIF, emoji and marked references.
    pub extras: MessageExtras,
}

/// What only some messages have, as JSON in the row of the message. Empty fields
/// are left out. Read the note at `store::messages::TABLES` before adding one.
#[derive(Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Rest {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    files: Vec<FileAttachmentRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reply_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gif: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    emoji: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    emoji_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    entities: Option<String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    device: String,
}

impl Rest {
    fn of(message: &Stored) -> Result<Self> {
        let Some(rest) = &message.rest else { return Ok(Self::default()) };
        serde_json::from_str(rest).map_err(|error| WabiError::Corrupt {
            location: format!("message {}", message.id),
            detail: error.to_string(),
        })
    }
}

impl MessageRecord {
    /// A message as it is stored. A deleted one comes back without anything that
    /// was written.
    pub(crate) fn of(room: String, found: Found) -> Result<Self> {
        let message = match found {
            Found::There(message) => message,
            Found::Deleted(line) => {
                return Ok(Self {
                    message_id: line.id,
                    channel_id: room,
                    author_user_id: line.author,
                    created_at_micros: line.created,
                    edited_at_micros: Some(line.at),
                    is_deleted: true,
                    ..Self::default()
                })
            }
        };
        let rest = Rest::of(&message)?;
        Ok(Self::with(room, message, rest))
    }

    pub(crate) fn can_be_read(message: &Stored) -> bool {
        Rest::of(message).is_ok()
    }

    fn with(room: String, message: Stored, rest: Rest) -> Self {
        Self {
            message_id: message.id,
            channel_id: room,
            author_user_id: message.author,
            author_device_id: rest.device,
            created_at_micros: message.created,
            encrypted_body_ref: message.body,
            edited_at_micros: message.edited,
            is_deleted: false,
            is_spoiler: message.flags & flag::SPOILER != 0,
            files: rest.files,
            extras: MessageExtras {
                is_pinned: message.flags & flag::PINNED != 0,
                reply_to: rest.reply_to,
                gif_url: rest.gif,
                emoji_url: rest.emoji,
                emoji_name: rest.emoji_name,
                entities_json: rest.entities,
            },
        }
    }

    /// As it is stored, but without its number.
    pub(crate) fn to_store(self, expires: Option<i64>) -> Stored {
        let mut flags = 0;
        if self.is_spoiler {
            flags |= flag::SPOILER;
        }
        if self.extras.is_pinned {
            flags |= flag::PINNED;
        }
        if !self.files.is_empty() || self.texts().any(|text| text.contains("uploads")) {
            flags |= flag::MAY_NAME_FILES;
        }
        let rest = Rest {
            files: self.files,
            reply_to: self.extras.reply_to,
            gif: self.extras.gif_url,
            emoji: self.extras.emoji_url,
            emoji_name: self.extras.emoji_name,
            entities: self.extras.entities_json,
            device: self.author_device_id,
        };
        let rest = serde_json::to_string(&rest).expect("texts and numbers");
        Stored {
            n: 0,
            id: self.message_id,
            author: self.author_user_id,
            created: self.created_at_micros,
            edited: self.edited_at_micros,
            flags,
            body: self.encrypted_body_ref,
            expires,
            rest: (rest != "{}").then_some(rest),
        }
    }

    /// How many bytes it takes in the database, but for its ids and times.
    pub fn stored_bytes(self) -> usize {
        let stored = self.to_store(None);
        stored.body.len() + stored.rest.map_or(0, |rest| rest.len())
    }

    /// Everything in which the address of a file can stand, but the list of files.
    fn texts(&self) -> impl Iterator<Item = &String> {
        std::iter::once(&self.encrypted_body_ref)
            .chain(&self.extras.gif_url)
            .chain(&self.extras.emoji_url)
            .chain(&self.extras.entities_json)
    }
}

impl From<MessageRecord> for crate::domain::Message {
    fn from(r: MessageRecord) -> Self {
        Self {
            message_id: r.message_id,
            channel_id: r.channel_id,
            author_user_id: r.author_user_id,
            author_username: None,
            author_display_name: None,
            author_device_id: r.author_device_id,
            content: r.encrypted_body_ref,
            message_type: r.extras.message_type(!r.files.is_empty()).to_string(),
            created_at_micros: r.created_at_micros,
            edited_at_micros: r.edited_at_micros,
            commit_seq: 0,
            is_deleted: r.is_deleted,
            is_spoiler: r.is_spoiler,
            files: r
                .files
                .into_iter()
                .map(|f| crate::domain::FileAttachmentRecord {
                    file_url: f.file_url,
                    file_name: f.file_name,
                    file_size: f.file_size,
                })
                .collect(),
            extras: r.extras,
        }
    }
}

impl From<crate::domain::Message> for MessageRecord {
    fn from(message: crate::domain::Message) -> Self {
        let file = |file: crate::domain::FileAttachmentRecord| FileAttachmentRecord {
            file_url: file.file_url,
            file_name: file.file_name,
            file_size: file.file_size,
        };
        Self {
            message_id: message.message_id,
            channel_id: message.channel_id,
            author_user_id: message.author_user_id,
            author_device_id: message.author_device_id,
            created_at_micros: message.created_at_micros,
            encrypted_body_ref: message.content,
            edited_at_micros: message.edited_at_micros,
            is_deleted: message.is_deleted,
            is_spoiler: message.is_spoiler,
            files: message.files.into_iter().map(file).collect(),
            extras: message.extras,
        }
    }
}

/// Why a message is not there any more, as a number in the line that stays.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i64)]
pub enum DeletedBy {
    /// Nobody wrote it down: before layout 2 of the database.
    Unknown = 0,
    Author = 1,
    /// Somebody else who may do that.
    Staff = 2,
    /// Its time was over. These lines go too, 30 days later.
    Timer = 3,
    /// All messages of the room were deleted.
    RoomCleared = 4,
}

// ---- The changes -----------------------------------------------------------

pub const CREATED: &str = "message_created";
pub const EDITED: &str = "message_edited";
pub const PINNED: &str = "message_pinned";
pub const DELETED: &str = "message_deleted";
pub const CLEARED: &str = "channel_messages_cleared";

/// Every change of messages. The room is the stream of the event.
pub(crate) const EVENTS: [&str; 5] = [CREATED, EDITED, PINNED, DELETED, CLEARED];

/// Messages that one change of a room deletes at most (`cleared`). The writer has
/// others waiting.
pub const MOST_AT_ONCE: usize = 2_000;

/// How long the lines stay of messages that a timer deleted, in microseconds: 30
/// days. An app that was away for longer loads its rooms anew. A server with short
/// times would collect them without end.
const TIMER_LINES_STAY: i64 = 30 * 86_400 * 1_000_000;

#[derive(Serialize, Deserialize)]
struct Edited {
    message_id: String,
    body: String,
    at_micros: i64,
}

#[derive(Serialize, Deserialize)]
struct Pinned {
    message_id: String,
    pinned: bool,
}

#[derive(Serialize, Deserialize)]
struct Deleted {
    message_ids: Vec<String>,
    at_micros: i64,
    by_user: u64,
}

#[derive(Serialize, Deserialize)]
struct Cleared {
    at_micros: i64,
}

fn event(kind: &str, room: &str, what: &impl Serialize) -> EventToWrite {
    EventToWrite {
        stream_id: room.to_owned(),
        event_type: kind.to_owned(),
        payload: postcard::to_allocvec(what).expect("texts and numbers"),
    }
}

fn read<T: DeserializeOwned>(event: &DurableEvent) -> Result<T> {
    postcard::from_bytes(&event.payload).map_err(|error| WabiError::Corrupt {
        location: format!("{} event", event.event_type),
        detail: error.to_string(),
    })
}

/// Store a new message. Its id must be a new one.
pub fn created(message: &MessageRecord) -> EventToWrite {
    event(CREATED, &message.channel_id, message)
}

/// Give a message another text. What was marked in the old text (`entities_json`)
/// goes with it.
pub fn edited(room: &str, message_id: &str, body: &str, at_micros: i64) -> EventToWrite {
    event(EDITED, room, &Edited { message_id: message_id.into(), body: body.into(), at_micros })
}

/// Pin a message, or take its pin off. That is not an edit.
pub fn pinned(room: &str, message_id: &str, pinned: bool) -> EventToWrite {
    event(PINNED, room, &Pinned { message_id: message_id.into(), pinned })
}

/// Delete messages of one room, with their reactions. One that is not there (any
/// more) is passed over. `by_user` 0: the server itself, because their time was
/// over.
pub fn deleted(room: &str, message_ids: &[String], at_micros: i64, by_user: u64) -> EventToWrite {
    event(DELETED, room, &Deleted { message_ids: message_ids.to_vec(), at_micros, by_user })
}

/// Delete the oldest [`MOST_AT_ONCE`] messages of a room. For all of them, write
/// this until the room has none.
pub fn cleared(room: &str, at_micros: i64) -> EventToWrite {
    event(CLEARED, room, &Cleared { at_micros })
}

fn refuse(reason: impl Into<String>) -> WabiError {
    WabiError::Validation { command: "message".into(), reason: reason.into() }
}

/// The message that a change is about, in the middle of the change.
fn there(sql: &Connection, room: &str, message_id: &str) -> Result<Stored> {
    let found = match rows::room(sql, room)? {
        Some(room) => rows::find_in(sql, room, message_id)?,
        None => None,
    };
    match found {
        Some(Found::There(message)) => Ok(message),
        _ => Err(WabiError::NotFound { what: format!("message {message_id}") }),
    }
}

pub struct MessagesProjection;

impl Projection for MessagesProjection {
    fn event_type(&self) -> &str {
        CREATED
    }

    fn event_types(&self) -> Vec<&str> {
        EVENTS.to_vec()
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let (room, seq) = (event.stream_id.as_str(), event.commit_seq);
        match event.event_type.as_str() {
            CREATED => create(state, room, read(event)?),
            EDITED => edit(state, room, read(event)?),
            PINNED => pin(state, room, read(event)?),
            DELETED => delete(state, room, seq, read(event)?),
            CLEARED => clear(state, room, seq, read(event)?),
            _ => Ok(()),
        }
    }
}

/// Test support: a message whose id another room has too. Only data from before these tables can
/// have one. It needs the writer's side: `WabiDbEngine::change_tables`.
#[doc(hidden)]
pub fn insert_twin_for_tests(state: &ProjectionState, twin: MessageRecord) -> Result<()> {
    let room = twin.channel_id.clone();
    state.write(|sql| rows::add(sql, &room, &twin.to_store(None)).map(drop))
}

fn create(state: &ProjectionState, room: &str, message: MessageRecord) -> Result<()> {
    if message.channel_id != room {
        return Err(refuse("a message does not belong to the room it was sent to"));
    }
    if message.message_id.trim().is_empty() || message.is_deleted {
        return Err(refuse("a new message has an id, and is there"));
    }
    let expires = keep_times::end_of_new(state, room, message.created_at_micros)?;
    state.write(|sql| {
        // Also of another room: a message never moves, and an id says which one is
        // meant without its room.
        if !rows::find(sql, &message.message_id)?.is_empty() {
            return Err(refuse(format!("there is a message {} already, or there was one", message.message_id)));
        }
        rows::add(sql, room, &message.to_store(expires)).map(drop)
    })
}

fn edit(state: &ProjectionState, room: &str, edit: Edited) -> Result<()> {
    state
        .erase(|sql| {
            let stored = there(sql, room, &edit.message_id)?;
            let (n, expires) = (stored.n, stored.expires);
            let mut message = MessageRecord::of(room.to_owned(), Found::There(stored))?;
            message.encrypted_body_ref = edit.body;
            message.extras.entities_json = None;
            message.edited_at_micros = Some(edit.at_micros);
            rows::change(sql, &Stored { n, ..message.to_store(expires) })?;
            Ok(1)
        })
        .map(drop)
}

fn pin(state: &ProjectionState, room: &str, pin: Pinned) -> Result<()> {
    state.write(|sql| {
        let mut message = there(sql, room, &pin.message_id)?;
        let before = message.flags;
        message.flags = if pin.pinned { before | flag::PINNED } else { before & !flag::PINNED };
        if message.flags == before { Ok(()) } else { rows::change(sql, &message) }
    })
}

fn delete(state: &ProjectionState, room: &str, seq: u64, delete: Deleted) -> Result<()> {
    let mut gone = Vec::with_capacity(delete.message_ids.len());
    state.erase(|sql| {
        let Some(room) = rows::room(sql, room)? else { return Ok(0) };
        for id in delete.message_ids {
            if let Some(Found::There(message)) = rows::find_in(sql, room, &id)? {
                let reason = match delete.by_user {
                    0 => DeletedBy::Timer,
                    author if author == message.author => DeletedBy::Author,
                    _ => DeletedBy::Staff,
                };
                rows::delete(sql, Span::of(message.n), delete.at_micros, seq, reason as i64)?;
                gone.push(id);
            }
        }
        if delete.by_user == 0 {
            rows::forget_deleted_by_timer(sql, delete.at_micros.saturating_sub(TIMER_LINES_STAY), MOST_AT_ONCE)?;
        }
        Ok(gone.len())
    })?;
    forget_reactions(state, &gone)
}

fn clear(state: &ProjectionState, room: &str, seq: u64, clear: Cleared) -> Result<()> {
    let mut gone = Vec::new();
    state.erase(|sql| {
        let Some(room) = rows::room(sql, room)? else { return Ok(0) };
        let oldest = rows::oldest(sql, room, MOST_AT_ONCE)?;
        let Some((last, ..)) = oldest.last() else { return Ok(0) };
        rows::delete(sql, room.up_to(*last), clear.at_micros, seq, DeletedBy::RoomCleared as i64)?;
        gone.extend(oldest.into_iter().map(|(_, id, _)| id));
        Ok(gone.len())
    })?;
    forget_reactions(state, &gone)
}

/// The reactions go with their message. Messages of two very old rooms can share an id, and
/// so their reactions: they stay with the one that is left.
fn forget_reactions(state: &ProjectionState, gone: &[String]) -> Result<()> {
    for id in gone {
        if !state.read(|sql| rows::is_there(sql, id))? {
            reactions::remove_all_on(state, id)?;
        }
    }
    Ok(())
}

/// Erase the first [`MOST_AT_ONCE`] messages of a room that is gone, with their
/// reactions. Returns how many there were.
pub(crate) fn erase_first(state: &ProjectionState, room: &str) -> Result<usize> {
    let gone = state.write(|sql| match rows::room(sql, room)? {
        Some(room) => rows::erase_first(sql, room, MOST_AT_ONCE),
        None => Ok(Vec::new()),
    })?;
    forget_reactions(state, &gone)?;
    Ok(gone.len())
}

// ---- Reading ---------------------------------------------------------------

/// How many messages a room has.
pub(crate) fn count_in(state: &ProjectionState, room: &str) -> Result<u64> {
    state.read(|sql| rows::room(sql, room)?.map_or(Ok(0), |room| rows::count(sql, room)))
}

/// Where a page of a room begins: at a message, which is not on the page itself.
/// It may be deleted meanwhile.
pub enum MessagePageCursor<'a> {
    Latest,
    Before(&'a str),
    After(&'a str),
}

pub struct MessagePage {
    pub messages: Vec<MessageRecord>,
    pub has_more: bool,
}

/// A message whose time is over.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Over {
    pub room: String,
    pub message_id: String,
    pub created_at_micros: i64,
}

/// Which part of a room one search looks at.
#[derive(Clone, Copy, Debug)]
pub struct SearchPart {
    /// Where an earlier search of this room stopped ([`Searched::below`]); `None` begins at the
    /// newest message.
    pub below: Option<i64>,
    /// It ends with so many found, or when those take so much of an answer.
    pub messages: usize,
    pub bytes: usize,
    /// It also ends then, wherever it is.
    pub over: Instant,
    /// At a message from before this moment the room ends for the person who asks.
    pub since: Option<i64>,
}

#[derive(Debug)]
pub struct Searched<T> {
    /// The newest first.
    pub found: Vec<T>,
    /// The room goes on below this place, and that part was not looked at.
    pub below: Option<i64>,
}

/// A message for a list that people look at.
fn listed(room: &str, message: Stored) -> Option<MessageRecord> {
    let key = message.n.to_be_bytes();
    readable("messages", &key, MessageRecord::of(room.to_owned(), Found::There(message)))
}

impl MessagesProjection {
    /// A message of a room, also a deleted one.
    pub fn get_message(state: &ProjectionState, room: &str, message_id: &str) -> Result<Option<MessageRecord>> {
        let found = state.read(|sql| match rows::room(sql, room)? {
            Some(room) => rows::find_in(sql, room, message_id),
            None => Ok(None),
        })?;
        found.map(|found| MessageRecord::of(room.to_owned(), found)).transpose()
    }

    /// The newest messages of a room, in the order in which they were sent.
    pub fn list_messages_tail(state: &ProjectionState, room: &str, limit: usize) -> Result<Vec<MessageRecord>> {
        Self::list_messages_page(state, room, MessagePageCursor::Latest, limit).map(|page| page.messages)
    }

    /// A page of a room, in the order in which the messages were sent. `has_more`:
    /// there are others in the direction that was asked for, older ones for
    /// `Latest` and `Before`, newer ones for `After`.
    ///
    /// The message at which the page begins must be one of this room, so nobody
    /// learns from here what is in another one.
    pub fn list_messages_page(
        state: &ProjectionState,
        room: &str,
        from: MessagePageCursor<'_>,
        limit: usize,
    ) -> Result<MessagePage> {
        Self::list_messages_within(state, room, from, limit, usize::MAX)
    }

    /// A page that also ends where an answer with its messages would take more than
    /// `bytes`, but not before the first one: the ones next to where it begins are on it.
    pub fn list_messages_within(
        state: &ProjectionState,
        room: &str,
        from: MessagePageCursor<'_>,
        messages: usize,
        bytes: usize,
    ) -> Result<MessagePage> {
        let (mut messages, has_more) = state.read(|sql| {
            let span = rows::room(sql, room)?;
            let place = |message_id: &str| -> Result<(Span, i64)> {
                let found = match span {
                    Some(span) => rows::find_in(sql, span, message_id)?.map(|found| (span, found.n())),
                    None => None,
                };
                found.ok_or_else(|| WabiError::Validation {
                    command: "load_history".into(),
                    reason: "Cursor message was not found in this channel".into(),
                })
            };
            let (span, down) = match from {
                MessagePageCursor::Latest => (span, true),
                MessagePageCursor::Before(id) => (place(id).map(|(span, n)| Some(span.before(n)))?, true),
                MessagePageCursor::After(id) => (place(id).map(|(span, n)| Some(span.after(n)))?, false),
            };
            let most = Most { messages, bytes };
            span.map_or(Ok(Default::default()), |span| rows::page(sql, span, down, most, |message| listed(room, message)))
        })?;
        if !matches!(from, MessagePageCursor::After(_)) {
            messages.reverse();
        }
        Ok(MessagePage { messages, has_more })
    }

    /// Look through a room from its newest message down, for as long as `part` says. `may` sees
    /// the author and the text of each message, and `take` the whole one when that was not
    /// enough to leave it out. What a large room takes is a microsecond or less for each
    /// message, and nothing is kept for it between two searches.
    pub fn search<T>(
        state: &ProjectionState,
        room: &str,
        part: SearchPart,
        may: impl Fn(u64, &str) -> bool,
        mut take: impl FnMut(MessageRecord) -> Option<T>,
    ) -> Result<Searched<T>> {
        let SearchPart { below, messages, bytes, over, since } = part;
        let until = Until { most: Most { messages, bytes }, over, since: since.unwrap_or(i64::MIN) };
        let (found, stopped) = state.read(|sql| {
            let Some(span) = rows::room(sql, room)? else { return Ok(Default::default()) };
            let span = below.map_or(span, |place| span.below(place));
            rows::search(sql, span, until, may, |message| listed(room, message).and_then(&mut take))
        })?;
        Ok(Searched { found, below: stopped.map(rows::place) })
    }

    /// The newest pinned messages of a room, in the order in which they were sent: as many
    /// as `list_messages_within` puts on a page.
    pub fn pinned_messages(state: &ProjectionState, room: &str, messages: usize, bytes: usize) -> Result<Vec<MessageRecord>> {
        let most = Most { messages, bytes };
        let read = |message| listed(room, message);
        let mut found = in_room(state, room, |sql, span| rows::pinned(sql, span, most, read).map(|(found, _)| found))?;
        found.reverse();
        Ok(found)
    }

    /// The ids of those among the first `look_at` messages of a room that were made
    /// before this moment.
    pub fn first_made_before(state: &ProjectionState, room: &str, micros: i64, look_at: usize) -> Result<Vec<String>> {
        let first = state.read(|sql| rows::room(sql, room)?.map_or(Ok(Vec::new()), |span| rows::oldest(sql, span, look_at)))?;
        Ok(first.into_iter().filter(|(_, _, made)| *made < micros).map(|(_, id, _)| id).collect())
    }

    /// Whether the text of any message of this room begins like this. It reads all of them
    /// when there is none.
    pub fn has_text_beginning_with(state: &ProjectionState, room: &str, beginning: &str) -> Result<bool> {
        state.read(|sql| match rows::room(sql, room)? {
            Some(span) => rows::begins_with(sql, span, beginning),
            None => Ok(false),
        })
    }

    /// Messages whose time is over, the longest overdue first and not more than
    /// `most`; of one room only, when there is one. What a deleted room still holds is
    /// erased with the room.
    pub fn over(state: &ProjectionState, room: Option<&str>, now_micros: i64, most: usize) -> Result<Vec<Over>> {
        let gone = deleted_rooms::to_erase(state)?;
        let found = state.read(|sql| {
            let span = match room {
                Some(room) => match rows::room(sql, room)? {
                    Some(span) => Some(span),
                    None => return Ok(Vec::new()),
                },
                None => None,
            };
            let mut leaving = Vec::new();
            for room in &gone {
                leaving.extend(rows::room(sql, room)?);
            }
            rows::over(sql, span, &leaving, now_micros, most)
        })?;
        let over = |(room, message_id, created_at_micros)| Over { room, message_id, created_at_micros };
        Ok(found.into_iter().map(over).collect())
    }

    /// The first messages of a room that were made in this time, both ends
    /// included, and not more than `most`.
    pub fn list_messages_made(
        state: &ProjectionState,
        room: &str,
        from_micros: i64,
        to_micros: i64,
        most: usize,
    ) -> Result<Vec<MessageRecord>> {
        in_room(state, room, |sql, span| rows::made_between(sql, span, (from_micros, to_micros), most))?
            .into_iter()
            .map(|message| MessageRecord::of(room.to_owned(), Found::There(message)))
            .collect()
    }

    /// The latest date a message of a room has. `None`: it has none. This reads the
    /// whole room.
    pub fn newest_made(state: &ProjectionState, room: &str) -> Result<Option<i64>> {
        state.read(|sql| rows::room(sql, room)?.map_or(Ok(None), |span| rows::newest_made(sql, span)))
    }

    /// When the message was made that was saved last in a room. `None`: the room has no
    /// message, not even one that nobody can read.
    pub fn last_made(state: &ProjectionState, room: &str) -> Result<Option<i64>> {
        let last = state.read(|sql| rows::room(sql, room)?.map_or(Ok(None), |span| rows::last_in(sql, span)))?;
        Ok(last.map(|(_, made)| made))
    }

    /// For each uploaded file in `names`: whether a message other than
    /// `except_message_id`, in any room, still names it: as a file, or in its text,
    /// picture or marked references. One that cannot be read counts for every name that
    /// stands in its bytes.
    ///
    /// Text of an encrypted room is unreadable here. The files of an encrypted
    /// message are named outside its envelope, so those are seen.
    pub fn live_messages_naming_uploads(
        state: &ProjectionState,
        names: &Names,
        except_message_id: &str,
    ) -> Result<Vec<bool>> {
        Self::live_messages_naming_uploads_outside(state, names, except_message_id, &[])
    }

    /// The same, and a message in one of `except_rooms` does not count either:
    /// deleting a room takes it off the list and leaves its messages stored.
    pub fn live_messages_naming_uploads_outside(
        state: &ProjectionState,
        names: &Names,
        except_message_id: &str,
        except_rooms: &[String],
    ) -> Result<Vec<bool>> {
        let mut used = vec![false; names.all().len()];
        state.read(|sql| {
            rows::may_name_files(sql, |room, message| {
                if message.id == except_message_id || except_rooms.contains(&room) {
                    return Ok(true);
                }
                let message = match Rest::of(&message) {
                    Ok(rest) => MessageRecord::with(room, message, rest),
                    Err(_) => {
                        let bytes = [Some(&message.body), message.rest.as_ref()];
                        for at in bytes.into_iter().flatten().flat_map(|bytes| names.found_in(bytes.as_bytes())) {
                            used[at] = true;
                        }
                        return Ok(used.contains(&false));
                    }
                };
                for file in &message.files {
                    for at in names.found_in(file.file_url.as_bytes()) {
                        used[at] |= address_ends_in(&file.file_url, &names.all()[at]);
                    }
                }
                for at in message.texts().flat_map(|text| names.found_in(text.as_bytes())) {
                    used[at] = true;
                }
                Ok(used.contains(&false))
            })
        })?;
        Ok(used)
    }
}

fn in_room<T>(
    state: &ProjectionState,
    room: &str,
    find: impl FnOnce(&Connection, Span) -> Result<Vec<T>>,
) -> Result<Vec<T>> {
    state.read(|sql| rows::room(sql, room)?.map_or(Ok(Vec::new()), |span| find(sql, span)))
}

/// Look at every message, and hand on the ids of those that cannot be read.
pub(crate) fn unreadable(sql: &Connection, mut cannot: impl FnMut(String, WabiError)) -> Result<()> {
    rows::each(sql, |room, found| {
        let id = found.id().to_owned();
        if let Err(error) = MessageRecord::of(room, found) {
            cannot(id, error);
        }
        Ok(())
    })
}

/// How many messages there are, without the deleted ones.
#[cfg(test)]
pub(crate) fn stored_message_count(state: &ProjectionState) -> usize {
    let count = |sql: &Connection| sql.query_row("SELECT count(*) FROM messages", [], |row| row.get::<_, i64>(0));
    state.read(|sql| count(sql).map_err(crate::store::sql_error)).unwrap() as usize
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projections::message_lookup::tests::{apply, put, record};
    use crate::projections::reactions::composite_key;

    fn made(room: &str, id: &str, created_at_micros: i64) -> MessageRecord {
        MessageRecord { created_at_micros, ..record(room, id) }
    }

    fn send(state: &ProjectionState, seq: u64, message: &MessageRecord) {
        apply(state, seq, created(message)).unwrap();
    }

    fn get(state: &ProjectionState, room: &str, id: &str) -> Option<MessageRecord> {
        MessagesProjection::get_message(state, room, id).unwrap()
    }

    fn ids(messages: &[MessageRecord]) -> Vec<&str> {
        messages.iter().map(|message| message.message_id.as_str()).collect()
    }

    fn line(state: &ProjectionState, id: &str) -> rows::Deleted {
        match state.read(|sql| rows::find(sql, id)).unwrap().pop() {
            Some((_, Found::Deleted(line))) => line,
            other => panic!("{id}: {other:?}"),
        }
    }

    /// Everything that a message can have.
    fn full() -> MessageRecord {
        let text = |text: &str| Some(text.to_owned());
        MessageRecord {
            message_id: "msg_0123456789abcdef0123456789abcdef".into(),
            channel_id: "room".into(),
            author_user_id: 42,
            author_device_id: "phone".into(),
            created_at_micros: 1_000,
            encrypted_body_ref: "the \"words\"\0\n💬".into(),
            edited_at_micros: None,
            is_deleted: false,
            is_spoiler: true,
            files: vec![
                FileAttachmentRecord { file_url: "/uploads/a.png".into(), file_name: "a \"b\".png".into(), file_size: u64::MAX },
                FileAttachmentRecord { file_url: String::new(), file_name: String::new(), file_size: 0 },
            ],
            extras: MessageExtras {
                is_pinned: true,
                reply_to: text("msg_1"),
                gif_url: text("https://gifs.example/1"),
                emoji_url: text("/emoji/1.png"),
                emoji_name: text("wave"),
                entities_json: text(r#"[{"kind":"card"}]"#),
            },
        }
    }

    #[test]
    fn a_message_comes_back_as_it_was_sent() {
        let state = ProjectionState::new();
        let whole = full();
        let bare = MessageRecord {
            is_spoiler: false,
            author_device_id: String::new(),
            files: vec![],
            extras: MessageExtras::default(),
            ..whole.clone()
        };
        let extras = |set: fn(&mut MessageExtras, MessageExtras)| {
            let mut message = bare.clone();
            set(&mut message.extras, whole.extras.clone());
            message
        };
        // Each thing alone too, so that none hides that another got lost.
        let messages = [
            whole.clone(),
            bare.clone(),
            MessageRecord { is_spoiler: true, ..bare.clone() },
            MessageRecord { author_device_id: "phone".into(), ..bare.clone() },
            MessageRecord { files: whole.files.clone(), ..bare.clone() },
            MessageRecord { edited_at_micros: Some(5), ..bare.clone() },
            extras(|to, from| to.is_pinned = from.is_pinned),
            extras(|to, from| to.reply_to = from.reply_to),
            extras(|to, from| to.gif_url = from.gif_url),
            extras(|to, from| to.emoji_url = from.emoji_url),
            extras(|to, from| to.emoji_name = from.emoji_name),
            extras(|to, from| to.entities_json = from.entities_json),
        ];
        for (n, message) in messages.into_iter().enumerate() {
            let message = MessageRecord { message_id: format!("m{n}"), ..message };
            send(&state, n as u64 + 1, &message);
            assert_eq!(get(&state, "room", &message.message_id), Some(message));
        }
        let rest = |id: &str| match state.read(|sql| rows::find(sql, id)).unwrap().pop() {
            Some((_, Found::There(message))) => message.rest,
            other => panic!("{other:?}"),
        };
        assert_eq!(rest("m1"), None, "most messages have nothing but their text");
        assert_eq!(rest("m7").as_deref(), Some(r#"{"reply_to":"msg_1"}"#));
        assert_eq!(get(&state, "another room", "m1"), None);
    }

    #[test]
    fn a_new_message_has_an_id_that_no_other_ever_had() {
        let state = ProjectionState::new();
        send(&state, 1, &record("room", "there"));
        send(&state, 2, &record("room", "deleted"));
        apply(&state, 3, deleted("room", &["deleted".into()], 9, 1)).unwrap();
        let is_deleted = MessageRecord { is_deleted: true, ..record("room", "new") };
        let mut elsewhere = created(&record("room", "new"));
        elsewhere.stream_id = "other".into();
        for (what, event) in [
            ("an id that is there", created(&record("room", "there"))),
            ("an id that is there in another room", created(&record("other", "there"))),
            ("the id of a deleted message", created(&record("room", "deleted"))),
            ("no id", created(&record("room", ""))),
            ("only spaces", created(&record("room", "  "))),
            ("a deleted one", created(&is_deleted)),
            ("a message of another room", elsewhere),
        ] {
            let told = apply(&state, 4, event).unwrap_err();
            assert!(matches!(told, WabiError::Validation { .. }), "{what}: {told}");
        }
        assert_eq!(stored_message_count(&state), 1);
        assert_eq!(get(&state, "room", "there"), Some(record("room", "there")));
    }

    #[test]
    fn an_edit_changes_the_text_and_a_pin_only_the_pin() {
        let state = ProjectionState::new();
        let mut message = full();
        let id = message.message_id.clone();
        send(&state, 1, &message);
        apply(&state, 2, edited("room", &id, "other words", 2_000)).unwrap();
        message.encrypted_body_ref = "other words".into();
        message.edited_at_micros = Some(2_000);
        message.extras.entities_json = None;
        assert_eq!(get(&state, "room", &id), Some(message.clone()));
        for pin in [true, false, false, true] {
            apply(&state, 3, pinned("room", &id, pin)).unwrap();
            message.extras.is_pinned = pin;
            assert_eq!(get(&state, "room", &id), Some(message.clone()));
        }

        send(&state, 4, &record("room", "deleted"));
        apply(&state, 5, deleted("room", &["deleted".into()], 9, 1)).unwrap();
        for (room, id) in [("room", "deleted"), ("room", "never"), ("never", "never"), ("other", id.as_str())] {
            for event in [edited(room, id, "words", 3), pinned(room, id, true)] {
                assert!(matches!(apply(&state, 6, event), Err(WabiError::NotFound { .. })), "{room} {id}");
            }
        }
    }

    #[test]
    fn a_deleted_message_leaves_who_wrote_it_when_it_went_and_why() {
        let state = ProjectionState::new();
        for (seq, id) in (1..).zip(["timer", "author", "staff", "stays"]) {
            send(&state, seq, &MessageRecord { message_id: id.into(), author_user_id: 7, ..full() });
            for emoji in ["👍", "🎉"] {
                state.insert("reactions", composite_key(id, 9, emoji), b"-").unwrap();
            }
        }
        let gone = |id: &str| [id.to_owned(), "never".to_owned()];
        apply(&state, 11, deleted("room", &gone("timer"), 50, 0)).unwrap();
        apply(&state, 12, deleted("room", &gone("author"), 51, 7)).unwrap();
        apply(&state, 13, deleted("room", &gone("staff"), 52, 8)).unwrap();
        // Another room, and once more: nothing is there to delete.
        apply(&state, 14, deleted("other", &gone("stays"), 53, 8)).unwrap();
        apply(&state, 15, deleted("room", &gone("author"), 54, 8)).unwrap();
        for (id, at, seq, reason) in [
            ("timer", 50, 11, DeletedBy::Timer),
            ("author", 51, 12, DeletedBy::Author),
            ("staff", 52, 13, DeletedBy::Staff),
        ] {
            let line = line(&state, id);
            assert_eq!((line.author, line.created, line.at, line.seq, line.reason), (7, 1_000, at, seq, reason as i64), "{id}");
            let left = MessageRecord {
                message_id: id.into(),
                channel_id: "room".into(),
                author_user_id: 7,
                created_at_micros: 1_000,
                edited_at_micros: Some(at),
                is_deleted: true,
                ..Default::default()
            };
            assert_eq!(get(&state, "room", id), Some(left));
        }
        assert_eq!(stored_message_count(&state), 1);
        assert_eq!(state.index_len("reactions").unwrap(), 2, "the ones on the message that stays");
        assert!(state.get("reactions", &composite_key("stays", 9, "👍")).unwrap().is_some());
    }

    #[test]
    fn a_room_is_emptied_in_turns_the_oldest_first() {
        let state = ProjectionState::new();
        for n in 0..MOST_AT_ONCE as u64 + 3 {
            send(&state, n + 1, &record("room", &format!("m{n}")));
        }
        send(&state, 5_000, &record("other", "stays"));
        state.insert("reactions", composite_key("m0", 9, "👍"), b"-").unwrap();
        apply(&state, 5_001, cleared("room", 70)).unwrap();
        let left = MessagesProjection::list_messages_tail(&state, "room", 9).unwrap();
        assert_eq!(ids(&left), ["m2000", "m2001", "m2002"]);
        assert_eq!(state.index_len("reactions").unwrap(), 0);
        let first = line(&state, "m0");
        assert_eq!((first.at, first.seq, first.reason), (70, 5_001, DeletedBy::RoomCleared as i64));
        for seq in [5_002, 5_003] {
            apply(&state, seq, cleared("room", 71)).unwrap();
            assert!(MessagesProjection::list_messages_tail(&state, "room", 9).unwrap().is_empty());
        }
        apply(&state, 5_004, cleared("a room without messages", 71)).unwrap();
        assert_eq!(stored_message_count(&state), 1);
        // The room goes on where it was.
        send(&state, 5_005, &record("room", "next"));
        assert_eq!(ids(&MessagesProjection::list_messages_tail(&state, "room", 9).unwrap()), ["next"]);
    }

    #[test]
    fn a_page_goes_on_from_a_message_of_this_room_also_a_deleted_one() {
        let state = ProjectionState::new();
        for n in 1..=6 {
            // The clock went back. The order in which they were sent counts.
            send(&state, n, &made("room", &format!("m{n}"), 100 - n as i64));
        }
        send(&state, 7, &record("other", "elsewhere"));
        apply(&state, 8, deleted("room", &["m3".into()], 9, 1)).unwrap();
        let page = |from: MessagePageCursor<'_>, limit| {
            let page = MessagesProjection::list_messages_page(&state, "room", from, limit).unwrap();
            (ids(&page.messages).join(" "), page.has_more)
        };
        use MessagePageCursor::{After, Before, Latest};
        assert_eq!(page(Latest, 2), ("m5 m6".into(), true));
        assert_eq!(page(Latest, 5), ("m1 m2 m4 m5 m6".into(), false));
        assert_eq!(page(Before("m5"), 2), ("m2 m4".into(), true));
        assert_eq!(page(Before("m3"), 2), ("m1 m2".into(), false));
        assert_eq!(page(Before("m1"), 2), (String::new(), false));
        assert_eq!(page(After("m1"), 2), ("m2 m4".into(), true));
        assert_eq!(page(After("m3"), 9), ("m4 m5 m6".into(), false));
        assert_eq!(page(After("m6"), 9), (String::new(), false));
        assert_eq!(page(Latest, 0), (String::new(), true));
        for (room, cursor) in [("room", "elsewhere"), ("room", "never"), ("never", "m1")] {
            for from in [Before(cursor), After(cursor)] {
                let told = MessagesProjection::list_messages_page(&state, room, from, 2).err().unwrap();
                assert!(matches!(told, WabiError::Validation { .. }), "{told}");
            }
        }
        assert!(MessagesProjection::list_messages_tail(&state, "never", 2).unwrap().is_empty());
    }

    #[test]
    fn a_search_looks_at_part_after_part_from_the_newest_message_down() {
        let state = ProjectionState::new();
        for n in 1..=200 {
            let text = if n % 50 == 0 { "needle" } else { "hay" };
            let message = made("room", &format!("m{n}"), n as i64);
            send(&state, n, &MessageRecord { encrypted_body_ref: text.into(), author_user_id: n % 100, ..message });
        }
        send(&state, 201, &record("other", "elsewhere"));
        apply(&state, 202, deleted("room", &["m150".into()], 9, 1)).unwrap();
        let (now, later) = (Instant::now(), Instant::now() + std::time::Duration::from_secs(600));
        let look = |room: &str, below, messages, over, since| {
            let part = SearchPart { below, messages, bytes: usize::MAX, over, since };
            let may = |author, text: &str| text == "needle" && author < 51;
            MessagesProjection::search(&state, room, part, may, |message| Some(message.message_id)).unwrap()
        };
        // Everything at once, and after the place where an earlier one stopped.
        let all = look("room", None, 9, later, None);
        assert_eq!((all.found.join(" "), all.below), ("m200 m100 m50".into(), None));
        let on = |messages, over| {
            let (mut found, mut below, mut asked) = (Vec::new(), None, 0);
            loop {
                let part = look("room", below, messages, over, None);
                found.extend(part.found);
                (below, asked) = (part.below, asked + 1);
                if below.is_none() { return (found.join(" "), asked) }
            }
        };
        assert_eq!(on(1, later), ("m200 m100 m50".into(), 4));
        assert_eq!(on(9, now), ("m200 m100 m50".into(), 4), "it goes on even when there is no time at all");
        // The person was not there before this moment.
        let late = look("room", None, 9, later, Some(100));
        assert_eq!((late.found.join(" "), late.below), ("m200 m100".into(), None));
        // Whatever somebody sends as a place, and a room without a message.
        for (below, found) in [(0, 0), (i64::MIN, 0), (i64::MAX, 3)] {
            assert_eq!(look("room", Some(below), 9, later, None).found.len(), found, "{below}");
        }
        assert_eq!(look("never", None, 9, later, None).found.len(), 0);
        // What `take` leaves out counts as looked at.
        let part = SearchPart { below: None, messages: 1, bytes: usize::MAX, over: later, since: None };
        let none = MessagesProjection::search(&state, "room", part, |_, _| true, |_| None::<()>).unwrap();
        assert_eq!((none.found.len(), none.below), (0, None));
    }

    // Memory set aside for the number asked for ended in "capacity overflow" here.
    #[test]
    fn asking_for_far_more_rows_than_exist_sets_aside_no_memory() {
        let state = ProjectionState::new();
        for seq in 1..=3 {
            send(&state, seq, &record("few", &format!("m{seq}")));
        }
        assert_eq!(MessagesProjection::list_messages_tail(&state, "few", usize::MAX).unwrap().len(), 3);
        let page = MessagesProjection::list_messages_page(&state, "few", MessagePageCursor::Latest, usize::MAX).unwrap();
        assert_eq!((page.messages.len(), page.has_more), (3, false));
        assert_eq!(MessagesProjection::list_messages_made(&state, "few", 0, 9, usize::MAX).unwrap().len(), 3);
    }

    #[test]
    fn the_newest_pins_come_in_the_order_in_which_they_were_sent() {
        let state = ProjectionState::new();
        for n in 1..=5 {
            send(&state, n, &record("room", &format!("m{n}")));
            apply(&state, 10 + n, pinned("room", &format!("m{n}"), n != 2)).unwrap();
        }
        let pins = |room: &str, most| {
            ids(&MessagesProjection::pinned_messages(&state, room, most, usize::MAX).unwrap()).join(" ")
        };
        assert_eq!(pins("room", 100), "m1 m3 m4 m5");
        assert_eq!(pins("room", 2), "m4 m5");
        assert_eq!(pins("never", 2), "");
        apply(&state, 20, deleted("room", &["m4".into()], 9, 1)).unwrap();
        apply(&state, 21, pinned("room", "m5", false)).unwrap();
        assert_eq!(pins("room", 100), "m1 m3");
    }

    #[test]
    fn retention_batch_reaches_expired_messages_behind_a_busy_recent_tail() {
        let state = ProjectionState::new();
        send(&state, 1, &made("busy", "old-canary", 10));
        for seq in 2..=1002 {
            send(&state, seq, &made("busy", &format!("recent-{seq}"), 1000 + seq as i64));
        }
        let tail = MessagesProjection::list_messages_tail(&state, "busy", 1000).unwrap();
        assert!(tail.iter().all(|record| record.created_at_micros > 10));
        let made_until = |to, most| MessagesProjection::list_messages_made(&state, "busy", 0, to, most).unwrap();
        assert_eq!(ids(&made_until(10, 1000)), ["old-canary"]);
        assert!(made_until(9, 1000).is_empty());
        assert!(made_until(10, 0).is_empty());
    }

    #[test]
    fn retention_epoch_range_skips_older_forever_history_before_batch_limit() {
        let state = ProjectionState::new();
        for seq in 1..=1001 {
            send(&state, seq, &made("room", &format!("forever-{seq}"), seq as i64));
        }
        send(&state, 1002, &made("room", "short-expired", 2_000));
        let made_in = |from, to| MessagesProjection::list_messages_made(&state, "room", from, to, 1).unwrap();
        assert_eq!(ids(&made_in(1_500, 2_000)), ["short-expired"]);
        assert!(made_in(1_500, 1_999).is_empty());
        assert_eq!(MessagesProjection::newest_made(&state, "room").unwrap(), Some(2_000));
        assert_eq!(MessagesProjection::newest_made(&state, "never").unwrap(), None);
    }

    #[test]
    fn retention_batch_resolves_edits_deletes_and_channel_boundaries_before_limit() {
        let state = ProjectionState::new();
        send(&state, 1, &made("a", "deleted", 20));
        send(&state, 2, &made("a", "edited", 10));
        send(&state, 3, &made("b", "other", 10));
        apply(&state, 5, deleted("a", &["deleted".into()], 9, 1)).unwrap();
        apply(&state, 6, edited("a", "edited", "latest-canary", 30)).unwrap();
        let made_until = |to, most| MessagesProjection::list_messages_made(&state, "a", 0, to, most).unwrap();
        let expired = made_until(20, 1);
        assert_eq!(ids(&expired), ["edited"]);
        assert_eq!(expired[0].encrypted_body_ref, "latest-canary");
        assert_eq!(made_until(i64::MAX, 10).len(), 1);
    }

    fn names(name: &str) -> Names {
        Names::new(vec![name.into()]).unwrap()
    }

    // GOOD TEST. Caught: a message that names extra-b.png counted as still using b.png. Fixed in
    //   3cf351e12.
    #[test]
    fn a_file_is_in_use_while_another_live_message_names_it() {
        let state = ProjectionState::new();
        let named = |id: &str, room: &str, urls: &[&str], text: &str| MessageRecord {
            encrypted_body_ref: text.into(),
            files: urls
                .iter()
                .map(|url| FileAttachmentRecord { file_url: (*url).into(), file_name: "a.png".into(), file_size: 1 })
                .collect(),
            ..record(room, id)
        };
        let uses = |name: &str, except: &str| {
            MessagesProjection::live_messages_naming_uploads(&state, &names(name), except).unwrap()[0]
        };
        send(&state, 1, &named("first", "room-a", &["/uploads/a.png"], ""));
        assert!(!uses("a.png", "first"), "the excepted message is no use");
        assert!(uses("a.png", "other"));
        send(&state, 2, &named("second", "room-b", &["/uploads/a.png?lk=1"], ""));
        assert!(uses("a.png", "first"), "another room, and an address with a query");
        assert!(!uses("other.png", "first"));
        apply(&state, 3, edited("room-b", "second", "new words", 9)).unwrap();
        assert!(uses("a.png", "first"));
        apply(&state, 4, deleted("room-b", &["second".into()], 9, 1)).unwrap();
        assert!(!uses("a.png", "first"));
        apply(&state, 5, deleted("room-a", &["first".into()], 9, 1)).unwrap();
        assert!(!uses("a.png", ""));
        // A pasted address, until somebody edits it away. And a file whose name only ends the same.
        send(&state, 6, &named("text", "room-b", &[], "look: https://chat.example/uploads/a.png"));
        assert!(uses("a.png", ""));
        apply(&state, 7, edited("room-b", "text", "nothing", 9)).unwrap();
        assert!(!uses("a.png", ""));
        apply(&state, 8, edited("room-b", "text", "/uploads/a.png after all", 9)).unwrap();
        assert!(uses("a.png", ""));
        send(&state, 9, &named("near", "room-b", &["/uploads/extra-b.png"], ""));
        assert!(!uses("b.png", ""));
        // The app shows an attachment with any of these addresses.
        for (n, address) in ["https://chat.example/uploads/c1.png", "uploads/c2.png", "//uploads/c3.png?v=2", "c4.png"].iter().enumerate() {
            send(&state, 10 + n as u64, &named(&format!("odd{n}"), "room-b", &[address], ""));
            assert!(uses(&format!("c{}.png", n + 1), ""), "{address}");
        }
        // A picture, an emoji and a marked reference can name one too.
        for (n, set) in [
            (|extras, address| extras.gif_url = Some(address)) as fn(&mut MessageExtras, String),
            |extras, address| extras.emoji_url = Some(address),
            |extras, address| extras.entities_json = Some(address),
        ]
        .into_iter()
        .enumerate()
        {
            let mut message = record("room-b", &format!("extra{n}"));
            set(&mut message.extras, format!("/uploads/d{n}.png"));
            send(&state, 20 + n as u64, &message);
            assert!(uses(&format!("d{n}.png"), ""));
        }
    }

    #[test]
    fn a_message_in_a_left_out_room_is_no_use_and_one_elsewhere_is() {
        let state = ProjectionState::new();
        for (seq, room, name) in [(1, "room-r", "a.png"), (2, "room-s", "b.png"), (3, "room-r", "b.png")] {
            let text = format!("/uploads/{name}");
            send(&state, seq, &MessageRecord { encrypted_body_ref: text, ..record(room, &format!("m{seq}")) });
        }
        let used = |name: &str, rooms: &[&str]| {
            let rooms: Vec<String> = rooms.iter().map(|room| room.to_string()).collect();
            MessagesProjection::live_messages_naming_uploads_outside(&state, &names(name), "", &rooms).unwrap()[0]
        };
        assert!(!used("a.png", &["room-r"]));
        assert!(used("b.png", &["room-r"]), "a second room has it too");
        assert!(!used("b.png", &["room-r", "room-s"]));
        assert!(used("a.png", &[]));
    }

    /// Somebody else wrote into the file, or a later version.
    fn damage(state: &ProjectionState, id: &str, rest: &str) {
        let what = "UPDATE messages SET rest = ?2 WHERE id = ?1";
        assert_eq!(state.write(|sql| sql.execute(what, [id, rest]).map_err(crate::store::sql_error)).unwrap(), 1);
    }

    /// One damaged message must not keep every deleted file of the server on the disk.
    #[test]
    fn a_message_that_cannot_be_read_uses_the_files_that_stand_in_its_bytes() {
        let state = ProjectionState::new();
        send(&state, 1, &MessageRecord { encrypted_body_ref: "/uploads/a.png".into(), ..record("room", "in its text") });
        damage(&state, "in its text", "{\"later\":1}");
        let file = FileAttachmentRecord { file_url: "/uploads/b.png".into(), file_name: "b".into(), file_size: 1 };
        send(&state, 2, &MessageRecord { files: vec![file], ..record("room", "in its list") });
        damage(&state, "in its list", "{\"later\":[\"/uploads/b.png\"]}");
        let used = |name: &str| MessagesProjection::live_messages_naming_uploads(&state, &names(name), "").unwrap()[0];
        assert_eq!([used("a.png"), used("b.png"), used("c.png")], [true, true, false]);
    }

    #[test]
    fn a_message_that_cannot_be_read_is_an_error_and_lists_leave_it_out() {
        let state = ProjectionState::new();
        for seq in 1..=3 {
            send(&state, seq, &record("room", &format!("m{seq}")));
        }
        damage(&state, "m2", "{\"later\":1}");
        let page = MessagesProjection::list_messages_page(&state, "room", MessagePageCursor::Latest, 2).unwrap();
        // It takes no place on the page either.
        assert_eq!((ids(&page.messages), page.has_more), (vec!["m1", "m3"], false));
        assert!(MessagesProjection::get_message(&state, "room", "m2").is_err());
        assert!(MessagesProjection::list_messages_made(&state, "room", 0, 9, 9).is_err());
        // An edit would write over what nobody has read.
        assert!(apply(&state, 4, edited("room", "m2", "words", 9)).is_err());
        let mut named = Vec::new();
        state.read(|sql| unreadable(sql, |id, _| named.push(id))).unwrap();
        assert_eq!(named, ["m2"]);
        apply(&state, 5, deleted("room", &["m2".into()], 9, 1)).unwrap();
        assert!(get(&state, "room", "m2").unwrap().is_deleted);
    }

    #[test]
    fn a_room_whose_last_message_cannot_be_read_is_not_empty() {
        let state = ProjectionState::new();
        send(&state, 1, &made("room", "m1", 2_000));
        send(&state, 2, &made("room", "m2", 1_000));
        for id in ["m1", "m2"] {
            damage(&state, id, "x");
        }
        assert!(MessagesProjection::list_messages_tail(&state, "room", 9).unwrap().is_empty());
        let last = |room: &str| MessagesProjection::last_made(&state, room).unwrap();
        assert_eq!([last("room"), last("never")], [Some(1_000), None]);
        apply(&state, 3, cleared("room", 9)).unwrap();
        assert_eq!((last("room"), stored_message_count(&state)), (None, 0));
    }

    /// One byte that the disk spoiled in what somebody wrote costs one character, and not
    /// the page it is on.
    #[test]
    fn a_spoiled_byte_in_a_text_costs_one_character() {
        let state = ProjectionState::new();
        for seq in 1..=3 {
            send(&state, seq, &record("room", &format!("m{seq}")));
        }
        let spoil = || {
            let what = "UPDATE messages SET body = CAST(x'48FF69' AS TEXT) WHERE id = 'm2'";
            assert_eq!(state.write(|sql| sql.execute(what, []).map_err(crate::store::sql_error)).unwrap(), 1);
        };
        let text = || get(&state, "room", "m2").unwrap().encrypted_body_ref;
        spoil();
        let all = MessagesProjection::list_messages_tail(&state, "room", 9).unwrap();
        assert_eq!(ids(&all), ["m1", "m2", "m3"]);
        assert_eq!(text(), "H\u{fffd}i");
        apply(&state, 4, edited("room", "m2", "whole again", 9)).unwrap();
        assert_eq!(text(), "whole again");
        spoil();
        apply(&state, 5, deleted("room", &["m2".into()], 9, 1)).unwrap();
        assert!(get(&state, "room", "m2").unwrap().is_deleted);
    }

    #[test]
    fn a_change_that_cannot_be_read_is_an_error() {
        let state = ProjectionState::new();
        for event_type in EVENTS {
            let event = EventToWrite { stream_id: "room".into(), event_type: event_type.into(), payload: vec![0xff; 12] };
            assert!(matches!(apply(&state, 1, event), Err(WabiError::Corrupt { .. })), "{event_type}");
        }
    }

    #[test]
    fn the_same_events_make_the_same_rows() {
        let events = [
            created(&full()),
            created(&record("room", "a")),
            created(&record("other", "b")),
            edited("room", "a", "words", 5),
            pinned("other", "b", true),
            deleted("room", &["a".into()], 6, 1),
            cleared("other", 7),
        ];
        let content = || {
            let state = ProjectionState::new();
            for (seq, event) in (1..).zip(events.clone()) {
                apply(&state, seq, event).unwrap();
            }
            state.content_fingerprint().unwrap()
        };
        assert_eq!(content(), content());
    }

    #[test]
    fn messages_of_very_old_rooms_that_share_an_id_are_changed_each_by_itself() {
        let state = ProjectionState::new();
        for room in ["a", "b", "c", "d"] {
            put(&state, record(room, "shared"));
        }
        state.insert("reactions", composite_key("shared", 9, "👍"), b"-").unwrap();
        let reactions = || state.index_len("reactions").unwrap();
        apply(&state, 1, edited("a", "shared", "words", 5)).unwrap();
        apply(&state, 2, deleted("b", &["shared".into()], 6, 1)).unwrap();
        assert_eq!(get(&state, "a", "shared").unwrap().encrypted_body_ref, "words");
        assert!(get(&state, "b", "shared").unwrap().is_deleted);
        // The reactions stay with those that are left, whichever way the others go.
        apply(&state, 3, cleared("c", 7)).unwrap();
        assert_eq!((erase_first(&state, "d").unwrap(), reactions()), (1, 1));
        apply(&state, 4, deleted("a", &["shared".into()], 8, 1)).unwrap();
        assert_eq!(reactions(), 0);
    }
}
