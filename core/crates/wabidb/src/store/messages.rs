//! Messages. Each is stored once, in one row.
//!
//! **The row number says where a message stands**: the number of its room, and
//! then a running number in the room, in the order in which messages were
//! saved. So a page of a room is a few rows that lie next to each other, and a
//! new message goes to the end of its room. No number is given twice, not even
//! when the last message of a room is deleted: somebody may be reading on from
//! it.
//!
//! **A deleted message leaves this table.** A line in `deleted_messages` stays,
//! with nothing that anybody wrote: which message it was, whose, when it went
//! and why.

use super::sql_error;
use crate::error::{Result, WabiError};
use rusqlite::types::{ToSqlOutput, ValueRef};
use rusqlite::{params, Connection, OptionalExtension, Row, ToSql};
use std::time::Instant;

/// `message_rooms`: the number of each room that ever had a message. `last` is
/// at least the highest running number of a message that was deleted, so that it
/// is not given again.
///
/// `messages`: `n` is the row number (above), `id` see [`Id`], times are in
/// microseconds since 1970, `flags` see [`flag`]. `expires` is the moment when
/// the message is deleted by itself. `rest` is JSON with what only some messages
/// have (`projections::messages::Rest`). A build that does not know a field of it
/// refuses the message, so a new field comes with a new layout of the database.
///
/// `message_ids` is not unique: very old rooms can share an id.
///
/// `deleted_messages`: `at` is when, `seq` the number of the change, `reason` a
/// `projections::messages::DeletedBy`.
///
/// SQLite uses the indexes with a condition only for a query with the same
/// condition, written the same way.
pub(crate) const TABLES: &str = "
CREATE TABLE message_rooms (
    no INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    last INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE messages (
    n INTEGER PRIMARY KEY,
    id ANY NOT NULL,
    author INTEGER NOT NULL,
    created INTEGER NOT NULL,
    edited INTEGER,
    flags INTEGER NOT NULL,
    body TEXT NOT NULL,
    expires INTEGER,
    rest TEXT
) STRICT;
CREATE INDEX message_ids ON messages (id);
CREATE INDEX messages_pinned ON messages (n) WHERE flags & 2;
CREATE INDEX messages_naming_files ON messages (n) WHERE flags & 4;
CREATE INDEX messages_expiring ON messages (expires) WHERE expires IS NOT NULL;
CREATE TABLE deleted_messages (
    id ANY NOT NULL,
    n INTEGER NOT NULL,
    author INTEGER NOT NULL,
    created INTEGER NOT NULL,
    at INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    reason INTEGER NOT NULL,
    PRIMARY KEY (id, n)
) STRICT, WITHOUT ROWID;
CREATE INDEX deleted_by_timer ON deleted_messages (at) WHERE reason = 3;
";

pub(crate) mod flag {
    pub const SPOILER: i64 = 1;
    pub const PINNED: i64 = 2;
    /// It has a file, or a text in it could name one.
    pub const MAY_NAME_FILES: i64 = 4;
}

/// Bits of a row number for the running number. The other 29 are for the room.
const PLACE_BITS: u32 = 34;
const LAST_PLACE: i64 = (1 << PLACE_BITS) - 1;
const LAST_ROOM: i64 = i64::MAX >> PLACE_BITS;

/// The row numbers of a part of one room, both ends included.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Span {
    pub from: i64,
    pub to: i64,
}

impl Span {
    fn room(no: i64) -> Self {
        let first = no << PLACE_BITS;
        Self { from: first, to: first | LAST_PLACE }
    }

    pub(crate) fn of(n: i64) -> Self {
        Self { from: n, to: n }
    }

    pub(crate) fn before(self, n: i64) -> Self {
        Self { to: n - 1, ..self }
    }

    pub(crate) fn after(self, n: i64) -> Self {
        Self { from: n + 1, ..self }
    }

    pub(crate) fn up_to(self, n: i64) -> Self {
        Self { to: n, ..self }
    }

    /// What of a room stands below this [`place`].
    pub(crate) fn below(self, place: i64) -> Self {
        Self { to: self.from + place.clamp(0, LAST_PLACE) - 1, ..self }
    }
}

/// The running number of a message in its room.
pub(crate) fn place(n: i64) -> i64 {
    n & LAST_PLACE
}

/// A message id as it is stored. Nearly all are `msg_` and 32 hex digits; of
/// those only the 16 bytes. Every id has one form only.
struct Id<'a>(&'a str);

const COMMON: &str = "msg_";

