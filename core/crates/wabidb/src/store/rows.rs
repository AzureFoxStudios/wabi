//! Reading and writing rows: the channels and their members, and the steps every
//! table shares. Messages have a module of their own.

use super::schema::ReadSql;
use super::sql_error;
use crate::error::Result;
use rusqlite::{params, Connection, OptionalExtension};
use std::sync::LazyLock;

/// A table with columns of its own (`schema::TABLES`). It still has a byte key
/// and a record, and it is read in the order of its keys like any other.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Table {
    Channels,
    ChannelMembers,
    ChannelMembershipVersions,
}

impl Table {
    pub(crate) const ALL: [Table; 3] =
        [Table::Channels, Table::ChannelMembers, Table::ChannelMembershipVersions];

    pub(crate) fn name(self) -> &'static str {
        match self {
            Table::Channels => "channels",
            Table::ChannelMembers => "channel_members",
            Table::ChannelMembershipVersions => "channel_membership_versions",
        }
    }

    pub(super) fn sql(self) -> &'static ReadSql {
        static SQL: LazyLock<[ReadSql; 3]> =
            LazyLock::new(|| Table::ALL.map(|table| ReadSql::new(table.name(), "key", "record")));
        &SQL[self as usize]
    }
}

/// The value one key has.
pub(super) fn value(sql: &Connection, read: &ReadSql, key: &[u8]) -> Result<Option<Vec<u8>>> {
    sql.prepare_cached(&read.get)
        .and_then(|mut statement| statement.query_row(params![key], |row| row.get(0)).optional())
        .map_err(sql_error)
}

/// The keys with `from <= key` and, when given, `key < to`, in their order. What is stored
/// under them is not read.
pub(super) fn keys(sql: &Connection, read: &ReadSql, from: &[u8], to: Option<&[u8]>) -> Result<Vec<Vec<u8>>> {
    let mut statement = sql.prepare_cached(if to.is_some() { &read.keys_to } else { &read.keys }).map_err(sql_error)?;
    let key = |row: &rusqlite::Row<'_>| row.get(0);
    let found = match to {
        Some(to) => statement.query_map(params![from, to], key),
        None => statement.query_map(params![from], key),
    };
    found.and_then(Iterator::collect).map_err(sql_error)
}

pub(super) fn number_of_rows(sql: &Connection, read: &ReadSql) -> Result<u64> {
    sql.prepare_cached(&read.count)
        .and_then(|mut statement| statement.query_row([], |row| row.get::<_, i64>(0)))
        .map(|rows| rows as u64)
        .map_err(sql_error)
}

/// Rows with `from <= key` and, when given, `key < to`, in the order of their
/// keys (`down`: the highest first), until `each` returns `Ok(false)`.
///
/// `each` runs in the middle of the statement: it must not come back to the
/// tables. Whoever wants that reads with `ProjectionState`.
pub(super) fn walk(
    sql: &Connection,
    read: &ReadSql,
    from: &[u8],
    to: Option<&[u8]>,
    down: bool,
    mut each: impl FnMut(&[u8], &[u8]) -> Result<bool>,
) -> Result<()> {
    let text = match (to.is_some(), down) {
        (false, false) => &read.up,
        (true, false) => &read.up_to,
        (false, true) => &read.down,
        (true, true) => &read.down_to,
    };
    let mut statement = sql.prepare_cached(text).map_err(sql_error)?;
    let mut rows = match to {
        Some(to) => statement.query(params![from, to]),
        None => statement.query(params![from]),
    }
    .map_err(sql_error)?;
    while let Some(row) = rows.next().map_err(sql_error)? {
        let bytes = |column| row.get_ref(column).and_then(|value| Ok(value.as_blob()?)).map_err(sql_error);
        if !each(bytes(0)?, bytes(1)?)? {
            break;
        }
    }
    Ok(())
}

/// The record stored under `key`.
pub(crate) fn get(sql: &Connection, table: Table, key: &[u8]) -> Result<Option<Vec<u8>>> {
    value(sql, table.sql(), key)
}

