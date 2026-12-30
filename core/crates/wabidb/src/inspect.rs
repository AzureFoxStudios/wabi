//! Looking at a data folder from outside: is it sound, what takes the room, and
//! a copy of it. All of this also works while a server runs on the folder; it
//! only reads. `wabidb-cli` shows it to an operator.

use crate::error::{Result, WabiError};
use crate::store::{self, schema, sql_error};
use rusqlite::Connection;
use std::path::Path;

/// What is in a table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Table {
    pub name: String,
    pub rows: u64,
    /// What it takes in the file, with its indexes.
    pub bytes: u64,
}

/// What a database holds.
#[derive(Clone, Debug)]
pub struct Contents {
    /// The number of the last change.
    pub newest_change: u64,
    /// The largest first.
    pub tables: Vec<Table>,
}

pub fn contents(data_dir: &Path) -> Result<Contents> {
    look(data_dir, |sql| {
        let names: Vec<String> = sql
            .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            .and_then(|mut query| query.query_map([], |row| row.get(0))?.collect())
            .map_err(sql_error)?;
        let mut tables = Vec::with_capacity(names.len());
        for name in names {
            let number = |query: &str, value: &[&dyn rusqlite::ToSql]| -> Result<u64> {
                sql.query_row(query, value, |row| row.get::<_, i64>(0)).map(|number| number as u64).map_err(sql_error)
            };
            let quoted = name.replace('"', "\"\"");
            tables.push(Table {
                rows: number(&format!("SELECT count(*) FROM \"{quoted}\""), &[])?,
                bytes: number(
                    "SELECT coalesce(sum(pgsize), 0) FROM dbstat WHERE aggregate = TRUE \
                     AND name IN (SELECT name FROM sqlite_schema WHERE tbl_name = ?1)",
                    &[&name],
                )?,
                name,
            });
        }
        tables.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
        Ok(Contents { newest_change: schema::read_seq(sql)?, tables })
    })
}

/// What is wrong with the database: every page and every index is looked at.
/// Nothing in the list: it is sound.
pub fn problems(data_dir: &Path) -> Result<Vec<String>> {
    look(data_dir, |sql| {
        sql.prepare("PRAGMA integrity_check")
            .and_then(|mut query| query.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<Vec<String>>>())
            .map(|found| found.into_iter().filter(|line| line != "ok").collect())
            .map_err(sql_error)
    })
}

/// Write the database as it is at this moment to `target`, a new file. Returns
/// the number of the last change in it.
pub fn copy(data_dir: &Path, target: &Path) -> Result<u64> {
    store::copy(&there(data_dir)?, target)
}

fn look<T>(data_dir: &Path, work: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    store::at_one_moment(&there(data_dir)?, work)
}

fn there(data_dir: &Path) -> Result<std::path::PathBuf> {
    let path = store::path_in(data_dir);
    if path.is_file() {
        return Ok(path);
    }
    Err(WabiError::Corrupt {
        location: data_dir.display().to_string(),
        detail: format!("there is no {} in it", store::FILE_NAME),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projections::message_lookup::tests::record;
    use crate::projections::messages::encode_record;
    use crate::tests::{command, event, open};

    #[tokio::test]
    async fn a_running_server_can_be_looked_at_and_copied() {
        let dir = tempfile::tempdir().unwrap();
        let engine = open(dir.path()).await;
        for id in ["m-1", "m-2"] {
            let sent = event("message_created", "ch_a", encode_record(&record("ch_a", id)));
            engine.run_command(command(vec![sent])).await.unwrap();
        }
        assert_eq!(problems(dir.path()).unwrap(), Vec::<String>::new());
        let found = contents(dir.path()).unwrap();
        assert_eq!(found.newest_change, 2);
        let messages = found.tables.iter().find(|table| table.name == "messages").unwrap();
        // The table and its indexes have a page of 4,096 bytes each at least.
        assert!(messages.rows == 2 && messages.bytes >= 2 * 4096, "{messages:?}");
        assert!(found.tables.is_sorted_by_key(|table| std::cmp::Reverse(table.bytes)));

        let copies = tempfile::tempdir().unwrap();
        let target = store::path_in(copies.path());
        assert_eq!(copy(dir.path(), &target).unwrap(), 2);
        assert_eq!(contents(copies.path()).unwrap().newest_change, 2);
        copy(dir.path(), &target).expect_err("it never writes over a file");
    }

    #[test]
    fn a_folder_without_a_database_is_named() {
        let dir = tempfile::tempdir().unwrap();
        let told = contents(dir.path()).unwrap_err().to_string();
        assert!(told.contains("there is no wabi.sqlite3 in it"), "{told}");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0, "looking makes nothing");
    }

    #[tokio::test]
    async fn a_damaged_file_is_told() {
        let dir = tempfile::tempdir().unwrap();
        let engine = open(dir.path()).await;
        for id in 0..200 {
            let sent = event("message_created", "ch_a", encode_record(&record("ch_a", &format!("m-{id}"))));
            engine.run_command(command(vec![sent])).await.unwrap();
        }
        drop(engine);
        let path = store::path_in(dir.path());
        let mut bytes = std::fs::read(&path).unwrap();
        let middle = bytes.len() / 2;
        bytes[middle..middle + 4096].fill(0xa5);
        std::fs::write(&path, bytes).unwrap();
        let found = problems(dir.path());
        assert!(found.as_ref().map_or(true, |found| !found.is_empty()), "{found:?}");
    }
}
