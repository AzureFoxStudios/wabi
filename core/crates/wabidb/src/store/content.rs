//! A number for the content of all tables, to compare two databases.

use super::rows::{self, Table};
use super::schema;
use super::sql_error;
use crate::error::Result;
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

/// It asks SQLite what is in the file and needs to know no table: each goes in
/// by its name, its rows in the order of their keys, and every value with its
/// kind and its length. `about` is left out, but for the number of the last
/// change: it is about the file.
pub(super) fn fingerprint(sql: &Connection) -> Result<ProjectionContentFingerprint> {
    let watermark = schema::read_seq(sql)?;
    let names: Vec<String> = sql
        .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name <> 'about' \
             AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name",
        )
        .and_then(|mut query| query.query_map([], |row| row.get(0))?.collect())
        .map_err(sql_error)?;
    let mut hash = blake3::Hasher::new();
    hash.update(b"wabi/database-content/v2\0");
    hash.update(&watermark.to_le_bytes());
    let (mut nonempty_indexes, mut entries, mut record_bytes) = (0, 0, 0);
    for name in names {
        let (rows, bytes, content) = table_hash(sql, &name).map_err(sql_error)?;
        if rows > 0 {
            nonempty_indexes += 1;
            entries += rows;
            record_bytes += bytes;
            hash.update(&(name.len() as u64).to_le_bytes());
            hash.update(name.as_bytes());
            hash.update(&rows.to_le_bytes());
            hash.update(content.as_bytes());
        }
    }
    Ok(ProjectionContentFingerprint {
        watermark,
        nonempty_indexes,
        entries,
        record_bytes,
        blake3: hash.finalize().to_hex().to_string(),
    })
}

/// The number of rows, the bytes in them, and their hash.
fn table_hash(sql: &Connection, name: &str) -> rusqlite::Result<(u64, u64, blake3::Hash)> {
    let key: Vec<String> = sql
        .prepare("SELECT cid + 1 FROM pragma_table_info(?1) WHERE pk > 0 ORDER BY pk")?
        .query_map([name], |row| row.get::<_, i64>(0))?
        .map(|column| column.map(|column| column.to_string()))
        .collect::<rusqlite::Result<_>>()?;
    // A table without a primary key has its key in the first column
    // (`schema::LONG_ROWS`).
    let key = if key.is_empty() { "1".to_owned() } else { key.join(", ") };
    let mut all = sql.prepare(&format!("SELECT * FROM \"{}\" ORDER BY {key}", name.replace('"', "\"\"")))?;
    let width = all.column_count();
    let mut found = all.query([])?;
    let (mut rows, mut bytes, mut hash) = (0, 0, blake3::Hasher::new());
    let mut value = |kind: u8, value: &[u8]| {
        hash.update(&[kind]);
        hash.update(&(value.len() as u64).to_le_bytes());
        hash.update(value);
        bytes += value.len() as u64;
    };
    while let Some(row) = found.next()? {
        rows += 1;
        for at in 0..width {
            match row.get_ref(at)? {
                ValueRef::Null => value(0, &[]),
                ValueRef::Integer(number) => value(1, &number.to_le_bytes()),
                ValueRef::Real(number) => value(2, &number.to_bits().to_le_bytes()),
                ValueRef::Text(text) => value(3, text),
                ValueRef::Blob(blob) => value(4, blob),
            }
        }
    }
    Ok((rows, bytes, hash.finalize()))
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

#[cfg(test)]
mod tests {
    use crate::store::ProjectionState;

    /// The number for a database that this makes with a few statements.
    fn number(fill: &str) -> String {
        let state = ProjectionState::new();
        state.write(|sql| sql.execute_batch(fill).map_err(super::sql_error)).unwrap();
        state.content_fingerprint().unwrap().blake3
    }

    #[test]
    fn everything_in_every_table_counts_and_nothing_else() {
        const TABLES: &str = "CREATE TABLE plain (a, b, PRIMARY KEY (b, a)) WITHOUT ROWID; CREATE TABLE later (k BLOB UNIQUE, v);";
        let with = |rows: &str| number(&format!("{TABLES}{rows}"));
        let rows = "INSERT INTO plain VALUES (1, 'x'), (2, 'w'); INSERT INTO later VALUES (x'01', 'one'), (x'02', NULL);";
        let whole = with(rows);
        // The order in which rows came, and what SQLite keeps beside them.
        let other_way = "INSERT INTO later VALUES (x'02', NULL), (x'01', 'one'); INSERT INTO plain VALUES (2, 'w'), (1, 'x');";
        assert_eq!(with(other_way), whole);
        assert_eq!(with(&format!("{rows} CREATE INDEX by_v ON later (v); CREATE TABLE empty (a);")), whole);
        assert_eq!(with(&format!("{rows} INSERT INTO about VALUES ('something', 5);")), whole);
        for change in [
            "DELETE FROM later WHERE v IS NULL;",
            "INSERT INTO plain VALUES (3, 'x');",
            "UPDATE later SET v = 'two' WHERE v = 'one';",
            "UPDATE later SET v = '' WHERE v IS NULL;",
            "UPDATE later SET v = CAST(v AS BLOB);",
            "ALTER TABLE later RENAME TO other;",
            "UPDATE about SET value = 7 WHERE name = 'seq';",
            "INSERT INTO channels VALUES (x'01', x'02');",
        ] {
            assert_ne!(with(&format!("{rows}{change}")), whole, "{change}");
        }
    }
}
