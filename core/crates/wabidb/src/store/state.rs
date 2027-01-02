//! The tables as the projections and the server see them.

use super::readers::{self, Readers};
use super::rows::{self, Table};
use super::schema::{self, ReadSql, TableSql};
use super::{connection, content, lock, sql_error, Shared};
use crate::error::{Result, WabiError};
use rusqlite::{params, Connection};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub use content::ProjectionContentFingerprint;

/// All tables of a database, seen from one of two sides:
///
/// - The **writer** owns the one connection that changes something. What it
///   reads includes what it wrote and did not save yet, so a projection sees
///   the changes before its own.
/// - **Everybody else** reads what is saved. Writing on this side is an error:
///   what the server wants to change goes through the engine.
///
/// A table exists from the first row that is stored in it. Reading one that
/// does not exist yet finds nothing.
pub struct ProjectionState {
    side: Side,
    shared: Arc<Shared>,
}

enum Side {
    Writer(Mutex<Writing>),
    Readers(Readers),
}

struct Writing {
    sql: Connection,
    /// Tables made since the last save. No other connection has them yet.
    made: Vec<(Box<str>, Arc<TableSql>)>,
    /// Text was removed that must not stay in the write-ahead log either.
    erased: bool,
    /// See [`ProjectionState::note_removed`]: 16 bytes for every row.
    removed: Option<HashSet<[u8; 16]>>,
}

fn number_of(table: &str, key: &[u8]) -> [u8; 16] {
    let mut hash = blake3::Hasher::new();
    hash.update(table.as_bytes()).update(&[0]).update(key);
    let mut number = [0; 16];
    hash.finalize_xof().fill(&mut number);
    number
}

impl std::fmt::Debug for ProjectionState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProjectionState")
            .field("writes", &matches!(self.side, Side::Writer(_)))
            .field("applied_commit_seq", &self.applied_commit_seq())
            .finish_non_exhaustive()
    }
}

/// Rows a scan reads at once. It starts small, because most scans want a few
/// rows, and grows, because the others want all of them.
const FIRST_PAGE: usize = 32;
const LARGEST_PAGE: usize = 512;
const PAGE_BYTES: usize = 1 << 20;

/// Some rows of a table, copied out of the database: whoever gets them may read
/// and write the tables meanwhile.
#[derive(Default)]
struct Page {
    bytes: Vec<u8>,
    /// Where each key ends and where its value ends.
    ends: Vec<(usize, usize)>,
}

impl Page {
    fn rows(&self) -> impl Iterator<Item = (&[u8], &[u8])> {
        let mut start = 0;
        self.ends.iter().map(move |&(key, value)| {
            let row = (&self.bytes[start..key], &self.bytes[key..value]);
            start = value;
            row
        })
    }

    /// The next page of a scan: the rows after the last one that was read.
    fn fill(&mut self, sql: &Connection, read: &ReadSql, scan: &Scan, most: usize) -> Result<()> {
        self.bytes.clear();
        self.ends.clear();
        rows::walk(sql, read, &scan.from, scan.to.as_deref(), scan.down, |key, value| {
            self.bytes.extend_from_slice(key);
            let end_of_key = self.bytes.len();
            self.bytes.extend_from_slice(value);
            self.ends.push((end_of_key, self.bytes.len()));
            Ok(self.ends.len() < most && self.bytes.len() < PAGE_BYTES)
        })
    }
}

/// The keys that are still to be read: `from <= key`, and `key < to`.
struct Scan {
    from: Vec<u8>,
    to: Option<Vec<u8>>,
    down: bool,
}

impl Scan {
    fn of_prefix(prefix: &[u8], down: bool) -> Self {
        Self { from: prefix.to_vec(), to: end_of_prefix(prefix), down }
    }

    fn go_on_after(&mut self, last: &[u8]) {
        if self.down {
            self.to = Some(last.to_vec());
        } else {
            // The smallest key that is larger than `last`.
            self.from.clear();
            self.from.extend_from_slice(last);
            self.from.push(0);
        }
    }
}

