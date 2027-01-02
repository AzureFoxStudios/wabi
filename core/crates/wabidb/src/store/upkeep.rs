//! Keeps the write-ahead log small and young, and the file free of old copies of
//! rows, beside the writer.
//!
//! A change is saved into the log; this folds the log into the file. It runs
//! on a connection of its own while changes go on. Only the short last step,
//! emptying the log, is done by the writer between two groups. Some time after a
//! change it looks at the pages that were written, for what `gaps` explains. When
//! nothing is written, this thread sleeps.

use super::writer::Job;
use super::{connection, gaps, lock, ProjectionState, Shared};
use crate::error::{Result, WabiError};
use rusqlite::Connection;
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::{Condvar, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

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

/// When pages that were written are looked at: so long after somebody deleted text,
/// and so long after any other change.
const LOOK_AFTER_DELETE: Duration = Duration::from_secs(60);
const LOOK_AFTER_CHANGE: Duration = Duration::from_secs(60 * 60);

/// So many at once, which takes about a millisecond: whoever wants to empty the
/// log waits for it.
const AT_ONCE: usize = 256;

/// It never takes more than one part in this many of the time. All pages of a
/// gigabyte are done in a quarter of a minute like that.
const LOOK_PART: u32 = if cfg!(test) { 1 } else { 10 };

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
    /// When to look at the pages that were written, and which they are.
    look_at_pages: Option<Instant>,
    written: BTreeSet<u32>,
    /// Nobody knows which, so it is all of them.
    any_page: bool,
    #[cfg(test)]
    looks: u64,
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

    /// After every group that changed something: the pages it wrote. `None`: nobody
    /// knows them. `text_deleted`: one had text that somebody deleted.
    pub(super) fn written(&self, pages: Option<Vec<u32>>, text_deleted: bool) {
        let at = Instant::now() + if text_deleted { LOOK_AFTER_DELETE } else { LOOK_AFTER_CHANGE };
        let mut known = lock(&self.known);
        match pages {
            Some(pages) => known.written.extend(pages),
            None => known.any_page = true,
        }
        if known.look_at_pages.is_none_or(|earlier| at < earlier) {
            known.look_at_pages = Some(at);
            self.changed.notify_one();
        }
    }

    /// Look at them now, and wait until that is over.
    #[cfg(test)]
    pub(super) fn look_now(&self) {
        let looks = {
            let mut known = lock(&self.known);
            known.look_at_pages = Some(Instant::now());
            known.looks
        };
        self.changed.notify_one();
        while lock(&self.known).looks == looks {
            std::thread::sleep(Duration::from_millis(1));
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
}

/// The thread itself.
pub(super) struct Thread<'a> {
    pub shared: &'a Shared,
    pub path: PathBuf,
    pub readers: Weak<ProjectionState>,
    pub jobs: mpsc::WeakSender<Job>,
    /// Opened when it is needed for the first time.
    pub sql: Option<Connection>,
    pub look: Option<Look>,
}

/// Going through pages for old copies of rows.
pub(super) struct Look {
    pages: Box<dyn Iterator<Item = u32>>,
    /// All pages of the file instead.
    all: bool,
    found: usize,
    go_on: Instant,
}

impl Thread<'_> {
    pub(super) fn run(mut self) {
        let upkeep = &self.shared.upkeep;
        // Nobody knows what the last server had not looked at yet.
        upkeep.written(None, true);
        let mut not_before = Instant::now();
        let mut known = lock(&upkeep.known);
        while !known.stop {
            let now = Instant::now();
            let old = known.empty_by.is_some_and(|by| now >= by);
            let fold = old || known.many_pages();
            if fold && now >= not_before {
                known.folded = known.pages;
                drop(known);
                if let Err(error) = self.sql().and_then(|sql| connection::fold_log(sql)) {
                    tracing::warn!("the write-ahead log could not be folded into the database: {error}");
                }
                if let Some(jobs) = self.jobs.upgrade().filter(|_| old) {
                    // When the queue is full, this is asked again in a moment.
                    let _ = jobs.try_send(Job::EmptyLog);
                }
                not_before = Instant::now() + AGAIN;
                known = lock(&upkeep.known);
                continue;
            }
            if known.look_at_readers.is_some_and(|at| now >= at) {
                known.look_at_readers = None;
                drop(known);
                let more = self.readers.upgrade().is_some_and(|side| side.close_unused_readers(UNUSED_READER));
                known = lock(&upkeep.known);
                if more {
                    known.look_at_readers.get_or_insert(now + UNUSED_READER);
                }
                continue;
            }
            if self.look.is_none() && known.look_at_pages.is_some_and(|at| now >= at) {
                known.look_at_pages = None;
                let pages = Box::new(std::mem::take(&mut known.written).into_iter());
                self.look = Some(Look { pages, all: std::mem::take(&mut known.any_page), found: 0, go_on: now });
            }
            if self.look.as_ref().is_some_and(|look| now >= look.go_on) {
                drop(known);
                let some_were_overwritten = self.look_on();
                known = lock(&upkeep.known);
                if some_were_overwritten && known.pages > 0 {
                    // The file itself still has them, until the log is folded in.
                    known.empty_by = Some(now);
                }
                #[cfg(test)]
                if self.look.is_none() {
                    known.looks += 1;
                }
                continue;
            }
            let look_at = self.look.as_ref().map_or(known.look_at_pages, |look| Some(look.go_on));
            let due = [fold.then_some(not_before), known.empty_by.filter(|_| !old), known.look_at_readers, look_at];
            known = match due.into_iter().flatten().min() {
                Some(at) => {
                    let wait = at.saturating_duration_since(now);
                    upkeep.changed.wait_timeout(known, wait).unwrap_or_else(|poisoned| poisoned.into_inner()).0
                }
                None => upkeep.changed.wait(known).unwrap_or_else(|poisoned| poisoned.into_inner()),
            };
        }
    }

    fn sql(&mut self) -> Result<&Connection> {
        if self.sql.is_none() {
            self.sql = Some(connection::open_for_upkeep(&self.path)?);
        }
        Ok(self.sql.as_ref().expect("it was opened"))
    }

    /// The next pages. `true`: that was the end, and some had old copies of rows.
    fn look_on(&mut self) -> bool {
        let began = Instant::now();
        let Some(mut look) = self.look.take() else { return false };
        match self.look_at_some(&mut look) {
            Ok(true) => {
                look.go_on = Instant::now() + began.elapsed() * (LOOK_PART - 1);
                self.look = Some(look);
                return false;
            }
            Ok(false) => {}
            // This copy of the data does not change any more, or it is being
            // closed. The next start looks again.
            Err(WabiError::WriterFenced) => return false,
            Err(error) => {
                tracing::warn!("the pages of the database could not be looked at for old copies of rows: {error}");
                self.shared.upkeep.written(None, false);
            }
        }
        if look.found > 0 {
            tracing::debug!("{} pages had old copies of rows; they are overwritten", look.found);
        }
        look.found > 0
    }

    /// `false`: that were the last ones.
    fn look_at_some(&mut self, look: &mut Look) -> Result<bool> {
        if std::mem::take(&mut look.all) {
            let pages = gaps::pages(self.sql()?)?;
            if pages.is_none() {
                tracing::warn!(
                    "the database has 128 GB or was changed by another program, so old copies of rows that \
                     SQLite leaves in it are not looked for"
                );
            }
            look.pages = Box::new(1..=pages.unwrap_or(0));
        }
        let some: Vec<u32> = look.pages.by_ref().take(AT_ONCE).collect();
        let found = gaps::find(self.sql()?, &some)?;
        look.found += found.len();
        if !found.is_empty() {
            self.write(move |state| state.write(|sql| gaps::clear(sql, &found)))?;
        }
        Ok(some.len() == AT_ONCE)
    }

    /// Let the writer do something, and wait until it is saved.
    fn write(&self, work: impl FnOnce(&ProjectionState) -> Result<()> + Send + 'static) -> Result<()> {
        // Closed is the same to this thread as fenced.
        let (answer, answered) = oneshot::channel();
        let jobs = self.jobs.upgrade().ok_or(WabiError::WriterFenced)?;
        jobs.blocking_send(Job::Run(Box::new(work), answer)).map_err(|_| WabiError::WriterFenced)?;
        // The writer ends when nobody can send any more.
        drop(jobs);
        answered.blocking_recv().map_err(|_| WabiError::WriterFenced)?
    }
}
