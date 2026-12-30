//! The connections that only read.
//!
//! There are never more than a few: reading is short, and every connection
//! costs memory. Whoever finds all of them busy waits for the next one that is
//! given back, so no reader may wait for another one while it holds one
//! (`ProjectionState` reads a page of rows, gives the connection back, and only
//! then hands the rows out).

use super::{lock, Shared};
use crate::error::Result;
use rusqlite::Connection;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// Connections that stay open although nobody needed them for a while.
const KEPT: usize = 1;

pub(super) struct Readers {
    path: PathBuf,
    open_one: fn(&Path) -> Result<Connection>,
    most: usize,
    held: Mutex<Held>,
    freed: Condvar,
    shared: Arc<Shared>,
}

struct Held {
    /// Not in use, with the moment each was last used. The last one in is the
    /// first one out: its pages and statements are still warm, and the others
    /// become free to be closed.
    idle: Vec<(Connection, Instant)>,
    /// All of them, also those in use.
    open: usize,
}

impl Readers {
    /// `open_one` opens a connection to the file: one of `connection`'s two ways
    /// to read.
    pub(super) fn new(path: PathBuf, open_one: fn(&Path) -> Result<Connection>, shared: Arc<Shared>) -> Self {
        let cores = std::thread::available_parallelism().map_or(2, usize::from);
        Self {
            path,
            open_one,
            most: cores.clamp(2, 8),
            held: Mutex::new(Held { idle: Vec::new(), open: 0 }),
            freed: Condvar::new(),
            shared,
        }
    }

    pub(super) fn with<T>(&self, work: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let lease = self.take()?;
        work(lease.sql.as_ref().expect("a lease that was handed out has its connection"))
    }

    fn take(&self) -> Result<Lease<'_>> {
        let mut held = lock(&self.held);
        loop {
            if let Some((sql, _)) = held.idle.pop() {
                return Ok(Lease { from: self, sql: Some(sql) });
            }
            if held.open < self.most {
                held.open += 1;
                drop(held);
                // Without a connection the lease only gives the place back.
                let mut lease = Lease { from: self, sql: None };
                lease.sql = Some((self.open_one)(&self.path)?);
                self.shared.upkeep.reader_opened();
                return Ok(lease);
            }
            held = self.freed.wait(held).unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    /// Close what nobody used for a while, and give its memory back. Returns
    /// whether there may be more to close later.
    pub(super) fn close_unused(&self, after: Duration) -> bool {
        let mut held = lock(&self.held);
        let mut close = Vec::new();
        // The longest unused one is first.
        while held.open > KEPT && held.idle.first().is_some_and(|(_, used)| used.elapsed() >= after) {
            close.push(held.idle.remove(0));
            held.open -= 1;
        }
        let more = held.open > KEPT;
        drop(held);
        drop(close);
        more
    }

    #[cfg(test)]
    pub(super) fn open_now(&self) -> usize {
        lock(&self.held).open
    }
}

/// One connection, given back when this is dropped, also by a panic.
struct Lease<'a> {
    from: &'a Readers,
    sql: Option<Connection>,
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        let mut held = lock(&self.from.held);
        match self.sql.take() {
            Some(sql) => held.idle.push((sql, Instant::now())),
            None => held.open -= 1,
        }
        drop(held);
        self.from.freed.notify_one();
    }
}