fn end_of_rows(prefix: &[u8]) -> Result<Vec<u8>> {
    end_of_prefix(prefix).ok_or_else(|| WabiError::InternalInvariantViolated {
        invariant: format!("no key ends the rows of {prefix:?}"),
    })
}

/// The smallest key above all keys that start with `prefix`. `None`: there is
/// no such key.
pub(crate) fn end_of_prefix(prefix: &[u8]) -> Option<Vec<u8>> {
    let last = prefix.iter().rposition(|byte| *byte != u8::MAX)?;
    let mut end = prefix[..=last].to_vec();
    end[last] += 1;
    Some(end)
}

impl ProjectionState {
    /// Empty tables that live only as long as this value, for a test or a
    /// comparison. Everything written to them is there at once.
    pub fn new() -> Self {
        let sql = connection::open_in_memory();
        schema::create(&sql).expect("SQLite makes the tables in memory");
        Self::writer(sql, Shared::new(0))
    }

    pub(super) fn writer(sql: Connection, shared: Arc<Shared>) -> Self {
        Self { side: Side::Writer(Mutex::new(Writing { sql, made: Vec::new(), erased: false, removed: None })), shared }
    }

    /// How many can read a running server's tables at the same time. The next one waits, so
    /// whatever reads for long must leave some of them to everybody else.
    pub fn most_readers() -> usize {
        readers::most()
    }

    pub(super) fn readers(path: PathBuf, shared: Arc<Shared>) -> Self {
        let readers = Readers::new(path, connection::open_beside_the_writer, Arc::clone(&shared));
        Self { side: Side::Readers(readers), shared }
    }

    /// The tables of a file that nobody has open for writing. It stays as it is.
    pub(super) fn of_a_finished_file(path: PathBuf, shared: Arc<Shared>) -> Self {
        let readers = Readers::new(path, connection::open_at_rest, Arc::clone(&shared));
        Self { side: Side::Readers(readers), shared }
    }

    /// Close connections that nobody used for so long. Returns whether there
    /// may be more to close later.
    pub(super) fn close_unused_readers(&self, after: Duration) -> bool {
        match &self.side {
            Side::Readers(readers) => readers.close_unused(after),
            Side::Writer(_) => false,
        }
    }

    // ---- What is known about the whole ----------------------------------

    /// The number of the last change that is saved. Whoever got an answer to a
    /// change finds it here and in the tables.
    pub fn applied_commit_seq(&self) -> u64 {
        *self.shared.applied.borrow()
    }

    pub fn subscribe_applied(&self) -> tokio::sync::watch::Receiver<u64> {
        self.shared.applied.subscribe()
    }

    /// Whether the database still takes changes.
    pub fn is_healthy(&self) -> bool {
        !self.shared.halted.load(Ordering::Acquire)
    }

    /// Why it does not take changes any more.
    pub fn halt_reason(&self) -> Option<String> {
        self.shared.halt_reason()
    }

    /// Whether the last change could not be saved because the disk is full.
    pub fn disk_is_full(&self) -> bool {
        self.shared.disk_full.load(Ordering::Relaxed)
    }

    /// Whether new account names that only look like another account's
    /// username or handle are refused. True unless set otherwise.
    pub fn lookalike_names_refused(&self) -> bool {
        self.shared.lookalike_names_refused.load(Ordering::Acquire)
    }

    /// Choose whether look-alike account names are refused. Exact copies are
    /// refused either way.
    pub fn set_lookalike_names_refused(&self, refuse: bool) {
        self.shared.lookalike_names_refused.store(refuse, Ordering::Release);
    }

    /// A number for the content of all tables: the same content gives the same
    /// number, whatever the file looks like. No row can be read back from it.
    pub fn content_fingerprint(&self) -> Result<ProjectionContentFingerprint> {
        self.read(|sql| {
            // One moment for all tables. The writer's side is in one already
            // when a change is being applied.
            let own = sql.is_autocommit();
            if own {
                sql.execute_batch("BEGIN").map_err(sql_error)?;
            }
            let result = content::fingerprint(sql);
            if own {
                let _ = sql.execute_batch("ROLLBACK");
            }
            result
        })
    }

    // ---- Rows of a projection's own table --------------------------------

