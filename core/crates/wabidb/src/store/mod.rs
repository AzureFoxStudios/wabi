//! The database of a Wabi server: one SQLite file, `wabi.sqlite3`.
//!
//! - **One thread writes** (`writer`). It takes every change that is waiting,
//!   applies them in one transaction and saves them with one disk wait. A
//!   change is answered when it is on the disk, and from then on every read
//!   sees it (test: `tests::store_flow::an_answered_change_is_there_for_everybody`).
//! - **Everybody reads side by side**, on a few read-only connections. Reads
//!   never wait for a change, and a change never waits for reads.
//! - **There is one copy of the data.** No journal beside it, no snapshot, and
//!   nothing is built up at a start: a server with a million messages opens as
//!   fast as an empty one.
//! - **What is deleted is gone.** Freed space is overwritten with zeros
//!   (`secure_delete`), and SQLite's write-ahead log, which still holds the old
//!   pages, is emptied before a delete by hand is answered (test:
//!   `tests::store_flow::deleted_text_is_in_no_file`).
//!
//! The file is not encrypted; it is readable by its owner only (0600).
//!
//! `projections` decides what a change does to the tables. This module only
//! knows tables, keys and rows, and no `rusqlite` type leaves the crate.

mod connection;
mod content;
mod gaps;
pub(crate) mod messages;
mod readers;
mod repeats;
pub(crate) mod rows;
pub(crate) mod schema;
mod state;
mod upkeep;
pub(crate) mod writer;
mod written;

pub(crate) use connection::{
    at_rest, files_beside, log_of, make_new_private, make_new_private_folder, open_to_fill, prepare_sqlite, sql_error,
};
pub(crate) use content::each_row;
pub(crate) use schema::MAX_COMMIT_SEQ;
pub(crate) use state::end_of_prefix;
pub use state::{ProjectionContentFingerprint, ProjectionState};
#[cfg(test)]
pub(crate) use connection::{fill_disk_for_tests, NO_ROOM_FOR_THE_LOG, ON_A_NETWORK_SHARE, ROOM_FOR_PAGES};

use crate::engine::process_lock::ProcessLock;
use crate::error::{DatabaseFault, Result, WabiError};
use crate::projections::handler::DispatchTable;
use crate::storage::fsync::fsync_dir_sync;
use rusqlite::Connection;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::thread::JoinHandle;
use std::time::Duration;
use tokio::sync::mpsc;
use writer::Job;

/// The name of the database file in the engine's folder.
pub const FILE_NAME: &str = "wabi.sqlite3";

pub(crate) fn path_in(data_dir: &Path) -> PathBuf {
    data_dir.join(FILE_NAME)
}

/// A panic while a lock is held leaves nothing half done behind it: SQLite
/// rolls back what was not committed, and the maps are only ever added to.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What both sides of an open database share.
pub(crate) struct Shared {
    /// The tables of the projections that exist for every connection.
    tables: RwLock<std::collections::HashMap<Box<str>, Arc<schema::TableSql>>>,
    /// The number of the last change that is saved.
    applied: tokio::sync::watch::Sender<u64>,
    /// Why nothing is written any more, when something went wrong that a
    /// running server cannot repair by itself.
    halt_reason: Mutex<Option<String>>,
    halted: AtomicBool,
    /// The disk was full when something was to be saved, and nothing has been
    /// saved since.
    disk_full: AtomicBool,
    /// Whether a new account name that only looks like another account's name
    /// is refused. True until something sets it.
    lookalike_names_refused: AtomicBool,
    /// Pages in the write-ahead log after the last change.
    log_pages: AtomicU64,
    upkeep: upkeep::Upkeep,
}

impl Shared {
    fn new(applied: u64) -> Arc<Self> {
        Arc::new(Self {
            tables: RwLock::default(),
            applied: tokio::sync::watch::channel(applied).0,
            halt_reason: Mutex::new(None),
            halted: AtomicBool::new(false),
            disk_full: AtomicBool::new(false),
            lookalike_names_refused: AtomicBool::new(true),
            log_pages: AtomicU64::new(0),
            upkeep: upkeep::Upkeep::default(),
        })
    }

    fn table(&self, name: &str) -> Option<Arc<schema::TableSql>> {
        self.tables.read().unwrap_or_else(|poisoned| poisoned.into_inner()).get(name).cloned()
    }

    /// Pages in the write-ahead log.
    fn log_pages(&self) -> u64 {
        self.log_pages.load(Ordering::Relaxed)
    }

