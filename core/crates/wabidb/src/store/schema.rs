//! The tables, and how a file says which build it belongs to.

use super::{messages, sql_error};
use crate::error::{Result, WabiError};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::Arc;

/// "WABI". Tells a database of ours from any other SQLite file.
const APPLICATION_ID: i64 = 0x5741_4249;

/// The layout of the tables with columns of their own (`PRAGMA user_version`). A
/// build opens files up to its own number and brings older ones up to it; a file
/// of a newer build is refused and not touched.
///
/// 1: messages as the versions with a log had them (`import::layout_one`).
/// 2: each message is one row (`messages`).
/// 3: the tables of 2. But documents that the server had in files beside the database
/// can be in it (`projections::server_notes`), and a version that goes by those files
/// must not open it.
pub(crate) const SCHEMA_VERSION: i64 = 3;

/// The row of `about` that names the root key (`engine::check_root_key`).
pub(crate) const ROOT_KEY_NAME: &str = "root_key";

/// The largest number a change may get. Above it is damage, not a count: SQLite
/// stores the number as a signed 64-bit integer, and it never comes near.
pub(crate) const MAX_COMMIT_SEQ: u64 = 1 << 62;

/// Tables with columns of their own. Every other table belongs to a projection
/// and is made the first time something is stored in it (`create_table`).
///
/// `about`: one row for each thing to know about the file itself.
/// `seq` is the number of the last change; it is written in the same
/// transaction as the change, so it never says more than the tables hold.
///
/// `messages` and what belongs to it: see [`messages::TABLES`].
///
/// `channels`: one row per channel; `record` is `domain::Channel` as JSON.
///
/// `channel_members`: one row per member of a channel. `key` is the
/// length-prefixed channel id followed by the account number (8 bytes,
/// little-endian); `user_id` repeats that number, so that all channels of an
/// account are one lookup.
/// `channel_membership_versions`: the number of the latest change of a
/// channel's members (8 bytes, little-endian).
const TABLES: &str = "
CREATE TABLE about (
    name TEXT PRIMARY KEY,
    value NOT NULL
) WITHOUT ROWID;
CREATE TABLE channels (
    key BLOB PRIMARY KEY,
    record BLOB NOT NULL
) WITHOUT ROWID;
CREATE TABLE channel_members (
    key BLOB PRIMARY KEY,
    user_id INTEGER NOT NULL,
    record BLOB NOT NULL
) WITHOUT ROWID;
CREATE INDEX channel_members_by_user ON channel_members (user_id);
CREATE TABLE channel_membership_versions (
    key BLOB PRIMARY KEY,
    record BLOB NOT NULL
) WITHOUT ROWID;
";

/// The row of `about` with the time of the newest changes
/// (`writer::LatestTime`), in microseconds since 1970.
pub(crate) const LATEST_TIME: &str = "latest_time";

/// Names a projection cannot use for a table of its own.
const OWN_TABLES: [&str; 9] = [
    "about",
    // `domain_modules`
    "module_events",
    "message_rooms",
    "messages",
    "deleted_messages",
    // Layout 1.
    "message_versions",
    "channels",
    "channel_members",
    "channel_membership_versions",
];

/// Tables whose rows are often longer than a few hundred bytes. SQLite keeps
/// the rows of a table without row numbers inside the search tree; long ones
/// make it deep, and every step on the way to a row reads them. These tables
/// get row numbers, and a separate tree with only the keys.
const LONG_ROWS: [&str; 8] = [
    "forum_posts",
    "project_task_history",
    "project_tasks",
    "user_layouts",
    "whiteboard_docs",
    "wiki_pages",
    "wiki_revisions",
    "workspace_records_v1",
];

/// The statements that read a table with a byte key and a byte value, in the
/// order of the keys.
#[derive(Debug)]
pub(crate) struct ReadSql {
    pub get: Box<str>,
    pub count: Box<str>,
    pub up: Box<str>,
    pub up_to: Box<str>,
    pub down: Box<str>,
    pub down_to: Box<str>,
    pub keys: Box<str>,
    pub keys_to: Box<str>,
}