    /// Store a row, or replace the one with the same key.
    pub fn insert(&self, table: &str, key: impl AsRef<[u8]>, value: impl AsRef<[u8]>) -> Result<()> {
        self.write_with(|writing| {
            let table = writing.table_or_new(table, &self.shared)?;
            writing
                .sql
                .prepare_cached(&table.put)
                .and_then(|mut statement| statement.execute(params![key.as_ref(), value.as_ref()]))
                .map(drop)
                .map_err(sql_error)
        })
    }

    /// Remove a row. `false`: there was none.
    pub fn remove(&self, table: &str, key: &[u8]) -> Result<bool> {
        self.write_with(|writing| {
            if let Some(removed) = &mut writing.removed {
                removed.insert(number_of(table, key));
            }
            let Some(table) = writing.table(table, &self.shared) else { return Ok(false) };
            writing
                .sql
                .prepare_cached(&table.remove)
                .and_then(|mut statement| statement.execute(params![key]))
                .map(|rows| rows > 0)
                .map_err(sql_error)
        })
    }

    /// Remove every row whose key starts with `prefix`. Returns how many there
    /// were.
    pub(crate) fn remove_prefix(&self, table: &str, prefix: &[u8]) -> Result<usize> {
        let end = end_of_rows(prefix)?;
        self.write_with(|writing| {
            let Some(table) = writing.table(table, &self.shared) else { return Ok(0) };
            writing
                .sql
                .prepare_cached(&table.remove_range)
                .and_then(|mut statement| statement.execute(params![prefix, end]))
                .map_err(sql_error)
        })
    }

    /// Like [`Self::remove_prefix`], but not more than the first `most` rows.
    pub(crate) fn remove_first(&self, table: &str, prefix: &[u8], most: usize) -> Result<usize> {
        let end = end_of_rows(prefix)?;
        self.write_with(|writing| {
            let Some(table) = writing.table(table, &self.shared) else { return Ok(0) };
            writing
                .sql
                .prepare_cached(&table.remove_first)
                .and_then(|mut statement| statement.execute(params![prefix, end, most as i64]))
                .map_err(sql_error)
        })
    }

    /// [`Self::remove`] for a row with text that must be gone when the change is answered, as
    /// [`Self::erase`] does it. For a row that stays with less in it: erase it, then insert it.
    pub fn erase_row(&self, table: &str, key: &[u8]) -> Result<bool> {
        let removed = self.remove(table, key)?;
        self.erase(|_| Ok(usize::from(removed)))?;
        Ok(removed)
    }

    /// Remove a row of a table with columns of its own. `false`: there was none.
    pub(crate) fn remove_row_of(&self, table: Table, key: &[u8]) -> Result<bool> {
        self.write_with(|writing| {
            if let Some(removed) = &mut writing.removed {
                removed.insert(number_of(table.name(), key));
            }
            rows::delete_row(&writing.sql, table, key).map(|rows| rows > 0)
        })
    }

    /// Note every row that is removed from now on, also when it is not there. Only the move of
    /// the data of an older version needs it.
    pub(crate) fn note_removed(&self) -> Result<()> {
        self.write_with(|writing| {
            writing.removed = Some(HashSet::new());
            Ok(())
        })
    }

    pub(crate) fn was_removed(&self, table: &str, key: &[u8]) -> Result<bool> {
        self.write_with(|writing| {
            Ok(writing.removed.as_ref().is_some_and(|removed| removed.contains(&number_of(table, key))))
        })
    }

    /// The value stored under a key.
    pub fn get(&self, table: &str, key: &[u8]) -> Result<Option<Vec<u8>>> {
        Ok(self.in_table(table, |sql, read| rows::value(sql, read, key))?.flatten())
    }

    /// The keys that start with `prefix`, in their order. Cheap when what is
    /// stored under them is large: it is not read.
    pub fn keys_with_prefix(&self, table: &str, prefix: &[u8]) -> Result<Vec<Vec<u8>>> {
        let to = end_of_prefix(prefix);
        Ok(self.in_table(table, |sql, read| rows::keys(sql, read, prefix, to.as_deref()))?.unwrap_or_default())
    }

