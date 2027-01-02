//! Reading and writing the rows of layout 1 that have columns of their own.

use crate::error::Result;
use crate::store::rows::{number_of_rows, value, walk};
use crate::store::{schema::ReadSql, sql_error};
use rusqlite::{params, Connection};
use std::collections::BTreeSet;
use std::sync::LazyLock;

/// A table with a byte key and a record, read in the order of its keys.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::import) enum Table {
    Messages,
    MessageVersions,
    Channels,
    ChannelMembers,
    ChannelMembershipVersions,
}

impl Table {
    const ALL: [Table; 5] = [
        Table::Messages,
        Table::MessageVersions,
        Table::Channels,
        Table::ChannelMembers,
        Table::ChannelMembershipVersions,
    ];

    pub(in crate::import) fn name(self) -> &'static str {
        match self {
            Table::Messages => "messages",
            Table::MessageVersions => "message_versions",
            Table::Channels => "channels",
            Table::ChannelMembers => "channel_members",
            Table::ChannelMembershipVersions => "channel_membership_versions",
        }
    }

    fn sql(self) -> &'static ReadSql {
        static SQL: LazyLock<[ReadSql; 5]> =
            LazyLock::new(|| Table::ALL.map(|table| ReadSql::new(table.name(), "key", "record")));
        &SQL[self as usize]
    }
}

/// The record stored under `key`.
pub(in crate::import) fn get(sql: &Connection, table: Table, key: &[u8]) -> Result<Option<Vec<u8>>> {
    value(sql, table.sql(), key)
}

/// Rows of `table` with `from <= key` and, when given, `key < to`; see `store::rows::walk`.
pub(in crate::import) fn scan(
    sql: &Connection,
    table: Table,
    from: &[u8],
    to: Option<&[u8]>,
    down: bool,
    each: impl FnMut(&[u8], &[u8]) -> Result<bool>,
) -> Result<()> {
    walk(sql, table.sql(), from, to, down, each)
}

pub(in crate::import) fn count(sql: &Connection, table: Table) -> Result<u64> {
    number_of_rows(sql, table.sql())
}

/// Insert or replace the latest version of a message.
pub(super) fn put_message(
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
pub(super) fn put_version(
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

/// Remove every stored version of one message. Returns the number removed.
pub(super) fn delete_versions(sql: &Connection, channel_id: &str, message_id: &str) -> Result<usize> {
    sql.prepare_cached("DELETE FROM message_versions WHERE channel_id = ?1 AND message_id = ?2")
        .and_then(|mut statement| statement.execute(params![channel_id, message_id]))
        .map_err(sql_error)
}

/// The keys of those versions of a message that say the same as its own row.
pub(super) fn versions_as_stored(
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
pub(super) fn messages_with_versions(sql: &Connection) -> Result<BTreeSet<(String, String)>> {
    sql.prepare("SELECT channel_id, message_id FROM message_versions GROUP BY channel_id, message_id HAVING count(*) > 1")
        .and_then(|mut statement| statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect())
        .map_err(sql_error)
}