    fn table_names(&self) -> Vec<Box<str>> {
        self.tables.read().unwrap_or_else(|poisoned| poisoned.into_inner()).keys().cloned().collect()
    }

    fn add_tables(&self, added: impl IntoIterator<Item = (Box<str>, Arc<schema::TableSql>)>) {
        self.tables.write().unwrap_or_else(|poisoned| poisoned.into_inner()).extend(added);
    }

    /// Stop writing until the next start, and remember why. The first reason
    /// stays: what follows is only its consequence.
    pub(crate) fn halt(&self, why: impl Into<String>) {
        let mut reason = lock(&self.halt_reason);
        if reason.is_none() {
            let why = why.into();
            tracing::error!("the database takes no more changes until the next start: {why}");
            *reason = Some(why);
            self.halted.store(true, Ordering::Release);
        }
    }

    pub(crate) fn halt_reason(&self) -> Option<String> {
        if !self.halted.load(Ordering::Acquire) {
            return None;
        }
        lock(&self.halt_reason).clone()
    }

    fn note_disk(&self, full: bool) {
        if self.disk_full.swap(full, Ordering::Relaxed) == full {
            return;
        }
        if full {
            tracing::error!("the disk is full: no change is saved until there is room. What was confirmed is not lost");
        } else {
            tracing::warn!("there is room on the disk again: changes are saved");
        }
    }

    /// Hand a result on. When SQLite says that the file itself is damaged, no
    /// change goes into it any more.
    fn watch<T>(&self, result: Result<T>) -> Result<T> {
        if let Err(WabiError::Database { fault: DatabaseFault::Damaged, detail }) = &result {
            self.halt(format!("the database file is damaged ({detail}); it has to come back from a backup"));
        }
        result
    }
}

/// A database that nobody else has yet: the start can still change it.
pub(crate) struct Opened {
    path: PathBuf,
    /// `schema::SCHEMA_VERSION` of the build that wrote it last.
    pub layout: i64,
    pub writer: ProjectionState,
    pub readers: ProjectionState,
    pub shared: Arc<Shared>,
}

/// Open the database in `data_dir`. When there is none, or one without any tables,
/// it becomes a new one, unless `may_begin` says why not. The caller holds the
/// folder's lock.
pub(crate) fn open(data_dir: &Path, may_begin: impl FnOnce() -> Result<()>) -> Result<Opened> {
    open_or_begin(&path_in(data_dir), may_begin)
}

pub(crate) fn open_file(path: &Path) -> Result<Opened> {
    open_or_begin(path, || Ok(()))
}

fn open_or_begin(path: &Path, may_begin: impl FnOnce() -> Result<()>) -> Result<Opened> {
    let mut sql = connection::open_for_writing(path)?;
    let layout = schema::layout(&sql, path)?;
    if layout.is_none() {
        may_begin()?;
    }
    connection::use_write_ahead_log(&sql, path)?;
    if layout.is_none() {
        schema::create(&sql)?;
    }
    // A server that ended in the middle of something left its last changes in
    // the log, and with them rows as they were before.
    let (emptied, full) = match connection::empty_log(&mut sql, Duration::ZERO) {
        Ok(emptied) => (emptied, false),
        // Everything is there and can be read. Changes are refused until there
        // is room.
        Err(WabiError::Database { fault: DatabaseFault::Full, .. }) => (false, true),
        Err(error) => return Err(error),
    };
    let shared = Shared::new(schema::read_seq(&sql)?);
    shared.note_disk(full);
    if !emptied {
        // Somebody reads it, or the disk is full. Then it is tried again and again.
        shared.log_pages.store(1, Ordering::Relaxed);
        shared.upkeep.log_has(1, true);
    }
    shared.add_tables(schema::tables_in(&sql)?);
    let counted = Arc::clone(&shared);
    sql.wal_hook(Some(move |_: &mut _, pages: i32| {
        counted.log_pages.store(pages.max(0) as u64, Ordering::Relaxed);
        Ok(())
    }))
    .map_err(sql_error)?;
    let writer = ProjectionState::writer(sql, Arc::clone(&shared));
    let readers = ProjectionState::readers(path.to_path_buf(), Arc::clone(&shared));
    let layout = layout.unwrap_or(schema::SCHEMA_VERSION);
    Ok(Opened { path: path.to_path_buf(), layout, writer, readers, shared })
}

