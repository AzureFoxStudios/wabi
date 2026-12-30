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
mod readers;
pub(crate) mod rows;
pub(crate) mod schema;
mod state;
mod upkeep;
pub(crate) mod writer;

pub(crate) use connection::sql_error;
pub(crate) use schema::MAX_COMMIT_SEQ;
pub use state::{ProjectionContentFingerprint, ProjectionState};
#[cfg(test)]
pub(crate) use connection::fill_disk_for_tests;

use crate::error::{DatabaseFault, Result, WabiError};
use rusqlite::Connection;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};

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

    /// Hand a result on. When SQLite says that the file itself is damaged, no
    /// change goes into it any more.
    fn watch<T>(&self, result: Result<T>) -> Result<T> {
        if let Err(WabiError::Database { fault: DatabaseFault::Damaged, detail }) = &result {
            self.halt(format!("the database file is damaged ({detail}); it has to come back from a backup"));
        }
        result
    }
}

/// An open database: the side of the writer and the side of everybody else.
pub(crate) struct Opened {
    pub writer: ProjectionState,
    pub readers: ProjectionState,
    pub shared: Arc<Shared>,
}

/// Open the database in `data_dir`, or make an empty one. The caller holds the
/// folder's lock.
pub(crate) fn open(data_dir: &Path) -> Result<Opened> {
    open_file(&path_in(data_dir))
}

pub(crate) fn open_file(path: &Path) -> Result<Opened> {
    let mut sql = connection::open_for_writing(path)?;
    schema::create_or_check(&sql, path)?;
    let shared = Shared::new(schema::read_seq(&sql)?);
    shared.add_tables(schema::tables_in(&sql)?);
    let counted = Arc::clone(&shared);
    sql.wal_hook(Some(move |_: &mut rusqlite::hooks::Wal<'_>, pages: i32| {
        counted.log_pages.store(pages.max(0) as u64, Ordering::Relaxed);
        Ok(())
    }))
    .map_err(sql_error)?;
    let writer = ProjectionState::writer(sql, Arc::clone(&shared));
    let readers = ProjectionState::readers(path.to_path_buf(), Arc::clone(&shared));
    Ok(Opened { writer, readers, shared })
}

/// Runs `work` on a connection of its own that sees one moment of the
/// database, however long it takes and whatever is written meanwhile.
pub(crate) fn at_one_moment<T>(path: &Path, work: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    let sql = connection::open_for_reading(path)?;
    sql.execute_batch("BEGIN").map_err(sql_error)?;
    let result = work(&sql);
    let _ = sql.execute_batch("ROLLBACK");
    result
}