/// Rows of `table` with `from <= key` and, when given, `key < to`; see `walk`.
pub(crate) fn scan(
    sql: &Connection,
    table: Table,
    from: &[u8],
    to: Option<&[u8]>,
    down: bool,
    each: impl FnMut(&[u8], &[u8]) -> Result<bool>,
) -> Result<()> {
    walk(sql, table.sql(), from, to, down, each)
}

/// Insert or replace a channel.
pub(crate) fn put_channel(sql: &Connection, key: &[u8], record: &[u8]) -> Result<()> {
    put_record(
        sql,
        "INSERT INTO channels (key, record) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET record = excluded.record",
        key,
        record,
    )
}

/// Remove a channel. Returns the number of rows removed.
pub(crate) fn delete_channel(sql: &Connection, key: &[u8]) -> Result<usize> {
    delete(sql, "DELETE FROM channels WHERE key = ?1", params![key])
}

/// Insert or replace a channel member. `user_id` is the account number the
/// key ends with.
pub(crate) fn put_channel_member(sql: &Connection, key: &[u8], user_id: u64, record: &[u8]) -> Result<()> {
    sql.prepare_cached(
        "INSERT INTO channel_members (key, user_id, record) VALUES (?1, ?2, ?3) \
         ON CONFLICT (key) DO UPDATE SET record = excluded.record",
    )
    .and_then(|mut statement| statement.execute(params![key, user_id as i64, record]))
    .map(drop)
    .map_err(sql_error)
}

/// The member rows of one account, in key order, until `each` returns
/// `Ok(false)`.
pub(crate) fn scan_members_of_user(
    sql: &Connection,
    user_id: u64,
    mut each: impl FnMut(&[u8], &[u8]) -> Result<bool>,
) -> Result<()> {
    let mut statement = sql
        .prepare_cached("SELECT key, record FROM channel_members WHERE user_id = ?1 ORDER BY key")
        .map_err(sql_error)?;
    let mut rows = statement.query(params![user_id as i64]).map_err(sql_error)?;
    while let Some(row) = rows.next().map_err(sql_error)? {
        let bytes = |column| row.get_ref(column).and_then(|value| Ok(value.as_blob()?)).map_err(sql_error);
        if !each(bytes(0)?, bytes(1)?)? {
            break;
        }
    }
    Ok(())
}

/// Remove a channel member. Returns the number of rows removed.
pub(crate) fn delete_channel_member(sql: &Connection, key: &[u8]) -> Result<usize> {
    delete(sql, "DELETE FROM channel_members WHERE key = ?1", params![key])
}

/// Remove the first `most` member rows with `from <= key < to`. Returns how many.
pub(crate) fn delete_channel_members(sql: &Connection, from: &[u8], to: &[u8], most: usize) -> Result<usize> {
    delete(
        sql,
        "DELETE FROM channel_members WHERE key IN \
         (SELECT key FROM channel_members WHERE key >= ?1 AND key < ?2 ORDER BY key LIMIT ?3)",
        params![from, to, most as i64],
    )
}

pub(crate) fn delete_membership_version(sql: &Connection, key: &[u8]) -> Result<usize> {
    delete(sql, "DELETE FROM channel_membership_versions WHERE key = ?1", params![key])
}

/// Insert or replace the number of the latest change of a channel's members.
pub(crate) fn put_membership_version(sql: &Connection, key: &[u8], record: &[u8]) -> Result<()> {
    put_record(
        sql,
        "INSERT INTO channel_membership_versions (key, record) VALUES (?1, ?2) \
         ON CONFLICT (key) DO UPDATE SET record = excluded.record",
        key,
        record,
    )
}

fn put_record(sql: &Connection, text: &str, key: &[u8], record: &[u8]) -> Result<()> {
    sql.prepare_cached(text)
        .and_then(|mut statement| statement.execute(params![key, record]))
        .map(drop)
        .map_err(sql_error)
}

fn delete(sql: &Connection, text: &str, which: &[&dyn rusqlite::ToSql]) -> Result<usize> {
    sql.prepare_cached(text).and_then(|mut statement| statement.execute(which)).map_err(sql_error)
}
