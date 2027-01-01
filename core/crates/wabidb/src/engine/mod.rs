//! Opening the data folder, and the one way in for every change.
//!
//! The data is in one SQLite file (`store`). This module has what is around
//! it: the folder and its lock, the root key, the fence that stops all writing
//! to a copy, and the start and the end of the database.

pub(crate) mod handlers;
#[cfg(test)]
mod message_admission_tests;
pub mod node_identity;
#[cfg(test)]
mod node_identity_tests;
pub(crate) mod process_lock;
#[cfg(test)]
mod process_lock_tests;
pub mod wabi_store;
#[cfg(test)]
mod workspace_admission_tests;

use crate::command::{CommandCommit, CommandOutcome, EventToWrite};
use crate::domain_modules::{self, DomainEvent, DomainModule, DomainReader};
use crate::error::{Result, WabiError};
use crate::fingerprint::root_key_name;
pub use crate::import::OlderFiles;
use crate::import;
use crate::projections::{keep_times, server_notes};
use crate::storage::fsync::fsync_dir;
use crate::store::writer::{Job, Work};
use crate::store::{self, schema, Opened, ProjectionState, Running, MAX_COMMIT_SEQ};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, PoisonError};
use tokio::sync::{oneshot, OwnedRwLockWriteGuard, OwnedSemaphorePermit, RwLock, Semaphore};

/// Files in the data folder that stop all writing to this copy of the data.
/// Any of them does, also one that was only half written: a copy of a server
/// must not start to live a life of its own because it was started somewhere.
const WRITER_FENCE_MARKER: &str = "writer-fenced-v1";
const ACTIVATION_PENDING_MARKER: &str = "activation-pending-v1";
pub const LIVE_CHECKPOINT_MARKER: &str = "live-checkpoint-v1";

/// Where the data is, and what a start may do.
#[derive(Clone)]
pub struct WabiDbConfig {
    pub data_dir: PathBuf,
    /// The secret a server is recognized by: what it signs is signed with keys
    /// that come from it, and backups carry it. It is in memory only and never
    /// written here. The log of an older version can only be read with it
    /// (`import`); nothing in the database needs it.
    pub root_key: [u8; 32],
    /// Whether the folder may be made when it does not exist.
    pub allow_init: bool,
    /// Open data that belongs to another root key, and give it this one. Only
    /// for an operator whose own key is lost for good. Without it such a start
    /// is refused with [`WabiError::WrongRootKey`].
    pub accept_unmatched_root_key: bool,
    /// Go on without the changes of an older version that are missing or cannot be read
    /// (`import`). Only for an operator who has no complete copy of them anywhere.
    pub accept_missing_changes: bool,
    /// Account numbers that files outside the database name. An account has the
    /// number of the change that made it, so when only the database is put back
    /// from a backup, such a number must not go to somebody else: the next
    /// change gets one above the highest. A number further than
    /// [`PLAUSIBLE_AHEAD`] above the last change is a typing error, or somebody's
    /// invention, and is not followed.
    pub numbers_in_use: Vec<u64>,
}

/// See [`WabiDbConfig::numbers_in_use`].
pub const PLAUSIBLE_AHEAD: u64 = 10_000_000;

/// The variable that sets [`WabiDbConfig::accept_missing_changes`], with the value `yes`.
/// A refused move names it.
pub const ACCEPT_MISSING_CHANGES: &str = "WABIDB_ACCEPT_MISSING_CHANGES";

impl WabiDbConfig {
    pub fn new(data_dir: PathBuf, root_key: [u8; 32]) -> Self {
        Self {
            data_dir,
            root_key,
            allow_init: false,
            accept_unmatched_root_key: false,
            accept_missing_changes: false,
            numbers_in_use: Vec::new(),
        }
    }
}

