//! The thread that writes.
//!
//! Every change goes through here, one after the other, so a projection never
//! meets a half-done one. Changes that are waiting are applied together and
//! saved with one disk wait: under load, a hundred of them cost the disk as
//! much as one.
//!
//! What a caller can rely on:
//!
//! - A change that is answered with `Ok` is on the disk and visible to every
//!   reader (test: `tests::store_flow::an_answered_change_is_there_for_everybody`).
//! - A change that is answered with an error left nothing behind, and does not
//!   disturb the ones that were saved with it (test:
//!   `tests::store_flow::a_failed_change_takes_nothing_with_it`). The one
//!   exception is said in its answer: when the disk fails in the moment of
//!   saving, nobody can know, and nothing more is written until the next start.

use super::repeats::Repeats;
use super::state::{ProjectionState, Undo};
use super::{Shared, MAX_COMMIT_SEQ};
use crate::command::{CommandCommit, CommandOutcome};
use crate::error::{DatabaseFault, Result, WabiError};
use crate::projections::admission;
use crate::projections::handler::DispatchTable;
use std::fs::File;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, oneshot, RwLock};

/// How long changes are gathered before they are saved. While the disk is busy
/// with one group, the next one is waiting already, so this is only reached
/// when more arrive than can be applied.
const LONGEST_GROUP: Duration = Duration::from_millis(10);

/// How long a delete waits for the readers of the write-ahead log. They are
/// done in microseconds; only a backup or a check of the whole file takes
/// longer, and then the log is emptied after it.
const PATIENCE: Duration = Duration::from_millis(100);

/// After it waited in vain, a delete does not wait for this long: every other
/// change waits with it.
const NO_PATIENCE_FOR: Duration = Duration::from_secs(1);

/// With this many pages the write-ahead log is emptied by the writer itself.
/// It gets there only when readers never leave a gap.
const TOO_MANY_PAGES: u64 = 8_000;

/// Work of the engine itself on the tables.
pub(crate) type Work = Box<dyn FnOnce(&ProjectionState) -> Result<()> + Send>;

pub(crate) enum Job {
    Command(CommandCommit, oneshot::Sender<Result<CommandOutcome>>),
    /// Saved like a change, but without a number of its own.
    Run(Work, oneshot::Sender<Result<()>>),
    /// The write-ahead log should not get older (`upkeep`).
    EmptyLog,
}

pub(crate) struct Writer {
    pub state: ProjectionState,
    pub shared: Arc<Shared>,
    pub handlers: Arc<DispatchTable>,
    pub node_id: String,
    /// `true`: this copy of the data must not be written any more.
    pub fence: Arc<RwLock<bool>>,
    /// The thread ends when this is closed and empty.
    pub jobs: mpsc::Receiver<Job>,
    pub repeats: Repeats,
    /// The number of the last change.
    pub newest: u64,
    /// Held until the thread ends: no other server opens the file while the
    /// last change is being saved.
    pub process_lock: Arc<File>,
    /// Since when the write-ahead log could not be emptied.
    pub waited_in_vain: Option<Instant>,
}

/// What somebody waits for. Nobody is answered before the group is saved: also
/// a refusal can come from a change that is not on the disk yet.
struct Answer {
    to: To,
    /// Text was removed; the write-ahead log is emptied first.
    after_emptying: bool,
}

enum To {
    Command(oneshot::Sender<Result<CommandOutcome>>, Result<CommandOutcome>),
    Work(oneshot::Sender<Result<()>>, Result<()>),
}

impl Answer {
    fn send(self) {
        // Whoever asked may be gone. The change stays.
        match self.to {
            To::Command(to, result) => drop(to.send(result)),
            To::Work(to, result) => drop(to.send(result)),
        }
    }

    /// The group was not saved, so nothing of it happened.
    fn send_failure(self, fault: DatabaseFault, why: &str) {
        let failure = WabiError::Database { fault, detail: why.to_owned() };
        match self.to {
            To::Command(to, _) => drop(to.send(Err(failure))),
            To::Work(to, _) => drop(to.send(Err(failure))),
        }
    }
}