/// An empty database in a new file, for filling it before anybody else knows
/// it: with the tables of a layout, which the caller names. Until it has synced the
/// file, a power cut leaves nothing of it. `with_undo`: [`ProjectionState::undo`]
/// will be needed.
pub(crate) fn make(path: &Path, with_undo: bool, tables: &str, layout: i64) -> Result<Opened> {
    let sql = connection::open_to_fill(path, with_undo)?;
    schema::create_as(&sql, tables, layout)?;
    let shared = Shared::new(0);
    let writer = ProjectionState::writer(sql, Arc::clone(&shared));
    let readers = ProjectionState::readers(path.to_path_buf(), Arc::clone(&shared));
    Ok(Opened { path: path.to_path_buf(), layout, writer, readers, shared })
}

/// Look into a database that no server has open. A file that is not one of ours,
/// or is still empty, is an error.
pub(crate) fn look_at_rest<T>(path: &Path, look: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    let sql = connection::open_at_rest(path)?;
    if schema::layout(&sql, path)?.is_none() {
        return Err(WabiError::Corrupt {
            location: path.display().to_string(),
            detail: "the database is empty; a start that made it was cut off".into(),
        });
    }
    look(&sql)
}

/// The tables of a file that nobody has open for writing, such as a copy.
pub(crate) fn read_only(path: &Path) -> Result<ProjectionState> {
    let shared = look_at_rest(path, |sql| {
        let shared = Shared::new(schema::read_seq(sql)?);
        shared.add_tables(schema::tables_in(sql)?);
        Ok(shared)
    })?;
    Ok(ProjectionState::of_a_finished_file(path.to_path_buf(), shared))
}

impl Opened {
    /// A change of the start itself: all of it, or nothing. `seq` is the number
    /// of the last change that the tables hold then.
    pub(crate) fn change(&self, seq: u64, work: impl FnOnce(&ProjectionState) -> Result<()>) -> Result<()> {
        self.writer.begin()?;
        let done = work(&self.writer).and_then(|()| self.writer.save(seq, None));
        if done.is_err() {
            self.writer.give_up();
        }
        done
    }

    /// Let everybody in: from here on only the writer's thread changes
    /// something. `newest`: the next change gets the number after this one.
    pub(crate) fn run(
        self,
        handlers: Arc<DispatchTable>,
        node_id: String,
        fence: Arc<tokio::sync::RwLock<bool>>,
        process_lock: ProcessLock,
        newest: u64,
    ) -> Result<Running> {
        let Self { path, writer, readers, shared, .. } = self;
        let time = writer.read(|sql| schema::read_about(sql, schema::LATEST_TIME))?;
        let readers = Arc::new(readers);
        let (jobs, waiting) = mpsc::channel(QUEUE);
        let writer = writer::Writer {
            state: writer,
            shared: Arc::clone(&shared),
            handlers,
            node_id,
            fence,
            jobs: waiting,
            repeats: Default::default(),
            newest,
            latest_time: writer::LatestTime::at_the_start(time, newest),
            process_lock,
            waited_in_vain: None,
            written: written::Written::to(&path),
        };
        let upkeep = {
            let (shared, readers, jobs) = (Arc::clone(&shared), Arc::downgrade(&readers), jobs.downgrade());
            let path = path.clone();
            move || upkeep::Thread { shared: &shared, path, readers, jobs, sql: None, look: None }.run()
        };
        let mut running =
            Running { path, readers, shared, jobs: Mutex::new(Some(jobs)), writing: None, upkeep: None };
        running.upkeep = Some(std::thread::Builder::new().name("wabi-db-upkeep".into()).spawn(upkeep)?);
        running.writing = Some(std::thread::Builder::new().name("wabi-db-write".into()).spawn(move || writer.run())?);
        Ok(running)
    }
}

/// Changes that wait for the writer. Whoever comes after these waits for a
/// place first, or is refused.
const QUEUE: usize = 1024;

/// A database in use.
pub(crate) struct Running {
    path: PathBuf,
    /// What everybody but the writer reads.
    pub readers: Arc<ProjectionState>,
    pub shared: Arc<Shared>,
    /// `None`: closed.
    jobs: Mutex<Option<mpsc::Sender<Job>>>,
    writing: Option<JoinHandle<()>>,
    upkeep: Option<JoinHandle<()>>,
}

impl Running {
    /// The way to the writer. `None`: the database is closed.
    pub(crate) fn jobs(&self) -> Option<mpsc::Sender<Job>> {
        lock(&self.jobs).clone()
    }