impl std::fmt::Debug for WabiDbConfig {
    /// Without the root key.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WabiDbConfig")
            .field("data_dir", &self.data_dir)
            .field("allow_init", &self.allow_init)
            .field("accept_unmatched_root_key", &self.accept_unmatched_root_key)
            .field("accept_missing_changes", &self.accept_missing_changes)
            .field("numbers_in_use", &self.numbers_in_use)
            .finish_non_exhaustive()
    }
}

/// The open database of one server.
pub struct WabiDbEngine {
    local_node_id: String,
    data_dir: PathBuf,
    root_key: [u8; 32],
    database: Running,
    /// `true`: nothing may be written any more.
    fence: Arc<RwLock<bool>>,
    /// The fence is also in a file, so the next start sees it too.
    durable_fence: AtomicBool,
    domain_modules: Vec<DomainModule>,
    /// Taken as long as there is a [`TemporaryCopy`].
    copies: Arc<Semaphore>,
    /// See [`Self::older_files_stay`].
    older_files_stay: std::sync::Mutex<Option<String>>,
}

impl std::fmt::Debug for WabiDbEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WabiDbEngine")
            .field("data_dir", &self.data_dir)
            .field("applied_commit_seq", &self.applied_commit_seq())
            .finish_non_exhaustive()
    }
}

impl WabiDbEngine {
    pub async fn open(config: WabiDbConfig) -> Result<Self> {
        Self::open_with_node_id(config, node_identity::DEFAULT_NODE_ID.into()).await
    }

    /// With a name for this server among the ones that share rooms. The
    /// operator chooses it, and it stays the same over restarts.
    pub async fn open_with_node_id(config: WabiDbConfig, local_node_id: String) -> Result<Self> {
        Self::open_with_modules(config, local_node_id, Vec::new()).await
    }

