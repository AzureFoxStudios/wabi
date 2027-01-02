//! `projections/read-model.sqlite3` of older versions: messages, channels and
//! channel members. Layout 1 of the database has the same tables, so SQLite copies
//! the rows itself. The old file is opened for reading only.

use super::layout_one::rows::{self, Table};
use crate::error::Result;
use crate::store::{at_rest, prepare_sqlite, schema::MAX_COMMIT_SEQ, sql_error};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::path::{Path, PathBuf};

/// The layout of the last versions with a log, since 12 November 2026.
pub(super) const LAYOUT: i64 = 3;
/// How those versions filled it. The ones before the last one kept every version of a message
/// that was edited, and what a deleted one had said
/// (`MessagesProjection::erase_what_was_replaced`). Everything else is the same. A file with
/// another number holds something else, and its rows come from the log.
pub(super) const GENERATIONS: std::ops::RangeInclusive<i64> = 4..=6;

/// A table, with all its columns.
pub(super) type Columns = (&'static str, &'static [&'static str]);
pub(super) const TABLES: &[Columns] = &[
    ("messages", &["key", "channel_id", "message_id", "author_user_id", "record"]),
    ("message_versions", &["key", "channel_id", "message_id", "record"]),
    ("channels", &["key", "record"]),
    ("channel_members", &["key", "user_id", "record"]),
    ("channel_membership_versions", &["key", "record"]),
];

/// What is there.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Found {
    Nothing,
    /// Whole, and it says that it holds every change up to this one.
    Usable {
        newest: u64,
        /// It also has what was edited out or deleted.
        keeps_replaced: bool,
    },
    /// Not to be used, with the reason. It says that it holds the changes up to
    /// this one; 0 when it does not even say that.
    Unusable { newest: u64, why: String },
}

pub(super) fn path(data_dir: &Path) -> PathBuf {
    data_dir.join("projections").join("read-model.sqlite3")
}

fn open(path: &Path) -> Result<rusqlite::Result<Connection>> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI;
    prepare_sqlite();
    Ok(Connection::open_with_flags(at_rest(path)?, flags))
}

/// Hands every row of a table to `each`: its key and its record.
pub(super) fn each_row(data_dir: &Path, table: Table, mut each: impl FnMut(&[u8], &[u8]) -> Result<()>) -> Result<()> {
    let sql = open(&path(data_dir))?.map_err(sql_error)?;
    rows::scan(&sql, table, &[], None, false, |key, record| each(key, record).map(|()| true))
}

pub(super) fn look(data_dir: &Path) -> Result<Found> {
    let path = path(data_dir);
    if !path.try_exists()? {
        return Ok(Found::Nothing);
    }
    let unusable = |newest, why: String| Ok(Found::Unusable { newest, why });
    let sql = match open(&path)? {
        Ok(sql) => sql,
        Err(error) => return unusable(0, error.to_string()),
    };
    let newest = match newest(&sql) {
        Ok(newest) => newest,
        Err(error) => return unusable(0, error.to_string()),
    };
    if data_dir.join("projections").join("read-model.rebuild").try_exists()? {
        return unusable(newest, "the older version wanted to build it again".into());
    }
    let layout = sql
        .query_row("SELECT schema_version, generation FROM read_model_meta", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional();
    let generation = match layout {
        Ok(Some((LAYOUT, generation))) if GENERATIONS.contains(&generation) => generation,
        Ok(other) => return unusable(newest, format!("its layout is {other:?}, not {LAYOUT} with {GENERATIONS:?}")),
        Err(error) => return unusable(newest, error.to_string()),
    };
    // It compares the rows with the indexes too, which shows most files that were copied
    // while the server wrote to them.
    match sql.query_row("PRAGMA integrity_check(1)", [], |row| row.get::<_, String>(0)) {
        Ok(found) if found == "ok" => Ok(Found::Usable { newest, keeps_replaced: generation < *GENERATIONS.end() }),
        Ok(found) => unusable(newest, found),
        Err(error) => unusable(newest, error.to_string()),
    }
}

/// The last change that all three kinds of rows hold.
fn newest(sql: &Connection) -> rusqlite::Result<u64> {
    let (kinds, lowest): (i64, Option<i64>) = sql.query_row(
        "SELECT count(*), min(seq) FROM applied_commit_seq \
         WHERE projection IN ('messages', 'channels', 'channel_members')",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let lowest = if kinds == 3 { lowest.unwrap_or(0) } else { 0 };
    u64::try_from(lowest)
        .ok()
        .filter(|seq| *seq <= MAX_COMMIT_SEQ)
        .ok_or(rusqlite::Error::IntegralValueOutOfRange(0, lowest))
}

/// Runs `work` with the old file at hand as `old`.
pub(super) fn with_old<T>(new: &Connection, data_dir: &Path, work: impl FnOnce() -> rusqlite::Result<T>) -> Result<T> {
    new.execute("ATTACH DATABASE ?1 AS old", [at_rest(&path(data_dir))?]).map_err(sql_error)?;
    let result = work().map_err(sql_error);
    new.execute_batch("DETACH DATABASE old").map_err(sql_error)?;
    result
}

/// Copy every row into the new database.
pub(super) fn copy(new: &Connection, data_dir: &Path) -> Result<()> {
    with_old(new, data_dir, || {
        for (table, columns) in TABLES {
            let columns = columns.join(", ");
            new.execute_batch(&format!(
                "INSERT INTO main.{table} ({columns}) SELECT {columns} FROM old.{table} ORDER BY key"
            ))?;
        }
        Ok(())
    })
}

/// How the new tables differ from the old ones. `None`: every row is there, and
/// is the same to the last byte.
pub(super) fn difference(new: &Connection, data_dir: &Path) -> Result<Option<String>> {
    with_old(new, data_dir, || tables_differ(new, TABLES))
}

/// The same for these tables, with the old file at hand as `old`.
pub(super) fn tables_differ(new: &Connection, tables: &[Columns]) -> rusqlite::Result<Option<String>> {
    for (table, columns) in tables {
        let count = |place: &str| {
            new.query_row(&format!("SELECT count(*) FROM {place}.{table}"), [], |row| row.get::<_, i64>(0))
        };
        let (before, now) = (count("old")?, count("main")?);
        if before != now {
            return Ok(Some(format!("{table} had {before} rows and has {now}")));
        }
        let other: Vec<String> =
            columns.iter().map(|column| format!("new.{column} IS NOT old_row.{column}")).collect();
        let wrong: i64 = new.query_row(
            &format!(
                "SELECT count(*) FROM old.{table} AS old_row LEFT JOIN main.{table} AS new \
                 ON new.key = old_row.key WHERE {}",
                other.join(" OR ")
            ),
            [],
            |row| row.get(0),
        )?;
        if wrong != 0 {
            return Ok(Some(format!("{wrong} rows of {table} are not the same")));
        }
    }
    Ok(None)
}
