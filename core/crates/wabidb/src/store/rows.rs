//! Reading and writing rows: the tables with columns of their own, and the
//! steps every table shares.

use super::schema::ReadSql;
use super::sql_error;
use crate::error::Result;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::BTreeSet;
use std::sync::LazyLock;

/// A table with columns of its own (`schema::TABLES`). It still has a byte key
/// and a record, and it is read in the order of its keys like any other.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Table {
    Messages,
    MessageVersions,
    Channels,
    ChannelMembers,
    ChannelMembershipVersions,
}

impl Table {
    pub(crate) const ALL: [Table; 5] = [
        Table::Messages,
        Table::MessageVersions,
        Table::Channels,
        Table::ChannelMembers,
        Table::ChannelMembershipVersions,
    ];

    pub(crate) fn name(self) -> &'static str {
        match self {
            Table::Messages => "messages",
            Table::MessageVersions => "message_versions",
            Table::Channels => "channels",
            Table::ChannelMembers => "channel_members",
            Table::ChannelMembershipVersions => "channel_membership_versions",
        }
    }

    pub(super) fn sql(self) -> &'static ReadSql {
        static SQL: LazyLock<[ReadSql; 5]> =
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

#[cfg(test)]
pub(crate) fn count(sql: &Connection, table: Table) -> Result<u64> {
    number_of_rows(sql, table.sql())
}

/// Insert or replace the latest version of a message.
pub(crate) fn put_message(
    sql: &Connection,
    key: &[u8],
    channel_id: &str,
    message_id: &str,
    author_user_id: u64,
    record: &[u8],
) -> Result<()> {
    sql.prepare_cached(
        "INSERT INTO messages (key, channel_id, message_id, author_user_id, record) VALUES (?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT (key) DO UPDATE SET author_user_id = excluded.author_user_id, record = excluded.record",
    )
    .and_then(|mut statement| {
        statement.execute(params![key, channel_id, message_id, author_user_id as i64, record])
    })
    .map(drop)
    .map_err(sql_error)
}

/// Insert or replace one version of a message.
pub(crate) fn put_version(
    sql: &Connection,
    key: &[u8],
    channel_id: &str,
    message_id: &str,
    record: &[u8],
) -> Result<()> {
    sql.prepare_cached(
        "INSERT INTO message_versions (key, channel_id, message_id, record) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT (key) DO UPDATE SET record = excluded.record",
    )
    .and_then(|mut statement| statement.execute(params![key, channel_id, message_id, record]))
    .map(drop)
    .map_err(sql_error)
}

/// Up to two latest rows with this message id, as (channel id, record), so
/// the caller can refuse an id that very old rooms share.
pub(crate) fn messages_by_id(sql: &Connection, message_id: &str) -> Result<Vec<(String, Vec<u8>)>> {
    sql.prepare_cached("SELECT channel_id, record FROM messages WHERE message_id = ?1 LIMIT 2")
        .and_then(|mut statement| {
            statement
                .query_map(params![message_id], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect()
        })
        .map_err(sql_error)
}

/// Latest rows of one author, shortest message id first, then in byte order.
pub(crate) fn messages_by_author(
    sql: &Connection,
    author_user_id: u64,
    mut each: impl FnMut(&[u8], &[u8]),
) -> Result<()> {
    (|| -> rusqlite::Result<()> {
        let mut statement = sql.prepare_cached(
            "SELECT key, record FROM messages WHERE author_user_id = ?1 \
             ORDER BY length(CAST(message_id AS BLOB)), CAST(message_id AS BLOB), key",
        )?;
        let mut rows = statement.query(params![author_user_id as i64])?;
        while let Some(row) = rows.next()? {
            each(row.get_ref(0)?.as_blob()?, row.get_ref(1)?.as_blob()?);
        }
        Ok(())
    })()
    .map_err(sql_error)
}

/// Remove every stored version of one message. Returns the number removed.
pub(crate) fn delete_versions(sql: &Connection, channel_id: &str, message_id: &str) -> Result<usize> {
    delete(
        sql,
        "DELETE FROM message_versions WHERE channel_id = ?1 AND message_id = ?2",
        params![channel_id, message_id],
    )
}

/// The keys of those versions of a message that say the same as its own row.
pub(crate) fn versions_as_stored(
    sql: &Connection,
    key: &[u8],
    channel_id: &str,
    message_id: &str,
) -> Result<Vec<Vec<u8>>> {
    sql.prepare_cached(
        "SELECT version.key FROM messages AS message JOIN message_versions AS version ON version.record = message.record \
         WHERE message.key = ?1 AND version.channel_id = ?2 AND version.message_id = ?3",
    )
    .and_then(|mut statement| statement.query_map(params![key, channel_id, message_id], |row| row.get(0))?.collect())
    .map_err(sql_error)
}

/// The channel and the id of every message with more than one version.
pub(crate) fn messages_with_versions(sql: &Connection) -> Result<BTreeSet<(String, String)>> {
    sql.prepare("SELECT channel_id, message_id FROM message_versions GROUP BY channel_id, message_id HAVING count(*) > 1")
        .and_then(|mut statement| statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect())
        .map_err(sql_error)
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