impl ToSql for Id<'_> {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        let digits = self.0.strip_prefix(COMMON).filter(|digits| {
            digits.len() == 32 && digits.bytes().all(|digit| matches!(digit, b'0'..=b'9' | b'a'..=b'f'))
        });
        Ok(match digits.and_then(|digits| hex::decode(digits).ok()) {
            Some(bytes) => ToSqlOutput::from(bytes),
            None => ToSqlOutput::from(self.0),
        })
    }
}

fn id(row: &Row<'_>, column: usize) -> rusqlite::Result<String> {
    Ok(match row.get_ref(column)? {
        ValueRef::Blob(bytes) => format!("{COMMON}{}", hex::encode(bytes)),
        text => text.as_str()?.to_owned(),
    })
}

/// A message.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Stored {
    pub n: i64,
    pub id: String,
    pub author: u64,
    pub created: i64,
    pub edited: Option<i64>,
    pub flags: i64,
    pub body: String,
    pub expires: Option<i64>,
    pub rest: Option<String>,
}

impl Stored {
    /// What it takes in an answer, roughly. A control character is written as six bytes there,
    /// and in `rest` it is already.
    fn weight(&self) -> usize {
        let control = self.body.bytes().filter(|byte| *byte < b' ').count();
        300 + self.body.len() + 5 * control + self.rest.as_ref().map_or(0, String::len)
    }
}

/// How much a caller takes of a page. The first message is on it, however large it is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Most {
    pub messages: usize,
    /// Of an answer with them.
    pub bytes: usize,
}

/// What stays of a deleted one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Deleted {
    pub n: i64,
    pub id: String,
    pub author: u64,
    pub created: i64,
    pub at: i64,
    pub seq: u64,
    pub reason: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Found {
    There(Stored),
    Deleted(Deleted),
}

impl Found {
    pub(crate) fn n(&self) -> i64 {
        match self {
            Found::There(message) => message.n,
            Found::Deleted(line) => line.n,
        }
    }

    pub(crate) fn id(&self) -> &str {
        match self {
            Found::There(message) => &message.id,
            Found::Deleted(line) => &line.id,
        }
    }
}

macro_rules! message {
    ($rest:literal) => {
        concat!("SELECT n, id, author, created, edited, flags, body, expires, rest FROM messages ", $rest)
    };
}

macro_rules! line {
    ($rest:literal) => {
        concat!("SELECT n, id, author, created, at, seq, reason FROM deleted_messages ", $rest)
    };
}

/// What somebody wrote. A byte that the disk spoiled costs one character: the rest is
/// there to read, and the message can be deleted.
fn text(row: &Row<'_>, column: usize) -> rusqlite::Result<Option<String>> {
    let bytes = row.get_ref(column)?.as_bytes_or_null()?;
    Ok(bytes.map(|bytes| String::from_utf8_lossy(bytes).into_owned()))
}

fn stored(row: &Row<'_>) -> rusqlite::Result<Stored> {
    Ok(Stored {
        n: row.get(0)?,
        id: id(row, 1)?,
        author: row.get::<_, i64>(2)? as u64,
        created: row.get(3)?,
        edited: row.get(4)?,
        flags: row.get(5)?,
        body: text(row, 6)?.unwrap_or_default(),
        expires: row.get(7)?,
        rest: text(row, 8)?,
    })
}

fn deleted(row: &Row<'_>) -> rusqlite::Result<Deleted> {
    Ok(Deleted {
        n: row.get(0)?,
        id: id(row, 1)?,
        author: row.get::<_, i64>(2)? as u64,
        created: row.get(3)?,
        at: row.get(4)?,
        seq: row.get::<_, i64>(5)? as u64,
        reason: row.get(6)?,
    })
}