    /// With domain modules: projections over their own event types, supplied by
    /// crates outside the engine ([`crate::domain_modules`]).
    pub async fn open_with_modules(
        config: WabiDbConfig,
        local_node_id: String,
        modules: Vec<DomainModule>,
    ) -> Result<Self> {
        // First everything that can be wrong with the settings: a start that is
        // refused for that leaves the folder as it was.
        domain_modules::validate(&modules)?;
        let handlers = Arc::new(handlers::all(&modules)?);
        node_identity::validate(&local_node_id)?;
        let data_dir = config.data_dir.clone();
        if !data_dir.exists() {
            if !config.allow_init {
                return Err(WabiError::Corrupt {
                    location: format!("data dir: {}", data_dir.display()),
                    detail: "does not exist; pass allow_init=true to create".into(),
                });
            }
            tokio::fs::create_dir_all(&data_dir).await?;
        }
        let process_lock = process_lock::take(&data_dir.join(".lock")).await?;
        fsync_dir(&data_dir).await?;
        let (fenced, durable_fence) = look_for_fences(&data_dir)?;
        let fence = Arc::new(RwLock::new(fenced));
        let root_key = config.root_key;

        // Not on a thread that serves others: this can bring over the data of an
        // older version.
        let (database, domain_modules) = tokio::task::spawn_blocking({
            let (fence, node_id) = (Arc::clone(&fence), local_node_id.clone());
            move || -> Result<(Running, Vec<DomainModule>)> {
                delete_old_copies(&config.data_dir);
                import::run(&import::Start {
                    data_dir: &config.data_dir,
                    root_key: &root_key,
                    accept_unmatched_root_key: config.accept_unmatched_root_key,
                    accept_missing_changes: config.accept_missing_changes,
                    modules: &modules,
                    handlers: &handlers,
                })?;
                let opened = store::open(&config.data_dir, || import::may_begin(&config.data_dir))?;
                import::old_messages::upgrade(&opened)?;
                import::note_the_end(&config.data_dir, &opened)?;
                check_root_key(&opened, &root_key, config.accept_unmatched_root_key)?;
                let saved = opened.readers.applied_commit_seq();
                if opened.layout < schema::SCHEMA_VERSION {
                    opened.change(saved, |state| state.write(schema::note_layout))?;
                }
                if saved == 0 && !keep_times::are_here(&opened.readers)? {
                    let now = import::now_micros();
                    opened.change(saved, |state| {
                        keep_times::begin(state, now)?;
                        server_notes::begin(state, now)
                    })?;
                }
                if !modules.is_empty() {
                    opened.change(saved, |state| domain_modules::bring_up_to_date(state, &modules))?;
                }
                let newest = above_numbers_in_use(saved, &config.numbers_in_use);
                Ok((opened.run(handlers, node_id, fence, process_lock, newest)?, modules))
            }
        })
        .await??;
        fsync_dir(&data_dir).await?;
        tracing::info!("database open at {}", data_dir.display());
        Ok(Self {
            local_node_id,
            data_dir,
            root_key,
            database,
            fence,
            durable_fence: AtomicBool::new(durable_fence),
            domain_modules,
            copies: Arc::new(Semaphore::new(1)),
            older_files_stay: Default::default(),
        })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// The name of this server among the ones that share rooms.
    pub fn local_node_id(&self) -> &str {
        &self.local_node_id
    }

    /// The root key (32 bytes). Never write it anywhere.
    pub fn bootstrap_key(&self) -> &[u8; 32] {
        &self.root_key
    }

    /// Names the root key without revealing it; a backup carries it.
    pub fn root_key_name(&self) -> String {
        root_key_name(&self.root_key)
    }

    /// The tables, for reading.
    pub fn projection_state(&self) -> &Arc<ProjectionState> {
        &self.database.readers
    }

    /// The number of the last change that is saved.
    pub fn applied_commit_seq(&self) -> u64 {
        self.projection_state().applied_commit_seq()
    }

    // ---- Changes ----------------------------------------------------------

    /// Save a change. When this returns `Ok`, it is on the disk, and everybody
    /// who reads sees it. When it returns an error, nothing of it is there
    /// (`store::writer` says the one exception).
    ///
    /// Whoever stops waiting for the answer does not stop the change.
    pub async fn run_command(&self, command: CommandCommit) -> Result<CommandOutcome> {
        self.hand_over(command).await?.saved().await
    }

    /// Give a change its place in the line, and come back before it is saved.
    /// Changes are saved in the order they were handed over, those that wait at
    /// the same moment in one save.
    pub async fn hand_over(&self, command: CommandCommit) -> Result<Saving> {
        let essential = command.essential;
        let (to, answer) = oneshot::channel();
        self.submit(Job::Command(command, to), essential).await?;
        Ok(Saving(answer))
    }

    /// Change the tables past the commands, for repairs and for tests that need
    /// something no command makes.
    #[doc(hidden)]
    pub async fn change_tables(
        &self,
        work: impl FnOnce(&ProjectionState) -> Result<()> + Send + 'static,
    ) -> Result<()> {
        let work: Work = Box::new(work);
        let (to, answer) = oneshot::channel();
        self.submit(Job::Run(work, to), true).await?;
        answer.await.map_err(|_| ended_without_answer())?
    }

    async fn submit(&self, job: Job, wait_for_a_place: bool) -> Result<()> {
        let jobs = self.database.jobs().ok_or_else(closed)?;
        if wait_for_a_place {
            return jobs.send(job).await.map_err(|_| closed());
        }
        jobs.try_send(job).map_err(|error| match error {
            tokio::sync::mpsc::error::TrySendError::Full(_) => WabiError::EngineBusy { retry_after_ms: 100 },
            tokio::sync::mpsc::error::TrySendError::Closed(_) => closed(),
        })
    }

    /// Write the events of one command of domain module `domain_id` and wait
    /// until they are saved and in its indexes. Only that module's registered
    /// event types and its own streams (`<id>.<name>`) are accepted, at most one
    /// event per stream.
    ///
    /// `idempotency_key` recognizes a repeated command until the next restart.
    pub async fn write_domain_events(
        &self,
        domain_id: &str,
        caller_user_id: u64,
        command_name: &str,
        idempotency_key: Option<String>,
        events: Vec<DomainEvent>,
    ) -> Result<CommandOutcome> {
        let module = self.domain_module(domain_id)?;
        domain_modules::check_events(module.id, module.event_types, &events)?;
        self.run_command(CommandCommit {
            caller_user_id,
            command_name: format!("{}.{command_name}", module.id),
            idempotency_key,
            room_owner_precondition: None,
            events: events
                .into_iter()
                .map(|event| EventToWrite {
                    stream_id: event.stream_id,
                    event_type: event.event_type,
                    payload: event.payload,
                })
                .collect(),
            essential: true,
        })
        .await
    }

    /// Read access to the indexes of domain module `domain_id`.
    pub fn domain_reader(&self, domain_id: &str) -> Result<DomainReader> {
        let module = self.domain_module(domain_id)?;
        Ok(DomainReader { state: Arc::clone(self.projection_state()), id: module.id })
    }

    fn domain_module(&self, domain_id: &str) -> Result<&DomainModule> {
        self.domain_modules.iter().find(|module| module.id == domain_id).ok_or_else(|| {
            WabiError::Validation {
                command: "domain_module".into(),
                reason: format!("no domain module {domain_id:?} is registered with this engine"),
            }
        })
    }

    // ---- The fence --------------------------------------------------------

    /// Stop all writing to this copy of the data, for good: the next start sees
    /// it too. When this returns, what was answered with `Ok` is all there will
    /// ever be. A change that was still waiting is refused.
    pub async fn fence_local_writer(&self) -> Result<()> {
        use tokio::io::AsyncWriteExt;

        let mut fenced = self.fence.write().await;
        // Closed in this process even when the file cannot be written.
        *fenced = true;
        let marker = self.data_dir.join(WRITER_FENCE_MARKER);
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        match options.open(&marker).await {
            Ok(mut file) => {
                file.write_all(b"fenced\n").await?;
                file.sync_all().await?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                if !tokio::fs::symlink_metadata(&marker).await?.is_file() {
                    return Err(WabiError::Validation {
                        command: "fence_local_writer".into(),
                        reason: "writer fence marker is not a regular file".into(),
                    });
                }
            }
            Err(error) => return Err(error.into()),
        }
        fsync_dir(&self.data_dir).await?;
        self.durable_fence.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Whether this copy of the data must not be written.
    pub async fn local_writer_fenced(&self) -> bool {
        *self.fence.read().await
    }

    /// Let every change wait until the value goes. Returns when the ones from
    /// before are answered. Reading goes on. For a backup: what it copies beside
    /// the database belongs to the same moment.
    pub async fn hold_changes(&self) -> ChangesHeld {
        // The writer looks at the fence before each group, and holds it until the
        // group is answered.
        ChangesHeld { _fence: Arc::clone(&self.fence).write_owned().await }
    }

    /// Whether the fence is in its file, and not only up in this process
    /// because writing the file failed.
    pub fn durable_writer_fenced(&self) -> bool {
        self.durable_fence.load(Ordering::SeqCst)
    }

    // ---- How it is ---------------------------------------------------------

    /// Whether changes are taken and the tables can be read.
    pub fn is_healthy(&self) -> bool {
        self.projection_state().is_healthy() && self.is_writer_running()
    }

    /// Whether the thread that writes is there and takes changes.
    pub fn is_writer_running(&self) -> bool {
        self.database.is_writing()
    }

    /// Why no change is taken any more, as far as it is known. For the
    /// operator: it can name files. It does not get better by itself: after a
    /// write that failed half way, only the next start finds out what reached
    /// the disk.
    pub fn halt_reason(&self) -> Option<String> {
        if self.is_healthy() {
            return None;
        }
        let known = self.projection_state().halt_reason();
        Some(known.unwrap_or_else(|| "the database is closed".into()))
    }

    /// Whether the last change could not be saved because the disk is full. The
    /// next one that can be saved ends it.
    pub fn disk_is_full(&self) -> bool {
        self.projection_state().disk_is_full()
    }

    /// Save something small, to find out whether the disk takes changes again.
    pub async fn try_the_disk(&self) -> Result<()> {
        self.change_tables(|state| state.write(schema::note_a_try)).await
    }

    // ---- Copies, and the end -------------------------------------------------

    /// Write a copy of the database as it is at this moment to `target`, a file
    /// that does not exist yet. Reading and writing go on meanwhile. Returns the
    /// number of the last change in the copy.
    pub async fn copy_to(self: &Arc<Self>, target: PathBuf) -> Result<u64> {
        let engine = Arc::clone(self);
        tokio::task::spawn_blocking(move || engine.database.copy_to(&target)).await?
    }

    /// A copy in the data folder, for a backup that reads it like any other file.
    /// Every page of it was looked at. When that finds something, the database
    /// itself is looked at too, and takes no more changes if it is the damaged one.
    /// The copy is deleted when the value goes, and one that a crash leaves behind
    /// at the next start. There is one at a time: on a slow disk they would fill it.
    pub async fn temporary_copy(self: &Arc<Self>) -> Result<TemporaryCopy> {
        let engine = Arc::clone(self);
        let only_one = Arc::clone(&self.copies).try_acquire_owned().map_err(|_| WabiError::Validation {
            command: "a copy of the database".into(),
            reason: "an earlier one is still being made or read".into(),
        })?;
        // The value is made in there: when nobody waits any more, it goes with the
        // answer.
        tokio::task::spawn_blocking(move || {
            let folder = engine.data_dir.join(COPIES);
            match store::make_new_private_folder(&folder) {
                Err(error) if error.kind() != std::io::ErrorKind::AlreadyExists => return Err(error.into()),
                _ => {}
            }
            let name = format!("{:032x}.sqlite3", rand::random::<u128>());
            let path = folder.join(name);
            let mut copy = TemporaryCopy { path, newest_change: 0, content: String::new(), _only_one: only_one };
            copy.newest_change = engine.database.copy_to(&copy.path)?;
            match crate::inspect::fingerprint(&copy.path) {
                Ok(found) => copy.content = found.blake3,
                Err(error) => {
                    engine.projection_state().read(store::is_sound)?;
                    return Err(error);
                }
            }
            Ok(copy)
        })
        .await?
    }

    /// The most room that a [`TemporaryCopy`] can take on the disk with the data, in bytes.
    pub fn size_of_a_copy(&self) -> Result<u64> {
        let database = store::path_in(&self.data_dir);
        let in_the_log = match std::fs::metadata(store::log_of(&database)) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
            found => found?.len(),
        };
        Ok(std::fs::metadata(&database)?.len() + in_the_log)
    }

    /// Not as long as an earlier [`TemporaryCopy`] is there. One that nobody waits
    /// for any more is made to the end all the same.
    pub fn can_make_a_temporary_copy(&self) -> bool {
        self.copies.available_permits() > 0
    }

    /// Delete the files of a version from before SQLite once the server has run on ten
    /// different days since their data moved into the database. To be called every hour or
    /// so. They stay when anything is in doubt, and then only the operator can delete them.
    pub async fn forget_older_files(self: &Arc<Self>) -> Result<OlderFiles> {
        self.forget_older_files_on(import::today()).await
    }

    pub(crate) async fn forget_older_files_on(self: &Arc<Self>, day: i64) -> Result<OlderFiles> {
        if !import::has_kept_files(&self.data_dir) {
            return Ok(OlderFiles::None);
        }
        if !self.is_healthy() {
            return Ok(OlderFiles::Later);
        }
        self.change_tables(move |state| state.write(|sql| import::note_day(sql, day))).await?;
        let engine = Arc::clone(self);
        let went = tokio::task::spawn_blocking(move || import::forget(&engine.data_dir, engine.projection_state())).await??;
        if let OlderFiles::Stay(why) = &went {
            *self.older_files_stay.lock().unwrap_or_else(PoisonError::into_inner) = Some(why.clone());
        }
        Ok(went)
    }

    /// Why the files of an older version stay until somebody deletes them, as
    /// [`Self::forget_older_files`] found: perhaps something is missing here, and they
    /// have it.
    pub fn older_files_stay(&self) -> Option<String> {
        let why = self.older_files_stay.lock().unwrap_or_else(PoisonError::into_inner).clone()?;
        import::has_kept_files(&self.data_dir).then_some(why)
    }

    /// The latest time of a change, in microseconds since 1970. It can be later than the
    /// clock of this computer says. See [`crate::inspect::latest_change_time`].
    pub fn latest_change_time(&self) -> Result<Option<i64>> {
        self.projection_state().read(|sql| schema::read_about(sql, schema::LATEST_TIME))
    }

    /// Whether everybody has to be signed out, because changes were lost when the data of an
    /// older version came over. One of them can have been a new password. It says so until
    /// [`Self::sign_out_is_noted`].
    pub fn must_sign_everybody_out(&self) -> Result<bool> {
        import::must_sign_out(self.projection_state())
    }

    /// From now on something else remembers it. See [`Self::must_sign_everybody_out`].
    pub async fn sign_out_is_noted(&self) -> Result<()> {
        self.change_tables(|state| state.write(import::note_sign_out)).await
    }

    /// For small files whose content came into the database with an update: whether the
    /// server has run on ten different days with exactly these `things` (one line) beside it.
    /// `day` is the number of today's date. To be called every hour or so.
    pub async fn ran_ten_days_with(&self, things: String, day: i64) -> Result<bool> {
        let beside = things.clone();
        self.change_tables(move |state| state.write(|sql| import::note_day_with(sql, &beside, day))).await?;
        self.projection_state().read(|sql| import::ran_long_enough_with(sql, &things))
    }

    #[cfg(test)]
    pub(crate) fn look_at_pages_now(&self) {
        self.database.look_at_pages_now();
    }

    /// For an ordinary end: take no more changes, save the ones that are
    /// waiting, and leave everything in the one file. Dropping the engine does
    /// the same, but at the end of a server somebody may still hold it. Reading
    /// still works after this. It waits for the disk, for a second at most when
    /// somebody reads the whole file.
    pub fn close(&self) {
        self.database.close();
    }
}

/// See [`WabiDbEngine::hold_changes`].
#[derive(Debug)]
#[must_use = "changes are held only as long as this value is there"]
pub struct ChangesHeld {
    _fence: OwnedRwLockWriteGuard<bool>,
}

/// Where the copies of [`WabiDbEngine::temporary_copy`] are.
pub const COPIES: &str = "copies";

/// See [`WabiDbEngine::temporary_copy`].
#[derive(Debug)]
pub struct TemporaryCopy {
    path: PathBuf,
    newest_change: u64,
    content: String,
    /// Goes after the file, which `drop` deletes.
    _only_one: OwnedSemaphorePermit,
}

impl TemporaryCopy {
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The number of the last change in it.
    pub fn newest_change(&self) -> u64 {
        self.newest_change
    }

