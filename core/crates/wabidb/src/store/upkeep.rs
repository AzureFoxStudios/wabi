//! Keeps the write-ahead log small and young, beside the writer.
//!
//! A change is saved into the log; this folds the log into the file. It runs
//! on a connection of its own while changes go on. Only the short last step,
//! emptying the log, is done by the writer between two groups. When nothing is
//! written, this thread sleeps.

use super::writer::Job;
use super::{connection, lock, ProjectionState};
use std::path::PathBuf;
use std::sync::{Condvar, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

/// Above this many pages (4 KiB each) the log is folded in right away: reading
/// stays fast, and the log does not grow for nothing.
const MANY_PAGES: u64 = 1_000;

/// The log is emptied at the latest this long after something was written to
/// it. It holds rows as they were before they were changed.
const OLDEST_LOG: Duration = Duration::from_secs(60);

/// After a step that did not work out because somebody reads the whole file.
const AGAIN: Duration = Duration::from_secs(1);

/// Connections that nobody used for this long are closed.
const UNUSED_READER: Duration = Duration::from_secs(60);

/// What the thread waits for.
#[derive(Default)]
pub(crate) struct Upkeep {
    known: Mutex<Known>,
    changed: Condvar,
}

#[derive(Default)]
struct Known {
    /// Pages in the log now, and when it was folded in the last time.
    pages: u64,
    folded: u64,
    /// When the log has to be empty.
    empty_by: Option<Instant>,
    /// When to look for connections that nobody uses.
    look_at_readers: Option<Instant>,
    stop: bool,
}

impl Known {
    fn many_pages(&self) -> bool {
        self.pages > self.folded + MANY_PAGES
    }
}

impl Upkeep {
    /// After every group: how many pages the log has now. `hurry`: it has text
    /// that somebody deleted.
    pub(super) fn log_has(&self, pages: u64, hurry: bool) {
        let mut known = lock(&self.known);
        let before = (known.empty_by, known.many_pages());
        if pages < known.pages {
            known.folded = 0;
        }
        known.pages = pages;
        let latest = Instant::now() + if hurry { AGAIN } else { OLDEST_LOG };
        known.empty_by = match known.empty_by {
            _ if pages == 0 => None,
            Some(by) => Some(by.min(latest)),
            None => Some(latest),
        };
        if before != (known.empty_by, known.many_pages()) {
            self.changed.notify_one();
        }
    }

    /// One more connection was opened for reading.
    pub(super) fn reader_opened(&self) {
        let mut known = lock(&self.known);
        if known.look_at_readers.is_none() {
            known.look_at_readers = Some(Instant::now() + UNUSED_READER);
            self.changed.notify_one();
        }
    }

    pub(super) fn stop(&self) {
        lock(&self.known).stop = true;
        self.changed.notify_one();
    }

    pub(super) fn run(&self, path: PathBuf, readers: Weak<ProjectionState>, jobs: mpsc::WeakSender<Job>) {
        let mut sql = None;
        let mut not_before = Instant::now();
        let mut known = lock(&self.known);
        while !known.stop {
            let now = Instant::now();
            let old = known.empty_by.is_some_and(|by| now >= by);
            let fold = old || known.many_pages();
            if fold && now >= not_before {
                known.folded = known.pages;
                drop(known);
                if sql.is_none() {
                    sql = connection::open_for_upkeep(&path)
                        .inspect_err(|error| tracing::warn!("no connection for the upkeep of the database: {error}"))
                        .ok();
                }
                if let Some(Err(error)) = sql.as_ref().map(connection::fold_log) {
                    tracing::warn!("the write-ahead log could not be folded into the database: {error}");
                }
                if let Some(jobs) = jobs.upgrade().filter(|_| old) {
                    // When the queue is full, this is asked again in a moment.
                    let _ = jobs.try_send(Job::EmptyLog);
                }
                not_before = Instant::now() + AGAIN;
                known = lock(&self.known);
                continue;
            }
            if known.look_at_readers.is_some_and(|at| now >= at) {
                known.look_at_readers = None;
                drop(known);
                let more = readers.upgrade().is_some_and(|side| side.close_unused_readers(UNUSED_READER));
                known = lock(&self.known);
                if more {
                    known.look_at_readers.get_or_insert(now + UNUSED_READER);
                }
                continue;
            }
            let due = [fold.then_some(not_before), known.empty_by.filter(|_| !old), known.look_at_readers];
            known = match due.into_iter().flatten().min() {
                Some(at) => {
                    let wait = at.saturating_duration_since(now);
                    self.changed.wait_timeout(known, wait).unwrap_or_else(|poisoned| poisoned.into_inner()).0
                }
                None => self.changed.wait(known).unwrap_or_else(|poisoned| poisoned.into_inner()),
            };
        }
    }
}
