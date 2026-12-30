//! `projections/read-model.sqlite3` of older versions: messages, channels and
//! channel members. Channels and members have the same tables now, so SQLite
//! copies the rows itself. The old file is opened for reading only.

use super::old_messages;
use crate::error::Result;
use crate::store::{at_rest, schema::MAX_COMMIT_SEQ, sql_error};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::path::{Path, PathBuf};

/// The layout and the content the last version with a log wrote. A file with
/// other numbers holds the same rows in another form.
pub(super) const LAYOUT: (i64, i64) = (3, 6);

/// The tables that are the same in the database, with all their columns.
pub(super) const SAME_TABLES: [(&str, &[&str]); 3] = [
    ("channels", &["key", "record"]),
    ("channel_members", &["key", "user_id", "record"]),
    ("channel_membership_versions", &["key", "record"]),
];

/// What is there.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Found {
    Nothing,
    /// Whole, and it holds every change up to this one.
    Usable { newest: u64 },
    /// Not to be used, with the reason. It says that it holds the changes up to
    /// this one; 0 when it does not even say that.
    Unusable { newest: u64, why: String },
}

pub(super) fn path(data_dir: &Path) -> PathBuf {
    data_dir.join("projections").join("read-model.sqlite3")
}

pub(super) fn look(data_dir: &Path) -> Result<Found> {
    let path = path(data_dir);
    if !path.try_exists()? {
        return Ok(Found::Nothing);
    }
    let unusable = |newest, why: String| Ok(Found::Unusable { newest, why });
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI;
    let sql = match Connection::open_with_flags(at_rest(&path)?, flags) {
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
    match layout {
        Ok(Some(LAYOUT)) => {}
        Ok(other) => return unusable(newest, format!("its layout is {other:?}, not {LAYOUT:?}")),
        Err(error) => return unusable(newest, error.to_string()),
    }
    match sql.query_row("PRAGMA quick_check(1)", [], |row| row.get::<_, String>(0)) {
        Ok(found) if found == "ok" => Ok(Found::Usable { newest }),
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

/// Runs `work` in one transaction, with the old file at hand as `old`.
fn with_old<T>(new: &Connection, data_dir: &Path, work: impl FnOnce() -> Result<T>) -> Result<T> {
    let run = |text: &str| new.execute_batch(text).map_err(sql_error);
    new.execute("ATTACH DATABASE ?1 AS old", [at_rest(&path(data_dir))?]).map_err(sql_error)?;
    let result = run("BEGIN").and_then(|()| work());
    let ended = run(if result.is_ok() { "COMMIT" } else { "ROLLBACK" }).and_then(|()| run("DETACH DATABASE old"));
    let found = result?;
    ended.map(|()| found)
}

/// Bring every row into the new database.
pub(super) fn bring_over(new: &Connection, data_dir: &Path) -> Result<()> {
    with_old(new, data_dir, || {
        for (table, columns) in SAME_TABLES {
            let columns = columns.join(", ");
            new.execute_batch(&format!(
                "INSERT INTO main.{table} ({columns}) SELECT {columns} FROM old.{table} ORDER BY key"
            ))
            .map_err(sql_error)?;
        }
        old_messages::bring_over(new, "old.")
    })
}

/// How the tables of a database differ from the ones of the old file. `None`:
/// every message is there and says the same, and every other row is the same to
/// the last byte.
pub(super) fn difference(new: &Connection, data_dir: &Path) -> Result<Option<String>> {
    with_old(new, data_dir, || {
        for (table, columns) in SAME_TABLES {
            let count = |place: &str| {
                new.query_row(&format!("SELECT count(*) FROM {place}.{table}"), [], |row| row.get::<_, i64>(0))
                    .map_err(sql_error)
            };
            let (before, now) = (count("old")?, count("main")?);
            if before != now {
                return Ok(Some(format!("{table} had {before} rows and has {now}")));
            }
            let other: Vec<String> =
                columns.iter().map(|column| format!("new.{column} IS NOT old_row.{column}")).collect();
            let wrong: i64 = new
                .query_row(
                    &format!(
                        "SELECT count(*) FROM old.{table} AS old_row LEFT JOIN main.{table} AS new \
                         ON new.key = old_row.key WHERE {}",
                        other.join(" OR ")
                    ),
                    [],
                    |row| row.get(0),
                )
                .map_err(sql_error)?;
            if wrong != 0 {
                return Ok(Some(format!("{wrong} rows of {table} are not the same")));
            }
        }
        old_messages::difference(new, "old.")
    })
}