    /// The number of rows of a table. SQLite counts them one by one: for a
    /// large table, keep a count instead.
    pub fn index_len(&self, table: &str) -> Result<usize> {
        Ok(self.in_table(table, rows::number_of_rows)?.unwrap_or(0) as usize)
    }

    /// Every row of a table, in the order of the keys.
    ///
    /// This and the other scans read the table in pieces and hold nothing
    /// while `each` runs, so `each` may use the tables. A row that is changed
    /// while a scan goes on is seen as it was or as it is.
    pub fn for_each(&self, table: &str, mut each: impl FnMut(&[u8], &[u8])) -> Result<()> {
        self.scan(table, Scan::of_prefix(&[], false), |key, value| {
            each(key, value);
            Ok(true)
        })
    }

    /// Every row whose key starts with `prefix`, in the order of the keys.
    pub fn prefix_scan(&self, table: &str, prefix: &[u8], mut each: impl FnMut(&[u8], &[u8])) -> Result<()> {
        self.scan(table, Scan::of_prefix(prefix, false), |key, value| {
            each(key, value);
            Ok(true)
        })
    }

    /// The same, until `each` fails.
    pub fn try_prefix_scan(
        &self,
        table: &str,
        prefix: &[u8],
        mut each: impl FnMut(&[u8], &[u8]) -> Result<()>,
    ) -> Result<()> {
        self.scan(table, Scan::of_prefix(prefix, false), |key, value| each(key, value).map(|()| true))
    }

    /// Rows whose key starts with `prefix`, the highest key first, until `each`
    /// returns `false`. "The last fifty" costs fifty rows, however many there
    /// are.
    pub fn prefix_scan_reverse(
        &self,
        table: &str,
        prefix: &[u8],
        mut each: impl FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        self.scan(table, Scan::of_prefix(prefix, true), |key, value| Ok(each(key, value)))
    }

    /// Every row of every projection's own table, with the table's name, until
    /// `each` returns `Ok(false)`.
    pub(crate) fn for_each_index_row(
        &self,
        mut each: impl FnMut(&str, &[u8], &[u8]) -> Result<bool>,
    ) -> Result<()> {
        let mut going = true;
        for name in self.table_names() {
            self.scan(&name, Scan::of_prefix(&[], false), |key, value| {
                going = each(&name, key, value)?;
                Ok(going)
            })?;
            if !going {
                break;
            }
        }
        Ok(())
    }

    /// Every row of a table with columns of its own, until `each` returns
    /// `Ok(false)`. Like the other scans, `each` may use the tables.
    pub(crate) fn for_each_row_of(
        &self,
        table: Table,
        each: impl FnMut(&[u8], &[u8]) -> Result<bool>,
    ) -> Result<()> {
        self.scan_pages(Scan::of_prefix(&[], false), each, |page, scan, most| {
            self.read(|sql| page.fill(sql, table.sql(), scan, most))
        })
    }

    /// Remove every row of a projection's table.
    #[doc(hidden)]
    pub fn clear_table(&self, name: &str) -> Result<()> {
        self.write_with(|writing| match writing.table(name, &self.shared) {
            Some(_) => writing.sql.execute_batch(&format!("DELETE FROM \"{name}\"")).map_err(sql_error),
            None => Ok(()),
        })
    }

    pub(crate) fn table_names(&self) -> Vec<Box<str>> {
        let mut names = self.shared.table_names();
        if let Side::Writer(writing) = &self.side {
            names.extend(lock(writing).made.iter().map(|(name, _)| name.clone()));
        }
        names.sort_unstable();
        names
    }

    fn scan(
        &self,
        table: &str,
        scan: Scan,
        each: impl FnMut(&[u8], &[u8]) -> Result<bool>,
    ) -> Result<()> {
        self.scan_pages(scan, each, |page, scan, most| {
            self.in_table(table, |sql, read| page.fill(sql, read, scan, most)).map(drop)
        })
    }