impl ReadSql {
    pub(crate) fn new(table: &str, key: &str, value: &str) -> Self {
        let walk = |rest: &str| {
            format!("SELECT {key}, {value} FROM \"{table}\" WHERE {key} >= ?1{rest}").into_boxed_str()
        };
        let keys = format!("SELECT {key} FROM \"{table}\" WHERE {key} >= ?1");
        Self {
            get: format!("SELECT {value} FROM \"{table}\" WHERE {key} = ?1").into_boxed_str(),
            count: format!("SELECT count(*) FROM \"{table}\"").into_boxed_str(),
            up: walk(&format!(" ORDER BY {key}")),
            up_to: walk(&format!(" AND {key} < ?2 ORDER BY {key}")),
            down: walk(&format!(" ORDER BY {key} DESC")),
            down_to: walk(&format!(" AND {key} < ?2 ORDER BY {key} DESC")),
            keys: format!("{keys} ORDER BY {key}").into_boxed_str(),
            keys_to: format!("{keys} AND {key} < ?2 ORDER BY {key}").into_boxed_str(),
        }
    }
}

/// The statements for one table of a projection.
#[derive(Debug)]
pub(crate) struct TableSql {
    pub create: Box<str>,
    pub put: Box<str>,
    pub remove: Box<str>,
    /// Every row with `?1 <= k` and `k < ?2`.
    pub remove_range: Box<str>,
    /// The first `?3` of them.
    pub remove_first: Box<str>,
    pub read: ReadSql,
}

impl TableSql {
    /// Statements for a table of a projection. `None`: no such table can exist.
    pub(crate) fn new(name: &str) -> Option<Self> {
        let usable = !name.is_empty()
            && name.len() <= 128
            && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
            && !name.to_ascii_lowercase().starts_with("sqlite_")
            && !OWN_TABLES.contains(&name);
        if !usable {
            return None;
        }
        let create = if LONG_ROWS.contains(&name) {
            format!("CREATE TABLE \"{name}\" (k BLOB NOT NULL UNIQUE, v BLOB NOT NULL)")
        } else {
            format!("CREATE TABLE \"{name}\" (k BLOB PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID")
        };
        Some(Self {
            create: create.into_boxed_str(),
            put: format!(
                "INSERT INTO \"{name}\" (k, v) VALUES (?1, ?2) ON CONFLICT (k) DO UPDATE SET v = excluded.v"
            )
            .into_boxed_str(),
            remove: format!("DELETE FROM \"{name}\" WHERE k = ?1").into_boxed_str(),
            remove_range: format!("DELETE FROM \"{name}\" WHERE k >= ?1 AND k < ?2").into_boxed_str(),
            remove_first: format!(
                "DELETE FROM \"{name}\" WHERE k IN (SELECT k FROM \"{name}\" WHERE k >= ?1 AND k < ?2 ORDER BY k LIMIT ?3)"
            )
            .into_boxed_str(),
            read: ReadSql::new(name, "k", "v"),
        })
    }
}

/// The layout of the file. `None`: it is still empty. An error, when it is a file
/// that this build cannot use. Changes nothing.
pub(super) fn layout(sql: &Connection, path: &Path) -> Result<Option<i64>> {
    let number = |pragma: &str| -> Result<i64> {
        sql.query_row(&format!("PRAGMA {pragma}"), [], |row| row.get(0)).map_err(sql_error)
    };
    let (application, version) = (number("application_id")?, number("user_version")?);
    if (application, version) == (0, 0) {
        let tables: i64 = sql
            .query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get(0))
            .map_err(sql_error)?;
        if tables == 0 {
            return Ok(None);
        }
    }
    let refuse = |detail: String| WabiError::Corrupt { location: path.display().to_string(), detail };
    if application != APPLICATION_ID {
        return Err(refuse("this is not a database of Wabi; it was not touched".into()));
    }
    if version > SCHEMA_VERSION {
        return Err(refuse(format!(
            "a newer version of Wabi wrote this database (layout {version}, this version knows up to \
             {SCHEMA_VERSION}). Start that version, or a newer one; nothing was changed"
        )));
    }
    if version < 1 {
        return Err(refuse(format!("unknown layout {version}")));
    }
    Ok(Some(version))
}