    /// The number for everything it holds (`inspect::fingerprint`).
    pub fn content_fingerprint(&self) -> &str {
        &self.content
    }
}

impl Drop for TemporaryCopy {
    fn drop(&mut self) {
        match std::fs::remove_file(&self.path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                tracing::warn!("a copy of the database could not be deleted ({}): {error}", self.path.display());
            }
            _ => {}
        }
    }
}

/// Copies that a server left when it was stopped in the middle of a backup. Anything
/// else in that folder is somebody's own, and stays.
fn delete_old_copies(data_dir: &Path) {
    let folder = data_dir.join(COPIES);
    let Ok(entries) = std::fs::read_dir(&folder) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let number = name.to_str().and_then(|name| name.split_once(".sqlite3")).map(|(number, _)| number);
        if !number.is_some_and(|number| number.len() == 32 && number.bytes().all(|digit| digit.is_ascii_hexdigit())) {
            continue;
        }
        if let Err(error) = std::fs::remove_file(entry.path()) {
            tracing::warn!("a copy of the database from an earlier backup could not be deleted: {error}");
        }
    }
    // It goes when it is empty.
    let _ = std::fs::remove_dir(folder);
}

impl Drop for WabiDbEngine {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.root_key.zeroize();
    }
}

fn closed() -> WabiError {
    WabiError::InternalInvariantViolated { invariant: "the database is closed; nothing was saved".into() }
}