    fn scan_pages(
        &self,
        mut scan: Scan,
        mut each: impl FnMut(&[u8], &[u8]) -> Result<bool>,
        next: impl Fn(&mut Page, &Scan, usize) -> Result<()>,
    ) -> Result<()> {
        let mut page = Page::default();
        let mut most = FIRST_PAGE;
        loop {
            next(&mut page, &scan, most)?;
            for (key, value) in page.rows() {
                if !each(key, value)? {
                    return Ok(());
                }
            }
            // A page that is not full was the last one.
            if page.ends.len() < most && page.bytes.len() < PAGE_BYTES {
                return Ok(());
            }
            let Some((last, _)) = page.rows().last() else { return Ok(()) };
            scan.go_on_after(last);
            most = (most * 4).min(LARGEST_PAGE);
        }
    }

    // ---- Tables with columns of their own (`rows`) -----------------------

    /// Read with statements of `rows`. `work` must not come back to the tables
    /// through this value: it has the connection.
    pub(crate) fn read<T>(&self, work: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let result = match &self.side {
            Side::Writer(writing) => {
                let _once = Inside::enter();
                work(&lock(writing).sql)
            }
            Side::Readers(readers) => readers.with(|sql| {
                let _once = Inside::enter();
                work(sql)
            }),
        };
        self.shared.watch(result)
    }

    /// Change rows with statements of `rows`; otherwise like [`Self::read`].
    pub(crate) fn write<T>(&self, work: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        self.write_with(|writing| work(&writing.sql))
    }

    /// [`Self::write`] for text that must be gone when the change is answered.
    /// `work` returns how many rows it removed. If there were any, the
    /// write-ahead log is emptied too: it still has the pages as they were.
    pub(crate) fn erase(&self, work: impl FnOnce(&Connection) -> Result<usize>) -> Result<usize> {
        self.write_with(|writing| {
            let removed = work(&writing.sql)?;
            writing.erased |= removed > 0;
            Ok(removed)
        })
    }

    fn write_with<T>(&self, work: impl FnOnce(&mut Writing) -> Result<T>) -> Result<T> {
        let Side::Writer(writing) = &self.side else {
            return Err(WabiError::InternalInvariantViolated {
                invariant: "a change was made past the writer; it goes through the engine".into(),
            });
        };
        let result = {
            let _once = Inside::enter();
            work(&mut lock(writing))
        };
        self.shared.watch(result)
    }

    /// Run `work` with the statements of a table. `None`: it does not exist.
    fn in_table<T>(&self, name: &str, work: impl FnOnce(&Connection, &ReadSql) -> Result<T>) -> Result<Option<T>> {
        let table = match &self.side {
            Side::Writer(writing) => lock(writing).table(name, &self.shared),
            Side::Readers(_) => self.shared.table(name),
        };
        let Some(table) = table else { return Ok(None) };
        self.read(|sql| work(sql, &table.read)).map(Some)
    }

    // ---- For the thread that writes --------------------------------------

    /// Begin a group of changes that are saved together.
    pub(super) fn begin(&self) -> Result<()> {
        self.write(|sql| run(sql, "BEGIN IMMEDIATE"))
    }

    /// Begin one change of the group. Hand the result to [`Self::undo`] if it
    /// fails.
    pub(crate) fn begin_one(&self) -> Result<Undo> {
        self.write_with(|writing| {
            run(&writing.sql, "SAVEPOINT one")?;
            writing.erased = false;
            Ok(Undo { made: writing.made.len() })
        })
    }

    /// The change stays. Returns whether it removed text that must not stay in
    /// the write-ahead log.
    pub(crate) fn keep(&self) -> Result<bool> {
        self.write_with(|writing| {
            run(&writing.sql, "RELEASE one")?;
            Ok(std::mem::take(&mut writing.erased))
        })
    }

    /// Take back one change; the others of the group stay. `Err`: SQLite has
    /// given up the whole group, for example because the disk is full.
    pub(crate) fn undo(&self, one: Undo) -> Result<()> {
        self.write_with(|writing| {
            writing.erased = false;
            writing.made.truncate(one.made);
            run(&writing.sql, "ROLLBACK TO one")?;
            run(&writing.sql, "RELEASE one")
        })
    }