/// The layout that a file says it has.
pub(crate) fn layout_of(sql: &Connection) -> Result<i64> {
    sql.query_row("PRAGMA user_version", [], |row| row.get(0)).map_err(sql_error)
}

/// Say that the file has the layout of this build. Its tables have it already.
pub(crate) fn note_layout(sql: &Connection) -> Result<()> {
    sql.pragma_update(None, "user_version", SCHEMA_VERSION).map_err(sql_error)
}

/// Fill a new file. All in one transaction: a start that is cut off leaves an
/// empty file, which the next one fills.
pub(super) fn create(sql: &Connection) -> Result<()> {
    create_as(sql, &[TABLES, messages::TABLES].concat(), SCHEMA_VERSION)
}

/// The same with the tables of a layout.
pub(super) fn create_as(sql: &Connection, tables: &str, layout: i64) -> Result<()> {
    let mark: [u8; 16] = rand::random();
    let fill = || -> rusqlite::Result<()> {
        sql.execute_batch("BEGIN IMMEDIATE")?;
        sql.execute_batch(tables)?;
        write_about(sql, "seq", 0i64)?;
        write_about(sql, "mark", mark.as_slice())?;
        sql.pragma_update(None, "application_id", APPLICATION_ID)?;
        sql.pragma_update(None, "user_version", layout)?;
        sql.execute_batch("COMMIT")
    };
    fill().map_err(|error| {
        if !sql.is_autocommit() {
            let _ = sql.execute_batch("ROLLBACK");
        }
        sql_error(error)
    })
}

pub(crate) fn write_about(sql: &Connection, name: &str, value: impl rusqlite::ToSql) -> rusqlite::Result<()> {
    sql.prepare_cached(
        "INSERT INTO about (name, value) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
    )?
    .execute(params![name, value])
    .map(drop)
}

pub(crate) fn read_about<T: rusqlite::types::FromSql>(sql: &Connection, name: &str) -> Result<Option<T>> {
    sql.prepare_cached("SELECT value FROM about WHERE name = ?1")
        .and_then(|mut statement| statement.query_row(params![name], |row| row.get(0)).optional())
        .map_err(sql_error)
}

/// Something that is different every time: SQLite writes nothing for a row that
/// stays as it is.
pub(crate) fn note_a_try(sql: &Connection) -> Result<()> {
    write_about(sql, "tried", rand::random::<i64>()).map_err(sql_error)
}

pub(super) fn write_seq(sql: &Connection, seq: u64) -> Result<()> {
    write_about(sql, "seq", seq as i64).map_err(sql_error)
}

/// The number of the last change in the file.
pub(crate) fn read_seq(sql: &Connection) -> Result<u64> {
    let seq = read_about::<i64>(sql, "seq")?;
    seq.and_then(|seq| u64::try_from(seq).ok()).filter(|seq| *seq <= MAX_COMMIT_SEQ).ok_or_else(|| {
        WabiError::Corrupt {
            location: "database".into(),
            detail: format!("the number of the last change is {seq:?}; that cannot be"),
        }
    })
}

/// The tables of the projections that are in the file.
pub(super) fn tables_in(sql: &Connection) -> Result<Vec<(Box<str>, Arc<TableSql>)>> {
    let names: Vec<String> = sql
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .and_then(|mut statement| statement.query_map([], |row| row.get(0))?.collect())
        .map_err(sql_error)?;
    Ok(names
        .into_iter()
        .filter_map(|name| Some((name.as_str().into(), Arc::new(TableSql::new(&name)?))))
        .collect())
}