impl Writer {
    pub(super) fn run(mut self) {
        while let Some(job) = self.jobs.blocking_recv() {
            self.group(job);
        }
        // Then the file alone holds everything, and a plain copy of it is whole.
        if let Err(error) = self.state.empty_log(Duration::from_secs(1)) {
            tracing::warn!("the write-ahead log stays beside the database file: {error}");
        }
        // SQLite first, then the lock on the folder.
        drop(self.state);
        drop(self.process_lock);
    }

    /// Apply what is waiting, save it, answer.
    fn group(&mut self, first: Job) {
        // Held until everybody is answered: when a fence is up, no change from
        // before it is still on its way.
        let fence = Arc::clone(&self.fence);
        let fenced = fence.blocking_read();
        let before = self.newest;
        let began = Instant::now();
        let mut answers: Vec<Answer> = Vec::new();
        let mut open = false;
        let mut changed = false;
        let mut empty_log = false;
        let mut lost = None;
        let mut next = Some(first);
        while let Some(job) = next.take() {
            match job {
                Job::EmptyLog => empty_log = true,
                Job::Command(command, to) => match self.refusal(*fenced) {
                    Some(refusal) => drop(to.send(Err(refusal))),
                    None => {
                        let (result, after_emptying) = self.command(command, &mut open, &mut lost);
                        changed |= result.is_ok();
                        answers.push(Answer { to: To::Command(to, result), after_emptying });
                    }
                },
                Job::Run(work, to) => match self.refusal(*fenced) {
                    Some(refusal) => drop(to.send(Err(refusal))),
                    None => {
                        let (result, after_emptying) = self.one(&mut open, &mut lost, work);
                        changed |= result.is_ok();
                        answers.push(Answer { to: To::Work(to, result), after_emptying });
                    }
                },
            }
            if lost.is_some() {
                break;
            }
            if began.elapsed() < LONGEST_GROUP {
                next = self.jobs.try_recv().ok();
            }
        }
        if let Some(why) = lost {
            self.failed(before, answers, &why);
        } else if changed {
            crash_point("before_save");
            match self.state.save(self.newest) {
                Ok(()) => {
                    crash_point("after_save");
                    self.saved(answers, empty_log);
                }
                Err(why) => {
                    if !matches!(why, WabiError::Database { fault: DatabaseFault::Full, .. }) {
                        // The answer of the disk is missing, not the data: after the
                        // next start the change may be there. Writing on could cover
                        // it with half of something else.
                        self.shared.halt(format!(
                            "the disk failed while changes were being saved ({why}); start again, and \
                             look at the disk"
                        ));
                    }
                    self.failed(before, answers, &why);
                }
            }
        } else {
            // Nothing to save, so nobody has to wait for the disk.
            if open {
                self.state.give_up();
            }
            self.saved(answers, empty_log);
        }
    }

    /// Why nothing is written now.
    fn refusal(&self, fenced: bool) -> Option<WabiError> {
        if fenced {
            return Some(WabiError::WriterFenced);
        }
        self.shared.halt_reason().map(|why| WabiError::InternalInvariantViolated {
            invariant: format!("the database takes no changes until the next start: {why}"),
        })
    }

    fn command(
        &mut self,
        command: CommandCommit,
        open: &mut bool,
        lost: &mut Option<WabiError>,
    ) -> (Result<CommandOutcome>, bool) {
        let CommandCommit { caller_user_id, command_name, idempotency_key, events, .. } = command;
        let owner = command.room_owner_precondition.as_ref();
        let repeat = idempotency_key.map(|key| Repeats::name(caller_user_id, &key));
        if let Some(commit_seq) = repeat.and_then(|name| self.repeats.find(name)) {
            return (Err(WabiError::IdempotentReplay { commit_seq }), false);
        }
        let commit_seq = self.newest + 1;
        if commit_seq > MAX_COMMIT_SEQ {
            let invariant = "the number of the next change would be above 2^62; nothing was written".into();
            return (Err(WabiError::InternalInvariantViolated { invariant }), false);
        }
        let timestamp_micros =
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_micros() as i64;
        let (result, erased) = self.one(open, lost, |state| {
            admission::check(&command_name, &events, owner, commit_seq, timestamp_micros, state, &self.node_id)?;
            admission::apply(events, commit_seq, state, &self.handlers)
        });
        if result.is_ok() {
            self.newest = commit_seq;
            if let Some(name) = repeat {
                self.repeats.add(name, commit_seq);
            }
        }
        (result.map(|()| CommandOutcome { commit_seq, timestamp_micros }), erased)
    }