/// A change that was handed over. Dropping this does not stop it.
#[must_use]
pub struct Saving(oneshot::Receiver<Result<CommandOutcome>>);

impl Saving {
    /// The same answer as that of `run_command`.
    pub async fn saved(self) -> Result<CommandOutcome> {
        self.0.await.map_err(|_| ended_without_answer())?
    }
}

fn ended_without_answer() -> WabiError {
    WabiError::InternalInvariantViolated {
        invariant: "the database ended before it answered; the change may be saved, do not just repeat it".into(),
    }
}

/// Whether the folder says that it must not be written, and whether it says so
/// with the finished file of `fence_local_writer`.
fn look_for_fences(data_dir: &Path) -> Result<(bool, bool)> {
    let (mut fenced, mut durable) = (false, false);
    for marker in [WRITER_FENCE_MARKER, ACTIVATION_PENDING_MARKER, LIVE_CHECKPOINT_MARKER] {
        match std::fs::symlink_metadata(data_dir.join(marker)) {
            Ok(found) => {
                fenced = true;
                durable |= marker == WRITER_FENCE_MARKER && found.is_file();
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok((fenced, durable))
}

/// The database knows the name of its root key. With another key everything in it
/// could be read all the same, but to its members the server would be a different
/// one, without a word. Mostly it is a line in the settings that somebody added.
fn check_root_key(opened: &Opened, root_key: &[u8; 32], accept: bool) -> Result<()> {
    let name = root_key_name(root_key);
    let known = opened.writer.read(|sql| schema::read_about::<String>(sql, schema::ROOT_KEY_NAME))?;
    if known.as_deref() == Some(name.as_str()) {
        return Ok(());
    }
    if known.is_some() {
        if !accept {
            tracing::error!("the root key is not the key of this data; nothing was changed");
            return Err(WabiError::WrongRootKey {
                explanation: "the root key is not the key of this data; nothing was changed".into(),
            });
        }
        tracing::warn!(
            "the root key is not the key of this data. This start was allowed all the same, and the data \
             belongs to this key from now on"
        );
    }
    opened.change(opened.readers.applied_commit_seq(), |state| {
        state.write(|sql| schema::write_about(sql, schema::ROOT_KEY_NAME, name).map_err(store::sql_error))
    })
}

fn above_numbers_in_use(saved: u64, in_use: &[u64]) -> u64 {
    let highest = in_use
        .iter()
        .copied()
        .filter(|number| *number <= saved.saturating_add(PLAUSIBLE_AHEAD))
        .fold(saved, u64::max)
        .min(MAX_COMMIT_SEQ);
    if highest > saved {
        tracing::warn!(
            "files beside the database name account {highest}, but the last change in the database is \
             {saved}: it seems that only the database was put back from a backup. New accounts get higher \
             numbers than that"
        );
    }
    highest
}