    /// Save the group: on the disk when this returns, and visible to every
    /// reader. `seq` is the number of its last change, `latest_time` see
    /// `writer::LatestTime`.
    pub(super) fn save(&self, seq: u64, latest_time: Option<i64>) -> Result<()> {
        self.write_with(|writing| {
            schema::write_seq(&writing.sql, seq)?;
            if let Some(micros) = latest_time {
                schema::write_about(&writing.sql, schema::LATEST_TIME, micros).map_err(sql_error)?;
            }
            run(&writing.sql, "COMMIT")?;
            // Readers may ask for the new tables only when they are there.
            self.shared.add_tables(writing.made.drain(..));
            Ok(())
        })?;
        self.shared.applied.send_if_modified(|applied| seq > *applied && { *applied = seq; true });
        Ok(())
    }

    /// Give up what was not saved. Does nothing when there is nothing.
    pub(super) fn give_up(&self) {
        let gone = self.write_with(|writing| {
            writing.made.clear();
            writing.erased = false;
            if writing.sql.is_autocommit() { Ok(()) } else { run(&writing.sql, "ROLLBACK") }
        });
        if let Err(error) = gone {
            self.shared.halt(format!("a change that failed could not be taken back: {error}"));
        }
    }

    /// Copy the write-ahead log into the file and empty it. `false`: somebody
    /// still reads from it, so it was not emptied.
    pub(super) fn empty_log(&self, patience: Duration) -> Result<bool> {
        self.write_with(|writing| connection::empty_log(&mut writing.sql, patience))
    }
}

impl Default for ProjectionState {
    fn default() -> Self {
        Self::new()
    }
}

/// Where the group was before one change of it.
#[must_use]
pub(crate) struct Undo {
    made: usize,
}

fn run(sql: &Connection, text: &str) -> Result<()> {
    sql.prepare_cached(text).and_then(|mut statement| statement.execute([])).map(drop).map_err(sql_error)
}

impl Writing {
    fn table(&self, name: &str, shared: &Shared) -> Option<Arc<TableSql>> {
        let made = self.made.iter().find(|(made, _)| **made == *name).map(|(_, table)| Arc::clone(table));
        made.or_else(|| shared.table(name))
    }

    fn table_or_new(&mut self, name: &str, shared: &Shared) -> Result<Arc<TableSql>> {
        if let Some(table) = self.table(name, shared) {
            return Ok(table);
        }
        let table = Arc::new(TableSql::new(name).ok_or_else(|| WabiError::InternalInvariantViolated {
            invariant: format!("a projection cannot have a table with the name {name:?}"),
        })?);
        self.sql.execute_batch(&table.create).map_err(sql_error)?;
        let made = (name.into(), Arc::clone(&table));
        if self.sql.is_autocommit() {
            // Outside a group, as in a test: it is saved already.
            shared.add_tables([made]);
        } else {
            self.made.push(made);
        }
        Ok(table)
    }
}

/// Finds a mistake that would hang the server: work on a connection that comes
/// back to the tables for another one.
struct Inside;

#[cfg(debug_assertions)]
thread_local! {
    static INSIDE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

impl Inside {
    fn enter() -> Self {
        #[cfg(debug_assertions)]
        INSIDE.with(|inside| {
            assert!(!inside.replace(true), "work on a connection came back to the tables");
        });
        Self
    }
}

impl Drop for Inside {
    fn drop(&mut self) {
        #[cfg(debug_assertions)]
        INSIDE.with(|inside| inside.set(false));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_keys_of_a_prefix_are_found_without_their_rows() {
        let state = ProjectionState::new();
        // One table that keeps its rows in the order of the keys, and one for long rows.
        for table in ["friend_edges", "whiteboard_docs"] {
            for key in ["room:1:b", "room:1:a", "room:10:a", "room:2:a"] {
                state.insert(table, key, [7; 10_000]).unwrap();
            }
            assert_eq!(state.keys_with_prefix(table, b"room:1:").unwrap(), [b"room:1:a", b"room:1:b"]);
            assert_eq!(state.keys_with_prefix(table, b"").unwrap().len(), 4);
        }
        assert!(state.keys_with_prefix("not_there", b"room:1:").unwrap().is_empty());
    }
}