    /// One change of the group: all of it, or nothing. The second value says
    /// whether it removed text that the write-ahead log still has. `lost` is
    /// set when SQLite gave up the whole group, and says why.
    fn one(
        &self,
        open: &mut bool,
        lost: &mut Option<WabiError>,
        work: impl FnOnce(&ProjectionState) -> Result<()>,
    ) -> (Result<()>, bool) {
        let began = || -> Result<Undo> {
            if !*open {
                self.state.begin()?;
            }
            self.state.begin_one()
        };
        let undo = match began() {
            Ok(undo) => {
                *open = true;
                undo
            }
            Err(why) => {
                *lost = Some(why);
                return (Ok(()), false);
            }
        };
        let result = catch_unwind(AssertUnwindSafe(|| work(&self.state))).unwrap_or_else(|panic| {
            let said = panic
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| panic.downcast_ref::<&str>().copied())
                .unwrap_or("no reason given");
            tracing::error!("a change stopped in the middle and was taken back: {said}");
            Err(WabiError::InternalInvariantViolated {
                invariant: format!("the change stopped in the middle and was taken back: {said}"),
            })
        });
        match result {
            Ok(()) => match self.state.keep() {
                Ok(erased) => (Ok(()), erased),
                Err(why) => {
                    *lost = Some(why);
                    (Ok(()), false)
                }
            },
            Err(why) => match self.state.undo(undo) {
                Ok(()) => (Err(why), false),
                // SQLite rolled back by itself, as it does when the disk is
                // full. The first error says why.
                Err(_) => {
                    *lost = Some(why);
                    (Ok(()), false)
                }
            },
        }
    }

    fn saved(&mut self, answers: Vec<Answer>, empty_log: bool) {
        self.repeats.keep();
        let (later, now): (Vec<_>, Vec<_>) = answers.into_iter().partition(|answer| answer.after_emptying);
        now.into_iter().for_each(Answer::send);
        let mut pages = self.shared.log_pages();
        let mut hurry = !later.is_empty();
        let in_vain = self.waited_in_vain.is_some_and(|since| since.elapsed() < NO_PATIENCE_FOR);
        if pages > 0 && (hurry || empty_log || (pages > TOO_MANY_PAGES && !in_vain)) {
            match self.state.empty_log(if in_vain { Duration::ZERO } else { PATIENCE }) {
                Ok(true) => {
                    self.shared.log_pages.store(0, std::sync::atomic::Ordering::Relaxed);
                    self.waited_in_vain = None;
                    (pages, hurry) = (0, false);
                }
                Ok(false) => {
                    tracing::debug!("somebody reads from the write-ahead log; it is emptied in a moment");
                    self.waited_in_vain = Some(Instant::now());
                }
                Err(error) => tracing::warn!("the write-ahead log could not be emptied: {error}"),
            }
        }
        later.into_iter().for_each(Answer::send);
        self.shared.upkeep.log_has(pages, hurry);
    }

    /// Nothing of the group happened. The numbers are given again.
    fn failed(&mut self, before: u64, answers: Vec<Answer>, why: &WabiError) {
        self.state.give_up();
        self.repeats.give_up();
        self.newest = before;
        tracing::error!("{} changes could not be saved: {why}", answers.len());
        let fault = match why {
            WabiError::Database { fault, .. } => *fault,
            _ => DatabaseFault::Other,
        };
        let detail = if self.shared.halt_reason().is_some() {
            format!("nobody can say whether this was saved: {why}")
        } else {
            format!("nothing was saved: {why}")
        };
        for answer in answers {
            answer.send_failure(fault, &detail);
        }
    }
}

/// End the process here, as a power cut would, when a test asks for it
/// (feature `test-harness`, `WABIDB_CRASH_AT`). Does nothing in a normal build.
pub fn crash_point(name: &str) {
    #[cfg(feature = "test-harness")]
    if std::env::var("WABIDB_CRASH_AT").is_ok_and(|at| at == name) {
        // The parent can tell this end from any other one by the file.
        if let Ok(dir) = std::env::var("WABIDB_DATA_DIR") {
            let _ = std::fs::write(std::path::Path::new(&dir).join("crash_signal.txt"), name);
        }
        std::process::exit(1);
    }
    #[cfg(not(feature = "test-harness"))]
    let _ = name;
}