/// Every row of a statement, until `each` returns `Ok(false)`.
fn walk<T>(
    sql: &Connection,
    text: &str,
    values: &[&dyn ToSql],
    read: impl Fn(&Row<'_>) -> rusqlite::Result<T>,
    mut each: impl FnMut(T) -> Result<bool>,
) -> Result<()> {
    let mut statement = sql.prepare_cached(text).map_err(sql_error)?;
    let mut rows = statement.query(values).map_err(sql_error)?;
    while let Some(row) = rows.next().map_err(sql_error)? {
        if !each(read(row).map_err(sql_error)?)? {
            break;
        }
    }
    Ok(())
}

fn all<T>(
    sql: &Connection,
    text: &str,
    values: &[&dyn ToSql],
    read: impl Fn(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>> {
    let mut found = Vec::new();
    walk(sql, text, values, read, |row| {
        found.push(row);
        Ok(true)
    })?;
    Ok(found)
}

fn run(sql: &Connection, text: &str, values: &[&dyn ToSql]) -> Result<usize> {
    sql.prepare_cached(text).and_then(|mut statement| statement.execute(values)).map_err(sql_error)
}

/// How many rows a caller wants, as SQLite takes it.
fn at_most(rows: usize) -> i64 {
    i64::try_from(rows).unwrap_or(i64::MAX)
}

// ---- Rooms ----------------------------------------------------------------

/// The row numbers of a room. `None`: it never had a message.
pub(crate) fn room(sql: &Connection, room: &str) -> Result<Option<Span>> {
    Ok(number_of(sql, room)?.map(|(no, _)| Span::room(no)))
}

fn number_of(sql: &Connection, room: &str) -> Result<Option<(i64, i64)>> {
    sql.prepare_cached("SELECT no, last FROM message_rooms WHERE id = ?1")
        .and_then(|mut statement| {
            statement.query_row([room], |row| Ok((row.get(0)?, row.get(1)?))).optional()
        })
        .map_err(sql_error)
}

/// How many messages a room has.
pub(crate) fn count(sql: &Connection, room: Span) -> Result<u64> {
    sql.prepare_cached("SELECT count(*) FROM messages WHERE n BETWEEN ?1 AND ?2")
        .and_then(|mut statement| statement.query_row([room.from, room.to], |row| row.get::<_, i64>(0)))
        .map(|count| count as u64)
        .map_err(sql_error)
}

/// Every room that ever had a message.
pub(crate) fn rooms(sql: &Connection) -> Result<Vec<(String, Span)>> {
    all(sql, "SELECT id, no FROM message_rooms ORDER BY no", &[], |row| Ok((row.get(0)?, Span::room(row.get(1)?))))
}

fn name_of(sql: &Connection, n: i64) -> Result<String> {
    sql.prepare_cached("SELECT id FROM message_rooms WHERE no = ?1")
        .and_then(|mut statement| statement.query_row([n >> PLACE_BITS], |row| row.get(0)))
        .map_err(sql_error)
}

// ---- Changing -------------------------------------------------------------

/// Store a new message, at the end of its room when its `n` is 0. Returns the
/// one it has.
pub(crate) fn add(sql: &Connection, room: &str, message: &Stored) -> Result<i64> {
    let (no, last) = match number_of(sql, room)? {
        Some(known) => known,
        None => {
            run(sql, "INSERT INTO message_rooms (id) VALUES (?1)", &[&room])?;
            (sql.last_insert_rowid(), 0)
        }
    };
    let span = Span::room(no);
    let there = last_in(sql, span)?.map_or(0, |(n, _)| place(n));
    let n = if message.n != 0 { message.n } else { span.from + there.max(last) + 1 };
    if no > LAST_ROOM || n > span.to {
        return Err(WabiError::InternalInvariantViolated {
            invariant: format!("there is no number left for a message of room {no}"),
        });
    }
    run(
        sql,
        "INSERT INTO messages (n, id, author, created, edited, flags, body, expires, rest) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            n,
            Id(&message.id),
            message.author as i64,
            message.created,
            message.edited,
            message.flags,
            message.body,
            message.expires,
            message.rest
        ],
    )?;
    Ok(n)
}

/// The last message of a span: its number, and when it was made. Also one whose content
/// nobody can read.
pub(crate) fn last_in(sql: &Connection, span: Span) -> Result<Option<(i64, i64)>> {
    sql.prepare_cached("SELECT n, created FROM messages WHERE n BETWEEN ?1 AND ?2 ORDER BY n DESC LIMIT 1")
        .and_then(|mut statement| {
            statement.query_row([span.from, span.to], |row| Ok((row.get(0)?, row.get(1)?))).optional()
        })
        .map_err(sql_error)
}

/// Change what can change of a message: its text, its marks and what it carries.
pub(crate) fn change(sql: &Connection, message: &Stored) -> Result<()> {
    run(
        sql,
        "UPDATE messages SET edited = ?2, flags = ?3, body = ?4, rest = ?5 WHERE n = ?1",
        params![message.n, message.edited, message.flags, message.body, message.rest],
    )
    .map(drop)
}

/// Delete the messages of a span of one room. Returns how many there were.
pub(crate) fn delete(sql: &Connection, span: Span, at: i64, seq: u64, reason: i64) -> Result<usize> {
    let lines = run(
        sql,
        "INSERT INTO deleted_messages (id, n, author, created, at, seq, reason) \
         SELECT id, n, author, created, ?3, ?4, ?5 FROM messages WHERE n BETWEEN ?1 AND ?2",
        params![span.from, span.to, at, seq as i64, reason],
    )?;
    if lines == 0 { Ok(0) } else { remove(sql, span) }
}

/// Remove at least one message. Its number is not used again.
fn remove(sql: &Connection, span: Span) -> Result<usize> {
    run(
        sql,
        "UPDATE message_rooms SET last = max(last, (SELECT n & ?3 FROM messages \
         WHERE n BETWEEN ?1 AND ?2 ORDER BY n DESC LIMIT 1)) WHERE no = ?4",
        params![span.from, span.to, LAST_PLACE, span.from >> PLACE_BITS],
    )?;
    run(sql, "DELETE FROM messages WHERE n BETWEEN ?1 AND ?2", params![span.from, span.to])
}

/// Remove the first `most` messages of a room, without a line for any of them.
/// Returns their ids.
pub(crate) fn erase_first(sql: &Connection, room: Span, most: usize) -> Result<Vec<String>> {
    let first: Vec<(i64, String)> = all(
        sql,
        "SELECT n, id FROM messages WHERE n BETWEEN ?1 AND ?2 ORDER BY n LIMIT ?3",
        params![room.from, room.to, at_most(most)],
        |row| Ok((row.get(0)?, id(row, 1)?)),
    )?;
    if let Some((last, _)) = first.last() {
        remove(sql, room.up_to(*last))?;
    }
    Ok(first.into_iter().map(|(_, id)| id).collect())
}

/// Store a message, or the line of a deleted one, that was not made here. What
/// there is for it already goes, and it takes that place.
pub(crate) fn put(sql: &Connection, room: &str, found: Found) -> Result<()> {
    let there = match self::room(sql, room)? {
        Some(span) => find_in(sql, span, found.id())?,
        None => None,
    };
    let n = there.as_ref().map_or(0, Found::n);
    match there {
        Some(Found::There(_)) => run(sql, "DELETE FROM messages WHERE n = ?1", &[&n])?,
        Some(Found::Deleted(line)) => {
            run(sql, "DELETE FROM deleted_messages WHERE id = ?1 AND n = ?2", params![Id(&line.id), n])?
        }
        None => 0,
    };
    match found {
        Found::There(message) => add(sql, room, &Stored { n, ..message }).map(drop),
        // It takes its place like any other, and leaves it.
        Found::Deleted(line) => {
            let (at, seq, reason) = (line.at, line.seq, line.reason);
            let message = Stored { n, id: line.id, author: line.author, created: line.created, ..Stored::default() };
            let n = add(sql, room, &message)?;
            delete(sql, Span::of(n), at, seq, reason).map(drop)
        }
    }
}

/// Forget the lines of messages that a timer deleted before this moment, not more
/// than `most`. Returns how many there were.
pub(crate) fn forget_deleted_by_timer(sql: &Connection, before: i64, most: usize) -> Result<usize> {
    run(
        sql,
        "DELETE FROM deleted_messages WHERE (id, n) IN (SELECT id, n FROM deleted_messages \
         INDEXED BY deleted_by_timer WHERE reason = 3 AND at < ?1 LIMIT ?2)",
        params![before, at_most(most)],
    )
}

/// Say when the messages of a room go that were made in this time and do not say
/// it yet: so many microseconds after they were made, or after `now` when their date
/// is later than that. Returns how many there were.
pub(crate) fn let_expire(sql: &Connection, span: Span, made: (i64, i64), now: i64, after: i64) -> Result<usize> {
    run(
        sql,
        "UPDATE messages SET expires = min(created, ?5) + ?6 \
         WHERE n BETWEEN ?1 AND ?2 AND created BETWEEN ?3 AND ?4 AND expires IS NULL",
        params![span.from, span.to, made.0, made.1, now, after],
    )
}

// ---- Reading --------------------------------------------------------------

/// The messages with this id and their rooms, also deleted ones. Two are enough
/// to see that the id says too little.
pub(crate) fn find(sql: &Connection, message_id: &str) -> Result<Vec<(String, Found)>> {
    let mut found: Vec<Found> = all(sql, message!("WHERE id = ?1 LIMIT 2"), &[&Id(message_id)], stored)?
        .into_iter()
        .map(Found::There)
        .collect();
    if found.len() < 2 {
        let lines = all(sql, line!("WHERE id = ?1 LIMIT 2"), &[&Id(message_id)], deleted)?;
        found.extend(lines.into_iter().map(Found::Deleted));
    }
    found.into_iter().map(|found| Ok((name_of(sql, found.n())?, found))).collect()
}

/// Whether some room has a message with this id that is not deleted.
pub(crate) fn is_there(sql: &Connection, message_id: &str) -> Result<bool> {
    let there = all(sql, "SELECT 1 FROM messages WHERE id = ?1 LIMIT 1", &[&Id(message_id)], |_| Ok(()))?;
    Ok(!there.is_empty())
}

/// The message with this id in a room, also a deleted one.
pub(crate) fn find_in(sql: &Connection, room: Span, message_id: &str) -> Result<Option<Found>> {
    let which = params![Id(message_id), room.from, room.to];
    let there = message!("INDEXED BY message_ids WHERE id = ?1 AND n BETWEEN ?2 AND ?3 LIMIT 1");
    if let Some(message) = all(sql, there, which, stored)?.pop() {
        return Ok(Some(Found::There(message)));
    }
    Ok(all(sql, line!("WHERE id = ?1 AND n BETWEEN ?2 AND ?3 LIMIT 1"), which, deleted)?.pop().map(Found::Deleted))
}

/// As much of a span as a caller takes, and whether there is more. A message of which `read`
/// makes nothing takes no place. They are read one after the other, so large ones are not all
/// in memory first.
fn part<T>(
    sql: &Connection,
    text: &str,
    span: Span,
    most: Most,
    mut read: impl FnMut(Stored) -> Option<T>,
) -> Result<(Vec<T>, bool)> {
    let (mut found, mut bytes, mut more) = (Vec::new(), 0, false);
    walk(sql, text, params![span.from, span.to], stored, |message| {
        let weight = message.weight();
        let Some(message) = read(message) else { return Ok(true) };
        bytes += weight;
        // One more than is taken says that there are more.
        more = found.len() == most.messages || (bytes > most.bytes && !found.is_empty());
        if !more {
            found.push(message);
        }
        Ok(!more)
    })?;
    Ok((found, more))
}

/// Messages of a span in the order in which they were saved, the newest first when
/// `down`.
pub(crate) fn page<T>(
    sql: &Connection,
    span: Span,
    down: bool,
    most: Most,
    read: impl FnMut(Stored) -> Option<T>,
) -> Result<(Vec<T>, bool)> {
    let text = if down {
        message!("WHERE n BETWEEN ?1 AND ?2 ORDER BY n DESC")
    } else {
        message!("WHERE n BETWEEN ?1 AND ?2 ORDER BY n")
    };
    part(sql, text, span, most, read)
}

/// Where a search ends before it has looked at the whole span.
pub(crate) struct Until {
    pub most: Most,
    pub over: Instant,
    /// At a message from before this moment the span ends.
    pub since: i64,
}

/// Look through a span from its newest message down. `may` sees the author and the text of
/// each message; only of those it takes the rest is read, and `read` makes something of it or
/// does not. With what was found comes the number of the last message that was looked at, when
/// there are others below it. At least one is looked at.
pub(crate) fn search<T>(
    sql: &Connection,
    span: Span,
    until: Until,
    may: impl Fn(u64, &str) -> bool,
    mut read: impl FnMut(Stored) -> Option<T>,
) -> Result<(Vec<T>, Option<i64>)> {
    let Until { most, over, since } = until;
    let look = |row: &Row<'_>| -> rusqlite::Result<(i64, i64, Option<Stored>)> {
        let body = row.get_ref(6)?.as_bytes_or_null()?.unwrap_or_default();
        let taken = may(row.get::<_, i64>(2)? as u64, &String::from_utf8_lossy(body));
        Ok((row.get(0)?, row.get(3)?, taken.then(|| stored(row)).transpose()?))
    };
    let (mut found, mut bytes, mut looked, mut last, mut stopped) = (Vec::new(), 0, 0u32, 0, None);
    let text = message!("WHERE n BETWEEN ?1 AND ?2 ORDER BY n DESC");
    walk(sql, text, params![span.from, span.to], look, |(n, created, message)| {
        if created < since {
            return Ok(false);
        }
        let full = found.len() >= most.messages || bytes >= most.bytes;
        if looked > 0 && (full || (looked % 64 == 0 && Instant::now() >= over)) {
            stopped = Some(last);
            return Ok(false);
        }
        (looked, last) = (looked + 1, n);
        if let Some(message) = message {
            let weight = message.weight();
            if let Some(message) = read(message) {
                bytes += weight;
                found.push(message);
            }
        }
        Ok(true)
    })?;
    Ok((found, stopped))
}

/// The pinned messages of a room, the newest first.
pub(crate) fn pinned<T>(
    sql: &Connection,
    room: Span,
    most: Most,
    read: impl FnMut(Stored) -> Option<T>,
) -> Result<(Vec<T>, bool)> {
    let text = message!("INDEXED BY messages_pinned WHERE flags & 2 AND n BETWEEN ?1 AND ?2 ORDER BY n DESC");
    part(sql, text, room, most, read)
}

/// The first messages of a room, without what is in them: the number and the id of each, and
/// when it was made.
pub(crate) fn oldest(sql: &Connection, room: Span, most: usize) -> Result<Vec<(i64, String, i64)>> {
    let text = "SELECT n, id, created FROM messages WHERE n BETWEEN ?1 AND ?2 ORDER BY n LIMIT ?3";
    all(sql, text, params![room.from, room.to, at_most(most)], |row| Ok((row.get(0)?, id(row, 1)?, row.get(2)?)))
}

/// The first messages of a room that were made in this time, both ends included,
/// and not more than `most`. There is no index for it: this reads the room.
pub(crate) fn made_between(sql: &Connection, room: Span, made: (i64, i64), most: usize) -> Result<Vec<Stored>> {
    all(
        sql,
        message!("WHERE n BETWEEN ?1 AND ?2 AND created BETWEEN ?3 AND ?4 ORDER BY n LIMIT ?5"),
        params![room.from, room.to, made.0, made.1, at_most(most)],
        stored,
    )
}

/// Whether the text of any message of a room begins like this. There is no index for it:
/// this reads all of them when there is none.
pub(crate) fn begins_with(sql: &Connection, room: Span, beginning: &str) -> Result<bool> {
    sql.prepare_cached("SELECT EXISTS (SELECT 1 FROM messages WHERE n BETWEEN ?1 AND ?2 AND substr(body, 1, length(?3)) = ?3)")
        .and_then(|mut statement| statement.query_row(params![room.from, room.to, beginning], |row| row.get(0)))
        .map_err(sql_error)
}

/// When the messages of a room were made.
pub(crate) fn made(sql: &Connection, room: Span) -> Result<Vec<i64>> {
    all(sql, "SELECT created FROM messages WHERE n BETWEEN ?1 AND ?2", params![room.from, room.to], |row| row.get(0))
}

/// When the newest message of a room was made. `None`: it has none.
pub(crate) fn newest_made(sql: &Connection, room: Span) -> Result<Option<i64>> {
    sql.prepare_cached("SELECT max(created) FROM messages WHERE n BETWEEN ?1 AND ?2")
        .and_then(|mut statement| statement.query_row([room.from, room.to], |row| row.get(0)))
        .map_err(sql_error)
}

/// A message whose time is over: its room, its id and when it was made.
pub(crate) type Over = (String, String, i64);

macro_rules! over {
    ($and:literal) => {
        concat!(
            "SELECT n, id, created FROM messages INDEXED BY messages_expiring WHERE expires <= ?1 ",
            $and,
            "ORDER BY expires, n LIMIT ?2"
        )
    };
}

/// Messages whose time is over, the longest overdue first and not more than `most`;
/// of one room only, when there is one, and else of none of `not_in`.
pub(crate) fn over(sql: &Connection, room: Option<Span>, not_in: &[Span], now: i64, most: usize) -> Result<Vec<Over>> {
    let read = |row: &Row<'_>| Ok((row.get(0)?, id(row, 1)?, row.get(2)?));
    let found: Vec<(i64, String, i64)> = match room {
        None if !not_in.is_empty() => {
            let mut found = Vec::new();
            walk(sql, over!(""), params![now, -1], read, |message: (i64, String, i64)| {
                if !not_in.iter().any(|room| (room.from..=room.to).contains(&message.0)) {
                    found.push(message);
                }
                Ok(found.len() < most)
            })?;
            found
        }
        None => all(sql, over!(""), params![now, at_most(most)], read)?,
        Some(room) => {
            all(sql, over!("AND n BETWEEN ?3 AND ?4 "), params![now, at_most(most), room.from, room.to], read)?
        }
    };
    found.into_iter().map(|(n, id, created)| Ok((name_of(sql, n)?, id, created))).collect()
}

/// Every message that may name an uploaded file, with its room, until `each`
/// returns `Ok(false)`.
pub(crate) fn may_name_files(
    sql: &Connection,
    mut each: impl FnMut(String, Stored) -> Result<bool>,
) -> Result<()> {
    walk(sql, message!("INDEXED BY messages_naming_files WHERE flags & 4 ORDER BY n"), &[], stored, |message| {
        each(name_of(sql, message.n)?, message)
    })
}

/// Every message with its room: first the ones that are there, in the order of
/// their numbers, and then the lines of the deleted ones.
pub(crate) fn each(sql: &Connection, mut each: impl FnMut(String, Found) -> Result<()>) -> Result<()> {
    walk(sql, message!("ORDER BY n"), &[], stored, |message| {
        each(name_of(sql, message.n)?, Found::There(message)).map(|()| true)
    })?;
    walk(sql, line!(""), &[], deleted, |line| {
        each(name_of(sql, line.n)?, Found::Deleted(line)).map(|()| true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tables() -> Connection {
        crate::store::prepare_sqlite();
        let sql = Connection::open_in_memory().unwrap();
        sql.execute_batch(TABLES).unwrap();
        sql
    }

    fn message(id: &str, body: &str) -> Stored {
        Stored { id: id.into(), author: 7, created: 1_000, body: body.into(), ..Stored::default() }
    }

    fn ids(found: Vec<Stored>) -> Vec<String> {
        found.into_iter().map(|message| message.id).collect()
    }

    fn page_of(sql: &Connection, span: Span, down: bool, messages: usize) -> Vec<String> {
        ids(page(sql, span, down, Most { messages, bytes: usize::MAX }, Some).unwrap().0)
    }

    #[test]
    fn the_usual_id_takes_sixteen_bytes_and_every_id_comes_back() {
        let sql = tables();
        let ids = [
            ("msg_0123456789abcdef0123456789abcdef", "blob", 16),
            // Not in the one form the server writes.
            ("msg_0123456789ABCDEF0123456789abcdef", "text", 36),
            ("msg_0123456789abcdef", "text", 20),
            ("0b9d6c1e-1111-4222-8333-444455556666", "text", 36),
            ("msg_", "text", 4),
            ("é", "text", 2),
        ];
        for (text, kind, length) in ids {
            let n = add(&sql, "room", &message(text, "")).unwrap();
            let stored: (String, i64) = sql
                .query_row("SELECT typeof(id), octet_length(id) FROM messages WHERE n = ?1", [n], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .unwrap();
            assert_eq!(stored, (kind.to_owned(), length), "{text}");
            let found = find(&sql, text).unwrap();
            assert!(matches!(&found[..], [(room, Found::There(there))] if room == "room" && there.id == text), "{found:?}");
        }
    }

    #[test]
    fn a_room_counts_its_messages_and_never_gives_a_number_twice() {
        let sql = tables();
        let send = |room: &str, id: &str| place(add(&sql, room, &message(id, "")).unwrap());
        assert_eq!([send("a", "1"), send("b", "2"), send("a", "3"), send("a", "4"), send("b", "5")], [1, 1, 2, 3, 2]);
        let room = room(&sql, "a").unwrap().unwrap();
        assert_eq!(page_of(&sql, room, false, 9), ["1", "3", "4"]);
        // The last ones go, then all of them, then also the lines.
        let Some(Found::There(last)) = find_in(&sql, room, "4").unwrap() else { panic!() };
        assert_eq!(delete(&sql, Span::of(last.n), 5, 9, 3).unwrap(), 1);
        assert_eq!(send("a", "6"), 4);
        assert_eq!(delete(&sql, room, 5, 9, 3).unwrap(), 3);
        assert_eq!([forget_deleted_by_timer(&sql, 5, 9).unwrap(), forget_deleted_by_timer(&sql, 6, 3).unwrap()], [0, 3]);
        assert_eq!(forget_deleted_by_timer(&sql, 6, 3).unwrap(), 1);
        assert_eq!(send("a", "7"), 5);
        assert_eq!(delete(&sql, room.before(last.n), 5, 9, 3).unwrap(), 0);
    }

    #[test]
    fn a_page_begins_anywhere_and_also_at_a_deleted_message() {
        let sql = tables();
        for n in 0..10 {
            add(&sql, if n % 5 == 4 { "other" } else { "room" }, &message(&format!("{n}"), "")).unwrap();
        }
        let room = room(&sql, "room").unwrap().unwrap();
        let five = find_in(&sql, room, "5").unwrap().unwrap().n();
        for deleted in [false, true] {
            if deleted {
                delete(&sql, Span::of(five), 5, 9, 1).unwrap();
            }
            let at = find_in(&sql, room, "5").unwrap().unwrap();
            assert_eq!((at.n(), matches!(at, Found::Deleted(_))), (five, deleted));
            assert_eq!(page_of(&sql, room.before(five), true, 2), ["3", "2"]);
            assert_eq!(page_of(&sql, room.after(five), false, 9), ["6", "7", "8"]);
        }
        assert_eq!(find_in(&sql, room, "4").unwrap(), None, "it is in another room");
    }

    #[test]
    fn a_page_ends_at_a_number_of_messages_or_of_bytes_and_says_that_there_are_more() {
        let sql = tables();
        for n in 0..6 {
            let mut sent = message(&format!("{n}"), &"a".repeat(700));
            sent.flags = flag::PINNED;
            add(&sql, "room", &sent).unwrap();
        }
        let room = room(&sql, "room").unwrap().unwrap();
        let down = |messages, bytes| {
            let (found, more) = page(&sql, room, true, Most { messages, bytes }, Some).unwrap();
            assert_eq!((found.clone(), more), pinned(&sql, room, Most { messages, bytes }, Some).unwrap());
            (ids(found).concat(), more)
        };
        assert_eq!(down(9, usize::MAX), ("543210".into(), false));
        assert_eq!(down(6, 6_000), ("543210".into(), false), "all of them, to the last byte");
        assert_eq!(down(5, 6_000), ("54321".into(), true));
        assert_eq!(down(9, 5_999), ("54321".into(), true));
        assert_eq!(down(9, 1), ("5".into(), true), "one is always there");
        assert_eq!(down(0, 1), (String::new(), true));
        // One that cannot be read takes no place, and is not one more either.
        let without = |id: &str, messages| {
            let most = Most { messages, bytes: usize::MAX };
            let (found, more) = page(&sql, room, true, most, |message| (message.id != id).then_some(message)).unwrap();
            (ids(found).concat(), more)
        };
        assert_eq!([without("4", 3), without("0", 5)], [("532".into(), true), ("54321".into(), false)]);
        // What is written as more bytes counts as more.
        let weigh = |body: &str, rest: Option<&str>| Stored { rest: rest.map(Into::into), ..message("m", body) }.weight();
        assert_eq!([weigh("ab", None), weigh("a\n", None), weigh("ภ", None), weigh("ab", Some("{}"))], [302, 307, 303, 304]);
    }

    #[test]
    fn a_line_of_a_deleted_message_has_nothing_that_was_written() {
        let sql = tables();
        let mut sent = message("m", "the words");
        (sent.rest, sent.expires, sent.flags) = (Some(r#"{"reply_to":"the answer"}"#.into()), Some(50), 7);
        let n = add(&sql, "room", &sent).unwrap();
        delete(&sql, Span::of(n), 60, 9, 2).unwrap();
        let line = Deleted { n, id: "m".into(), author: 7, created: 1_000, at: 60, seq: 9, reason: 2 };
        assert_eq!(find(&sql, "m").unwrap(), [("room".to_owned(), Found::Deleted(line.clone()))]);
        assert_eq!(over(&sql, None, &[], 100, 9).unwrap(), []);
    }

    /// Messages from an older form come one by one, some of them twice.
    #[test]
    fn what_was_not_made_here_takes_the_place_of_what_is_there() {
        let sql = tables();
        let line = |id: &str, at| Deleted { n: 0, id: id.into(), author: 7, created: 1_000, at, seq: 3, reason: 0 };
        let deleted = |id: &str, at| put(&sql, "room", Found::Deleted(line(id, at))).unwrap();
        let there = |id: &str, body: &str| put(&sql, "room", Found::There(message(id, body))).unwrap();
        there("a", "one");
        deleted("b", 5);
        there("c", "one");
        let found = |id: &str| find(&sql, id).unwrap().pop().unwrap().1;
        assert_eq!(found("b"), Found::Deleted(Deleted { n: found("a").n() + 1, ..line("b", 5) }));
        let places = ["a", "b", "c"].map(|id| place(found(id).n()));
        assert_eq!(places, [1, 2, 3]);
        // Once more, each as something else.
        deleted("a", 6);
        there("b", "back");
        deleted("b", 7);
        there("c", "two");
        assert_eq!(["a", "b", "c"].map(|id| place(found(id).n())), places);
        assert_eq!(found("b"), Found::Deleted(Deleted { n: found("b").n(), ..line("b", 7) }));
        let Found::There(last) = found("c") else { panic!() };
        assert_eq!(last.body, "two");
        assert_eq!(place(add(&sql, "room", &message("d", "")).unwrap()), 4);
    }

    /// An index with a condition is worth nothing when SQLite does not take it.
    #[test]
    fn every_list_has_its_index() {
        let sql = tables();
        for (query, index) in [
            (message!("WHERE id = ?1 LIMIT 2"), "message_ids (id=?)"),
            (message!("WHERE n BETWEEN ?1 AND ?2 ORDER BY n DESC"), "INTEGER PRIMARY KEY (rowid>? AND rowid<?)"),
            (line!("WHERE id = ?1 LIMIT 2"), "PRIMARY KEY (id=?)"),
            (
                message!("INDEXED BY messages_pinned WHERE flags & 2 AND n BETWEEN ?1 AND ?2 ORDER BY n DESC"),
                "messages_pinned (n>? AND n<?)",
            ),
            (over!(""), "messages_expiring (expires<?)"),
            (over!("AND n BETWEEN ?3 AND ?4 "), "messages_expiring (expires<?)"),
        ] {
            let mut plan = sql.prepare(&format!("EXPLAIN QUERY PLAN {query}")).unwrap();
            // The values do not matter here.
            let plan: Vec<String> =
                plan.raw_query().mapped(|row| row.get("detail")).collect::<rusqlite::Result<_>>().unwrap();
            assert!(plan.len() == 1 && plan[0].contains(index), "{query}\n{plan:?}");
        }
    }
}