    /// Whether the writer still takes changes.
    pub(crate) fn is_writing(&self) -> bool {
        lock(&self.jobs).is_some() && self.writing.as_ref().is_some_and(|thread| !thread.is_finished())
    }

    /// Take no more changes, save the ones that are waiting, and fold the
    /// write-ahead log into the file. Reading still works. Returns when it is
    /// done; the second time it has nothing to do.
    pub(crate) fn close(&self) {
        drop(lock(&self.jobs).take());
        self.shared.upkeep.stop();
        // The threads can only be joined by their owner (`drop`), so this waits
        // for them to end.
        for thread in [&self.upkeep, &self.writing].into_iter().flatten() {
            while !thread.is_finished() {
                std::thread::sleep(Duration::from_micros(200));
            }
        }
    }

    /// Look for old copies of rows now, and not in a minute.
    #[cfg(test)]
    pub(crate) fn look_at_pages_now(&self) {
        self.shared.upkeep.look_now();
    }

    /// Write a copy of the database as it is at this moment to `target`, which
    /// must not exist yet. Reading and writing go on meanwhile. Returns the
    /// number of the last change in the copy.
    pub(crate) fn copy_to(&self, target: &Path) -> Result<u64> {
        self.shared.watch(fill_copy(&self.path, target))?;
        finish_copy(target)
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.close();
        for thread in [self.upkeep.take(), self.writing.take()].into_iter().flatten() {
            let _ = thread.join();
        }
    }
}

/// See [`Running::copy_to`]. The copy is one file, without a write-ahead log and
/// without the space of deleted rows, and on the disk when this returns.
pub(crate) fn copy(path: &Path, target: &Path) -> Result<u64> {
    fill_copy(path, target)?;
    finish_copy(target)
}

fn fill_copy(path: &Path, target: &Path) -> Result<()> {
    connection::make_new_private(target)?;
    from_outside(path, |sql| {
        // Empty again, when this is the second try.
        File::options().write(true).truncate(true).open(target)?;
        sql.prepare("VACUUM INTO ?1")
            .and_then(|mut statement| statement.execute([target.to_str().ok_or_else(|| {
                rusqlite::Error::InvalidPath(target.to_path_buf())
            })?]))
            .map(drop)
            .map_err(sql_error)
    })
}

fn finish_copy(target: &Path) -> Result<u64> {
    let seq = schema::read_seq(&connection::open_for_reading(target)?)?;
    File::options().write(true).open(target)?.sync_all()?;
    if let Some(folder) = target.parent().filter(|folder| !folder.as_os_str().is_empty()) {
        fsync_dir_sync(folder)?;
    }
    Ok(seq)
}

/// Looks at every page and every index.
pub(crate) fn is_sound(sql: &Connection) -> Result<()> {
    let said: String = sql.query_row("PRAGMA integrity_check(1)", [], |row| row.get(0)).map_err(sql_error)?;
    if said == "ok" {
        return Ok(());
    }
    Err(WabiError::Database { fault: DatabaseFault::Damaged, detail: said })
}

/// Runs `work` on a connection of its own that sees one moment of the
/// database, however long it takes and whatever is written meanwhile.
pub(crate) fn at_one_moment<T>(path: &Path, work: impl Fn(&Connection) -> Result<T>) -> Result<T> {
    from_outside(path, |sql| {
        sql.execute_batch("BEGIN").map_err(sql_error)?;
        let result = work(sql);
        let _ = sql.execute_batch("ROLLBACK");
        result
    })
}

/// Runs `look` on a connection of its own, whether a server uses the database or
/// not. One that does always has the write-ahead log beside it. Without that log
/// the file is read as it lies there, such as a copy on a backup disk: the usual
/// kind of connection needs a folder it can write into, and leaves two files in it.
fn from_outside<T>(path: &Path, look: impl Fn(&Connection) -> Result<T>) -> Result<T> {
    let in_use = || connection::log_of(path).symlink_metadata().is_ok();
    // A server that stops takes its log away again, but the file is newer then.
    let file = || path.metadata().ok().map(|file| (file.len(), file.modified().ok()));
    let before = file();
    if !in_use() {
        let found = connection::open_at_rest(path).and_then(|sql| look(&sql));
        if !in_use() && file() == before {
            return found;
        }
        // A server started meanwhile, and can have changed what was being read.
    }
    look(&connection::open_for_reading(path)?)
}
