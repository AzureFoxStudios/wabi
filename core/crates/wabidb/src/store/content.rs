//! A number for the content of all tables, to compare two databases.

use super::rows::{self, Table};
use super::schema;
use super::sql_error;
use crate::error::{Result, WabiError};
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

/// What a database holds, without any of it: how much there is, and a hash of
/// everything in a fixed order. Empty tables count as not there.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionContentFingerprint {
    pub watermark: u64,
    pub nonempty_indexes: u64,
    pub entries: u64,
    pub record_bytes: u64,
    pub blake3: String,
}

/// Counts what goes into the hash, and stops at the caller's limits.
struct Limits {
    entries: u64,
    record_bytes: u64,
    max_entries: u64,
    max_record_bytes: u64,
}

impl Limits {
    fn one_more_row(&mut self) -> Result<()> {
        self.entries += 1;
        if self.entries > self.max_entries { Err(too_much()) } else { Ok(()) }
    }

    fn hash(&mut self, into: &mut blake3::Hasher, bytes: &[u8]) -> Result<()> {
        self.record_bytes = self.record_bytes.saturating_add(bytes.len() as u64);
        if self.record_bytes > self.max_record_bytes {
            return Err(too_much());
        }
        into.update(&(bytes.len() as u64).to_le_bytes());
        into.update(bytes);
        Ok(())
    }
}

fn too_much() -> WabiError {
    WabiError::Validation {
        command: "projection_content_fingerprint".into(),
        reason: "projection content limits exceeded or invalid".into(),
    }
}

/// The order and the framing are those of the builds before `wabi.sqlite3`
/// (`wabi/projection-content/v1`), so that the same content gives the same
/// number there and here.
pub(super) fn fingerprint(
    sql: &Connection,
    max_entries: u64,
    max_record_bytes: u64,
) -> Result<ProjectionContentFingerprint> {
    if max_entries == 0 || max_record_bytes == 0 {
        return Err(too_much());
    }
    let watermark = schema::read_seq(sql)?;
    let mut limits = Limits { entries: 0, record_bytes: 0, max_entries, max_record_bytes };
    let mut hash = blake3::Hasher::new();
    let mut nonempty = 0u64;
    hash.update(b"wabi/projection-content/v1\0");
    hash.update(&watermark.to_le_bytes());
    let mut tables = schema::tables_in(sql)?;
    tables.sort_by(|(left, _), (right, _)| left.cmp(right));
    for (name, table) in &tables {
        let count = rows::number_of_rows(sql, &table.read)?;
        if count == 0 {
            continue;
        }
        nonempty += 1;
        hash.update(&(name.len() as u64).to_le_bytes());
        hash.update(name.as_bytes());
        hash.update(&count.to_le_bytes());
        rows::walk(sql, &table.read, &[], None, false, |key, value| {
            limits.one_more_row()?;
            limits.hash(&mut hash, key)?;
            // Without the record's version header: a row in the oldest format
            // and the same row written again count as equal.
            limits.hash(&mut hash, crate::format::versioned::fingerprint_bytes(value))?;
            Ok(true)
        })?;
    }
    for table in Table::ALL {
        let mut rows = 0u64;
        let mut table_hash = blake3::Hasher::new();
        whole_rows(sql, table, |columns| {
            rows += 1;
            limits.one_more_row()?;
            let (record, others) = columns.split_last().ok_or_else(too_much)?;
            for column in others {
                limits.hash(&mut table_hash, column)?;
            }
            limits.hash(&mut table_hash, crate::format::versioned::fingerprint_bytes(record))
        })?;
        if rows == 0 {
            continue;
        }
        nonempty += 1;
        let name = format!("read_model/{}", table.name());
        hash.update(&(name.len() as u64).to_le_bytes());
        hash.update(name.as_bytes());
        hash.update(&rows.to_le_bytes());
        hash.update(table_hash.finalize().as_bytes());
    }
    Ok(ProjectionContentFingerprint {
        watermark,
        nonempty_indexes: nonempty,
        entries: limits.entries,
        record_bytes: limits.record_bytes,
        blake3: hash.finalize().to_hex().to_string(),
    })
}

/// Every row of every table, with the table's name, the key and the record.
pub(crate) fn each_row(sql: &Connection, mut each: impl FnMut(&str, &[u8], &[u8]) -> Result<()>) -> Result<()> {
    for (name, table) in schema::tables_in(sql)? {
        rows::walk(sql, &table.read, &[], None, false, |key, value| each(&name, key, value).map(|()| true))?;
    }
    for table in Table::ALL {
        rows::walk(sql, table.sql(), &[], None, false, |key, value| each(table.name(), key, value).map(|()| true))?;
    }
    Ok(())
}

/// Every row of `table` in key order with every column that is read somewhere:
/// lookups by id and by author use the others. The record is the last one.
fn whole_rows(sql: &Connection, table: Table, mut each: impl FnMut(&[Vec<u8>]) -> Result<()>) -> Result<()> {
    let text = match table {
        Table::Messages => "SELECT key, channel_id, message_id, author_user_id, record FROM messages ORDER BY key",
        Table::MessageVersions => "SELECT key, channel_id, message_id, 0, record FROM message_versions ORDER BY key",
        Table::Channels => "SELECT key, record FROM channels ORDER BY key",
        Table::ChannelMembers => "SELECT key, user_id, record FROM channel_members ORDER BY key",
        Table::ChannelMembershipVersions => "SELECT key, record FROM channel_membership_versions ORDER BY key",
    };
    let mut statement = sql.prepare_cached(text).map_err(sql_error)?;
    let width = statement.column_count();
    let mut rows = statement.query([]).map_err(sql_error)?;
    while let Some(row) = rows.next().map_err(sql_error)? {
        let columns = (0..width)
            .map(|at| {
                Ok(match row.get_ref(at).map_err(sql_error)? {
                    ValueRef::Integer(number) => number.to_le_bytes().to_vec(),
                    ValueRef::Text(bytes) | ValueRef::Blob(bytes) => bytes.to_vec(),
                    other => {
                        return Err(WabiError::Corrupt {
                            location: table.name().into(),
                            detail: format!("a column holds {:?}", other.data_type()),
                        })
                    }
                })
            })
            .collect::<Result<Vec<_>>>()?;
        each(&columns)?;
    }
    Ok(())
}
