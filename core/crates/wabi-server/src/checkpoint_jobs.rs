//! Local operator control for owned, bounded encrypted core checkpoint jobs.
//! This module is outside normal operation admission; it never promotes a copy.
use std::{
    collections::{BTreeSet, VecDeque},
    fs::{self, OpenOptions},
    io::Write,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use crate::{
    config::ServerConfig,
    instance_archive::signed_source::{SignedSourceContext, MAX_SOURCE_CONTEXT_BYTES},
    instance_archive::source_context::{valid_job_id, validate_receipt, SourceDirectory},
    instance_archive::{LiveArchiveReceipt, LiveExportLimits},
    instance_checkpoint::StandingStill,
    state::AppState,
    upload_registry::Lost,
};
use anyhow::{bail, ensure, Context, Result};
use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const HISTORY: usize = 16;
const MAX_DIRECTORY_ENTRIES: usize = 512;
const MAX_RECORD_BYTES: u64 = 64 * 1024;
const REFUSED_BEFORE_IT_BEGAN: [&str; 2] = ["storage_budget_failed", "checkpoint_uploads_missing"];

/// Trusted local startup configuration; no request can select a key or path.
#[derive(Clone)]
pub struct CheckpointPolicy {
    pub directory: PathBuf,
    pub recipient: String,
    pub drain_timeout: Duration,
    pub export_limits: LiveExportLimits,
    pub max_stored_bytes: u64,
    pub min_free_bytes: u64,
}
impl CheckpointPolicy {
    fn validate(&self, config: &ServerConfig) -> Result<()> {
        self.recipient
            .parse::<age::x25519::Recipient>()
            .map_err(|_| {
                anyhow::anyhow!("checkpoint recipient must be an age X25519 public recipient")
            })?;
        ensure!(
            !self.drain_timeout.is_zero(),
            "checkpoint drain timeout must be positive"
        );
        ensure!(
            !self.export_limits.copy_timeout.is_zero()
                && self.export_limits.max_entries >= 4
                && self.export_limits.max_entries <= 10_000_000
                && self.export_limits.max_plaintext_bytes > 0
                && self.export_limits.max_inventory_path_bytes > 0,
            "invalid checkpoint limits"
        );
        ensure!(
            self.max_stored_bytes > 0,
            "checkpoint storage budget must be positive"
        );
        let metadata = fs::symlink_metadata(&self.directory)?;
        ensure!(
            metadata.is_dir() && !metadata.file_type().is_symlink(),
            "checkpoint output must be a real directory"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            ensure!(
                metadata.permissions().mode() & 0o077 == 0,
                "checkpoint output directory must be private (mode 0700)"
            );
        }
        let root = fs::canonicalize(&self.directory)?;
        let data = fs::canonicalize(&config.data_dir)?;
        let uploads = fs::canonicalize(&config.uploads_dir)?;
        ensure!(
            !root.starts_with(&data)
                && !root.starts_with(&uploads)
                && !data.starts_with(&root)
                && !uploads.starts_with(&root),
            "checkpoint output must be separate from state roots"
        );
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CheckpointPhase {
    Queued,
    Draining,
    Copying,
    Ready,
    Failed,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckpointJob {
    pub schema_version: u8,
    pub id: String,
    pub phase: CheckpointPhase,
    pub started_at_unix_ms: u64,
    pub finished_at_unix_ms: Option<u64>,
    pub receipt: Option<LiveArchiveReceipt>,
    /// Fixed code only: export errors can contain operator paths/configuration.
    pub failure_code: Option<String>,
}
#[derive(Default)]
struct JobState {
    active: Option<String>,
    history: VecDeque<CheckpointJob>,
}
struct Inner {
    policy: Option<CheckpointPolicy>,
    source_directory: Option<Arc<SourceDirectory>>,
    source_reads: Arc<tokio::sync::Semaphore>,
    /// Held by the one thread that reads or writes in the folder with the backups
    /// ([`CheckpointJobs::on_the_disk`]).
    disk: Arc<tokio::sync::Semaphore>,
    jobs: Mutex<JobState>,
}
#[derive(Clone)]
pub struct CheckpointJobs(Arc<Inner>);
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointStatus {
    pub enabled: bool,
    pub full_instance_ready: bool,
    pub active_job_id: Option<String>,
    pub jobs: Vec<CheckpointJob>,
    /// Uploaded files that are not there any more, so that no backup can have them.
    pub lost_uploads: usize,
}
#[derive(Debug)]
pub enum StartError {
    Disabled,
    Busy,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}
fn number(name: &str, default: u64) -> Result<u64> {
    match std::env::var(name) {
        Ok(value) => value
            .parse::<u64>()
            .with_context(|| format!("invalid {name}")),
        Err(std::env::VarError::NotPresent) => Ok(default),
        Err(_) => bail!("invalid {name}"),
    }
}

impl CheckpointJobs {
    pub fn from_environment(config: &ServerConfig) -> Result<Self> {
        let directory = std::env::var_os("WABI_CHECKPOINT_DIR");
        let recipient = std::env::var("WABI_CHECKPOINT_RECIPIENT").ok();
        let policy = match (directory, recipient) {
            (None, None) => None,
            (Some(directory), Some(recipient)) => Some(CheckpointPolicy {
                directory: directory.into(),
                recipient,
                drain_timeout: Duration::from_secs(number("WABI_CHECKPOINT_DRAIN_SECONDS", 15)?),
                export_limits: LiveExportLimits {
                    max_entries: number("WABI_CHECKPOINT_MAX_ENTRIES", 100_000)?,
                    max_plaintext_bytes: number("WABI_CHECKPOINT_MAX_BYTES", 1024 * 1024 * 1024)?,
                    max_inventory_path_bytes: number(
                        "WABI_CHECKPOINT_MAX_PATH_BYTES",
                        16 * 1024 * 1024,
                    )?,
                    copy_timeout: Duration::from_secs(number("WABI_CHECKPOINT_COPY_SECONDS", 30)?),
                },
                max_stored_bytes: number("WABI_CHECKPOINT_STORAGE_BYTES", 4 * 1024 * 1024 * 1024)?,
                min_free_bytes: number("WABI_CHECKPOINT_MIN_FREE_BYTES", 1024 * 1024 * 1024)?,
            }),
            _ => bail!("configure both WABI_CHECKPOINT_DIR and WABI_CHECKPOINT_RECIPIENT"),
        };
        let source_context = match std::env::var("WABI_CHECKPOINT_SOURCE_CONTEXT") {
            Err(std::env::VarError::NotPresent) => false,
            Ok(value) if value == "0" => false,
            Ok(value) if value == "1" => true,
            _ => bail!("WABI_CHECKPOINT_SOURCE_CONTEXT must be 0 or 1"),
        };
        Self::open_with_source_context(policy, config, source_context)
    }

    pub fn open(policy: Option<CheckpointPolicy>, config: &ServerConfig) -> Result<Self> {
        Self::open_with_source_context(policy, config, false)
    }

    /// Separate startup opt-in; old V2/receipt/job schemas are unchanged.
    pub fn open_with_source_context(
        mut policy: Option<CheckpointPolicy>,
        config: &ServerConfig,
        enabled: bool,
    ) -> Result<Self> {
        ensure!(
            !enabled || policy.is_some(),
            "source context requires configured checkpoints"
        );
        let mut jobs = JobState::default();
        let mut source_directory = None;
        if let Some(policy) = &mut policy {
            policy.validate(config)?;
            policy.directory = fs::canonicalize(&policy.directory)?;
            if enabled {
                source_directory = Some(Arc::new(SourceDirectory::open(&policy.directory)?));
            }
            let files = directory_files(policy)?;
            for path in &files {
                if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
                    if name.ends_with(".json") {
                        ensure!(
                            name.strip_suffix(".source-context.json")
                                .is_some_and(valid_job_id)
                                || name.strip_suffix(".json").is_some_and(valid_job_id),
                            "invalid checkpoint JSON filename"
                        );
                    }
                }
            }
            for path in files.into_iter().filter(|path| {
                path.file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|name| {
                        // Sidecars stay quota-counted, but are not job records.
                        name.strip_suffix(".json").is_some_and(valid_job_id)
                    })
            }) {
                ensure!(
                    fs::metadata(&path)?.len() <= MAX_RECORD_BYTES,
                    "checkpoint record is oversized"
                );
                let mut job: CheckpointJob = serde_json::from_slice(&fs::read(&path)?)?;
                ensure!(
                    job.schema_version == 1
                        && uuid::Uuid::parse_str(&job.id).is_ok()
                        && path.file_stem().is_some_and(|stem| stem == job.id.as_str()),
                    "invalid checkpoint record identity"
                );
                if !matches!(job.phase, CheckpointPhase::Ready | CheckpointPhase::Failed) {
                    job.phase = CheckpointPhase::Failed;
                    job.failure_code = Some("process_interrupted".into());
                    job.finished_at_unix_ms = Some(now_ms());
                    persist(policy, &job)?;
                } else if job.phase == CheckpointPhase::Ready {
                    ensure!(
                        job.receipt
                            .as_ref()
                            .is_some_and(|receipt| receipt.schema_version == 1
                                && !receipt.full_instance_ready),
                        "invalid completed checkpoint receipt"
                    );
                    if verify_recorded_archive(policy, &job).is_err() {
                        job.phase = CheckpointPhase::Failed;
                        job.failure_code = Some("recorded_archive_unavailable".into());
                        persist(policy, &job)?;
                    }
                }
                jobs.history.push_back(job);
            }
            jobs.history
                .make_contiguous()
                .sort_by_key(|job| job.started_at_unix_ms);
            while jobs.history.len() > HISTORY {
                jobs.history.pop_front();
            }
        }
        Ok(Self(Arc::new(Inner {
            policy,
            source_directory,
            source_reads: Arc::new(tokio::sync::Semaphore::new(1)),
            disk: Arc::new(tokio::sync::Semaphore::new(1)),
            jobs: Mutex::new(jobs),
        })))
    }

    pub fn status(&self) -> CheckpointStatus {
        let jobs = self.0.jobs.lock().unwrap_or_else(|e| e.into_inner());
        CheckpointStatus {
            enabled: self.0.policy.is_some(),
            full_instance_ready: false,
            active_job_id: jobs.active.clone(),
            jobs: jobs.history.iter().cloned().collect(),
            // The route says how many.
            lost_uploads: 0,
        }
    }

    /// Owned blocking read: caller cancellation cannot drop its descriptor or
    /// pretend that completed byte verification has already stopped.
    async fn source_context(
        &self,
        id: String,
        community: String,
        node: String,
    ) -> Result<SignedSourceContext> {
        ensure!(valid_job_id(&id), "invalid checkpoint job ID");
        let directory = self
            .0
            .source_directory
            .clone()
            .context("source context disabled")?;
        let policy = self.0.policy.clone().context("checkpoints disabled")?;
        let job = self
            .0
            .jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .history
            .iter()
            .find(|job| job.id == id)
            .cloned()
            .context("unknown checkpoint job")?;
        ensure!(
            job.phase == CheckpointPhase::Ready && job.failure_code.is_none(),
            "checkpoint not ready"
        );
        let receipt = job.receipt.clone().context("missing export receipt")?;
        let permit = self
            .0
            .source_reads
            .clone()
            .try_acquire_owned()
            .map_err(|_| anyhow::anyhow!("source read already active"))?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            ensure!(
                serde_json::to_vec(&directory.job(&id)?)? == serde_json::to_vec(&job)?,
                "persisted checkpoint job differs"
            );
            let context = directory.read(&id)?;
            validate_receipt(&context, &receipt, &community, &node)?;
            directory.verify_archive(
                &id,
                &receipt,
                policy.max_stored_bytes,
                policy.export_limits.copy_timeout,
            )?;
            ensure!(
                serde_json::to_vec(&directory.job(&id)?)? == serde_json::to_vec(&job)?,
                "persisted checkpoint job changed"
            );
            Ok(context)
        })
        .await?
    }

    /// The ordinary spawned task deliberately inherits no admission task-local.
    /// Disconnecting the HTTP caller cannot cancel the drain or blocking copy.
    pub fn start(&self, state: Arc<AppState>) -> std::result::Result<CheckpointJob, StartError> {
        let policy = self.0.policy.clone().ok_or(StartError::Disabled)?;
        let job = CheckpointJob {
            schema_version: 1,
            id: uuid::Uuid::new_v4().to_string(),
            phase: CheckpointPhase::Queued,
            started_at_unix_ms: now_ms(),
            finished_at_unix_ms: None,
            receipt: None,
            failure_code: None,
        };
        {
            let mut jobs = self.0.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if jobs.active.is_some() {
                return Err(StartError::Busy);
            }
            jobs.active = Some(job.id.clone());
            if jobs.history.len() == HISTORY {
                jobs.history.pop_front();
            }
            jobs.history.push_back(job.clone());
        }
        let manager = self.clone();
        let running = job.clone();
        tokio::spawn(async move {
            let worker_manager = manager.clone();
            let worker_job = running.clone();
            let worker_policy = policy.clone();
            let result = tokio::spawn(async move {
                execute(worker_manager, state, worker_policy, worker_job).await
            })
            .await;
            let failure = match result {
                Ok(Ok(receipt)) => {
                    let mut ready = running.clone();
                    ready.phase = CheckpointPhase::Ready;
                    ready.receipt = Some(receipt);
                    ready.finished_at_unix_ms = Some(now_ms());
                    // It counts as a backup when the disk has the record too.
                    match manager.save(&policy, &ready).await {
                        Ok(()) => return manager.end(ready),
                        Err(error) => failed("receipt_persistence_failed", error),
                    }
                }
                Ok(Err(code)) => code,
                Err(_) => "worker_interrupted",
            };
            let mut job = running;
            job.phase = CheckpointPhase::Failed;
            job.failure_code = Some(failure.into());
            job.finished_at_unix_ms = Some(now_ms());
            // First of all the next one may begin: perhaps it failed because the disk does
            // not answer, and then its record does not get there either.
            manager.end(job.clone());
            // No journal was allocated when it was refused before it began.
            // Persisting those refusals would itself bypass the disk
            // and directory ceilings with an unlimited stream of failed jobs.
            if !REFUSED_BEFORE_IT_BEGAN.contains(&failure) {
                if let Err(error) = manager.save(&policy, &job).await {
                    tracing::warn!("The record of a failed backup was not saved: {error:#}");
                }
            }
        });
        Ok(job)
    }

    /// What `status` says from now on.
    fn show(&self, job: CheckpointJob) {
        let mut jobs = self.0.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = jobs.history.iter_mut().find(|slot| slot.id == job.id) {
            *slot = job;
        }
    }

    /// The job is over, and the next one may begin.
    fn end(&self, job: CheckpointJob) {
        self.show(job);
        self.0.jobs.lock().unwrap_or_else(|e| e.into_inner()).active = None;
    }

    async fn save(&self, policy: &CheckpointPolicy, job: &CheckpointJob) -> Result<()> {
        let (folder, job) = (policy.clone(), job.clone());
        self.on_the_disk(policy, move || persist(&folder, &job)).await
    }

    /// Run `work`, which reads or writes in the folder with the backups, on a thread for
    /// slow work, and wait for it as long as a copy may take. A disk that does not answer
    /// keeps the thread, so there is only one: whoever comes next waits without one.
    async fn on_the_disk<T: Send + 'static>(
        &self,
        policy: &CheckpointPolicy,
        work: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let disk = Arc::clone(&self.0.disk);
        // Nobody else waits for this, so it can always have a second.
        let at_most = policy.export_limits.copy_timeout.max(Duration::from_secs(1));
        tokio::time::timeout(at_most, async move {
            let only_one = disk.acquire_owned().await?;
            tokio::task::spawn_blocking(move || {
                let _only_one = only_one;
                work()
            })
            .await?
        })
        .await
        .context("the disk with the backups does not answer")?
    }
}

/// The operator's answer has the code. The reason, which can name files, is in the
/// log and on the screen of the server (`docker logs`).
fn failed(code: &'static str, reason: impl std::fmt::Display) -> &'static str {
    tracing::warn!("A live backup ended with {code}: {reason:#}");
    eprintln!("Wabi: a live backup failed ({code}): {reason:#}");
    code
}

/// What the disk with the uploads says before anybody has to wait: the files that are gone, and
/// that the server does not know of yet. A backup without most of them is none, and would be taken
/// for one.
async fn look_at_the_uploads(state: &AppState, at_most: Duration) -> Result<Vec<(String, Lost)>> {
    let (uploads, engine) = (Path::new(&state.config.uploads_dir), state.wdb.engine());
    let gone = tokio::time::timeout(at_most, state.upload_registry.gone_since_the_last_look(uploads, engine));
    Ok(gone.await.context("the disk with the uploaded files does not answer")??)
}

/// A backup has what was there. Whoever relies on it has to know what was not: `without`, and what
/// was lost before. `gone` is what the look before it found; that can be back by now.
async fn say_what_is_missing(state: &AppState, id: &str, mut gone: Vec<(String, Lost)>, without: Vec<(String, Lost)>) {
    let mut missing = BTreeSet::from_iter(without.iter().map(|(name, _)| name.clone()));
    gone.extend(without);
    let noted = state.upload_registry.note_lost(&gone, Path::new(&state.config.uploads_dir));
    if let Err(error) = state.instance_operations.run(noted).await {
        tracing::warn!(%error, "the uploads that are missing in the backup were not noted");
    }
    missing.extend(state.upload_registry.all_lost().await);
    if !missing.is_empty() {
        let first = missing.iter().take(5).map(String::as_str).collect::<Vec<_>>().join(", ");
        let more = if missing.len() > 5 { " and more" } else { "" };
        let told = format!(
            "the live backup {id} is without the bytes of {} uploaded file(s), which are missing or cannot be read: \
             {first}{more}. Admin › Storage lists them",
            missing.len(),
        );
        tracing::warn!("{told}");
        eprintln!("Wabi: {told}");
    }
}

async fn execute(
    manager: CheckpointJobs,
    state: Arc<AppState>,
    policy: CheckpointPolicy,
    mut job: CheckpointJob,
) -> std::result::Result<LiveArchiveReceipt, &'static str> {
    let budget_policy = policy.clone();
    let source_enabled = manager.0.source_directory.is_some();
    let engine = state.wdb.engine_handle();
    manager.on_the_disk(&policy, move || {
        let files = directory_files(&budget_policy)?;
        ensure!(
            files.len() + if source_enabled { 5 } else { 3 } <= MAX_DIRECTORY_ENTRIES,
            "checkpoint directory is full"
        );
        let used = files.iter().try_fold(0u64, |total, path| {
            total
                .checked_add(fs::metadata(path)?.len())
                .context("checkpoint storage size overflow")
        })?;
        // Conservative reserve for age framing, paths, entry/footer data and
        // metadata. The export still enforces its independent source limits.
        let limits = &budget_policy.export_limits;
        let reserve = limits
            .max_plaintext_bytes
            .checked_add(limits.max_plaintext_bytes / 50)
            .and_then(|n| n.checked_add(limits.max_inventory_path_bytes))
            .and_then(|n| {
                limits
                    .max_entries
                    .checked_mul(64)
                    .and_then(|extra| n.checked_add(extra))
            })
            .and_then(|n| n.checked_add(2 * 1024 * 1024))
            .and_then(|n| {
                n.checked_add(if source_enabled {
                    MAX_SOURCE_CONTEXT_BYTES as u64
                } else {
                    0
                })
            })
            .context("checkpoint reserve overflow")?;
        ensure!(
            used.checked_add(reserve)
                .is_some_and(|n| n <= budget_policy.max_stored_bytes),
            "checkpoint storage budget exhausted; retain or remove archives explicitly"
        );
        let (backups, data) = (&budget_policy.directory, engine.data_dir());
        let (with_the_backups, with_the_data) = (fs4::available_space(backups)?, fs4::available_space(data)?);
        Room {
            with_the_backups,
            with_the_data,
            // Two parts of one btrfs or ZFS have different numbers and the same free room,
            // apart from what somebody writes between the two looks.
            different_disks: on_different_disks(backups, data)? && with_the_backups.abs_diff(with_the_data) > 16_000_000,
        }
        .is_enough(reserve, engine.size_of_a_copy()?, budget_policy.min_free_bytes)
    })
    .await
    .map_err(|error| failed("storage_budget_failed", error))?;
    let gone = look_at_the_uploads(&state, policy.export_limits.copy_timeout)
        .await
        .map_err(|error| failed("checkpoint_uploads_missing", format!("{error:#}. A backup would be without them, so none was made")))?;
    job.phase = CheckpointPhase::Draining;
    manager.save(&policy, &job).await.map_err(|error| failed("receipt_persistence_failed", error))?;
    manager.show(job.clone());
    let standing_still = StandingStill::begin_within(state.clone(), policy.drain_timeout)
        .await
        .map_err(|error| failed("checkpoint_drain_failed", error))?;
    // Not saved: as long as everybody waits, nothing may wait for the disk with the
    // backups. On it, the job is still at its beginning.
    job.phase = CheckpointPhase::Copying;
    manager.show(job.clone());
    let boundary = standing_still
        .copy_database_within(policy.export_limits.copy_timeout)
        .await
        .map_err(|error| failed("checkpoint_database_failed", error))?;
    let source = manager
        .0
        .source_directory
        .as_ref()
        .map(|_| boundary.source_identity());
    let mut receipt = boundary
        .export_encrypted(
            policy.recipient.clone(),
            policy.directory.join(format!("{}.age", job.id)),
            policy.export_limits.clone(),
        )
        .await
        .map_err(|error| failed("checkpoint_copy_failed", error))?
        .map_err(|error| failed("checkpoint_copy_failed", error))?;
    say_what_is_missing(&state, &job.id, gone, std::mem::take(&mut receipt.without)).await;
    if let (Some(source), Some(directory)) = (source, manager.0.source_directory.clone()) {
        // The completed export is tied to the identity captured under both
        // guards. No caller can supply its own claims or signing bytes.
        let context = state
            .community_roster
            .sign_checkpoint_source(&source, &receipt)
            .map_err(|error| failed("source_context_signing_failed", error))?;
        let id = job.id;
        manager
            .on_the_disk(&policy, move || directory.publish(&id, &context))
            .await
            .map_err(|error| failed("source_context_publication_failed", error))?;
    }
    Ok(receipt)
}

/// How many bytes are free. A backup needs room in two places: for itself, and beside the
/// data for a copy of the database that it is made from.
struct Room {
    with_the_backups: u64,
    with_the_data: u64,
    /// For certain. Then the two do not take each other's room.
    different_disks: bool,
}

impl Room {
    fn is_enough(&self, archive: u64, copy: u64, stays_free: u64) -> Result<()> {
        let together = if self.different_disks { 0 } else { copy };
        let place = |what: &str, free: u64, needed: [u64; 3]| {
            let needed = needed.iter().try_fold(0u64, |sum, part| sum.checked_add(*part));
            let needed = needed.context("checkpoint free-space reserve overflow")?;
            ensure!(
                free >= needed,
                "the disk with {what} has {} MB free, and a backup needs {} MB there with the reserve",
                free / 1_000_000,
                needed.div_ceil(1_000_000)
            );
            Ok(())
        };
        place("the backups", self.with_the_backups, [archive, together, stays_free])?;
        // Otherwise the server itself would run out of room for what people write.
        place("the data", self.with_the_data, [copy, 0, stays_free])
    }
}

fn on_different_disks(one: &Path, other: &Path) -> Result<bool> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(fs::metadata(one)?.dev() != fs::metadata(other)?.dev())
    }
    #[cfg(not(unix))]
    {
        let _ = (one, other);
        Ok(false)
    }
}

fn directory_files(policy: &CheckpointPolicy) -> Result<Vec<PathBuf>> {
    let metadata = fs::symlink_metadata(&policy.directory)?;
    ensure!(
        metadata.is_dir() && !metadata.file_type().is_symlink(),
        "invalid checkpoint directory"
    );
    let mut files = Vec::new();
    for entry in fs::read_dir(&policy.directory)? {
        ensure!(
            files.len() < MAX_DIRECTORY_ENTRIES,
            "checkpoint directory entry limit exceeded"
        );
        let entry = entry?;
        let metadata = fs::symlink_metadata(entry.path())?;
        ensure!(
            metadata.is_file() && !metadata.file_type().is_symlink(),
            "checkpoint directory contains unsupported entries"
        );
        files.push(entry.path());
    }
    Ok(files)
}

fn verify_recorded_archive(policy: &CheckpointPolicy, job: &CheckpointJob) -> Result<()> {
    use std::io::Read;
    let receipt = job.receipt.as_ref().context("checkpoint receipt missing")?;
    let path = policy.directory.join(format!("{}.age", job.id));
    let metadata = fs::symlink_metadata(&path)?;
    ensure!(
        metadata.is_file()
            && !metadata.file_type().is_symlink()
            && metadata.len() == receipt.ciphertext_bytes
            && metadata.len() <= policy.max_stored_bytes,
        "checkpoint archive size/type differs"
    );
    let deadline = std::time::Instant::now()
        .checked_add(policy.export_limits.copy_timeout)
        .context("checkpoint verification deadline out of range")?;
    let mut file = fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut bytes = [0u8; 64 * 1024];
    loop {
        ensure!(
            std::time::Instant::now() < deadline,
            "checkpoint verification deadline elapsed"
        );
        let count = file.read(&mut bytes)?;
        if count == 0 {
            break;
        }
        hash.update(&bytes[..count]);
    }
    ensure!(
        hex::encode(hash.finalize()) == receipt.encrypted_archive_sha256,
        "checkpoint archive digest differs"
    );
    Ok(())
}

fn persist(policy: &CheckpointPolicy, job: &CheckpointJob) -> Result<()> {
    let temporary = policy
        .directory
        .join(format!(".receipt-{}", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&temporary)?;
        file.write_all(&serde_json::to_vec_pretty(job)?)?;
        file.sync_all()?;
        fs::rename(
            &temporary,
            policy.directory.join(format!("{}.json", job.id)),
        )?;
        #[cfg(unix)]
        fs::File::open(&policy.directory)?.sync_all()?;
        Ok(())
    })();
    let _ = fs::remove_file(&temporary);
    result
}

async fn status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: ConnectInfo<SocketAddr>,
) -> Response {
    if let Err(response) = crate::api::operator::operator_auth(&headers, peer) {
        return response;
    }
    let status = CheckpointStatus {
        lost_uploads: state.upload_registry.how_many_lost().await,
        ..state.checkpoint_jobs.status()
    };
    Json(status).into_response()
}
async fn start(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: ConnectInfo<SocketAddr>,
) -> Response {
    if let Err(response) = crate::api::operator::operator_auth(&headers, peer) {
        return response;
    }
    match state.checkpoint_jobs.start(Arc::clone(&state)) {
        Ok(job) => (StatusCode::ACCEPTED, Json(job)).into_response(),
        Err(StartError::Disabled) => (
            StatusCode::SERVICE_UNAVAILABLE,
            "Checkpoint export is not configured",
        )
            .into_response(),
        Err(StartError::Busy) => {
            (StatusCode::CONFLICT, "A checkpoint job is already running").into_response()
        }
    }
}
async fn source_context(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
    headers: HeaderMap,
    peer: ConnectInfo<SocketAddr>,
) -> Response {
    if let Err(response) = crate::api::operator::operator_auth(&headers, peer) {
        return response;
    }
    match state
        .checkpoint_jobs
        .source_context(
            id,
            state.community_roster.community_id().into(),
            state.config.node_id.clone(),
        )
        .await
    {
        Ok(context) => Json(context).into_response(),
        Err(_) => (
            StatusCode::NOT_FOUND,
            "Checkpoint source context is unavailable",
        )
            .into_response(),
    }
}
pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/operator/checkpoints", get(status).post(start))
        .route("/api/operator/checkpoints/", get(status).post(start))
        .route(
            "/api/operator/checkpoints/{id}/source-context",
            get(source_context),
        )
        .layer(axum::middleware::from_fn(
            |request: axum::extract::Request, next: axum::middleware::Next| async move {
                let mut response = next.run(request).await;
                response.headers_mut().insert(
                    axum::http::header::CACHE_CONTROL,
                    axum::http::HeaderValue::from_static("no-store, private"),
                );
                response
            },
        ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_backup_needs_room_in_two_places() {
        const MB: u64 = 1_000_000;
        let room = |with_the_backups, with_the_data, different_disks| Room {
            with_the_backups: with_the_backups * MB,
            with_the_data: with_the_data * MB,
            different_disks,
        };
        // An archive of 100 MB, a copy of the database of 30 MB, and 10 MB stay free.
        let enough = |room: Room| room.is_enough(100 * MB, 30 * MB, 10 * MB).map_err(|error| error.to_string());
        enough(room(110, 40, true)).unwrap();
        enough(room(140, 140, false)).unwrap();
        assert!(enough(room(109, 40, true)).unwrap_err().contains("the disk with the backups has 109 MB free"));
        let told = enough(room(5_000, 39, true)).unwrap_err();
        assert!(told.contains("the disk with the data has 39 MB free, and a backup needs 40 MB there"), "{told}");
        assert!(enough(room(139, 139, false)).unwrap_err().contains("needs 140 MB"));
        room(1, 1, true).is_enough(u64::MAX, 0, 1).unwrap_err();
    }

    /// The disk with the backups stops to answer while a job runs. Whoever has that disk in
    /// hand keeps it; here that is the test.
    #[tokio::test]
    async fn a_disk_that_does_not_answer_keeps_no_job_and_no_other_backup() {
        let temp = tempfile::tempdir().unwrap();
        let (data, uploads, directory) =
            (temp.path().join("data"), temp.path().join("uploads"), temp.path().join("backups"));
        std::fs::create_dir(&uploads).unwrap();
        std::fs::create_dir(&directory).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let mut state = AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: data.to_string_lossy().into(),
            uploads_dir: uploads.to_string_lossy().into(),
            jwt_secret: "a-key-for-tests-of-backups-only".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "backup-tests".into(),
            is_primary: true,
            server_role: crate::config::ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: data.join("blacklist.txt").to_string_lossy().into(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: Default::default(),
        })
        .await
        .unwrap();
        let policy = CheckpointPolicy {
            directory: directory.clone(),
            recipient: age::x25519::Identity::generate().to_public().to_string(),
            drain_timeout: Duration::from_millis(300),
            export_limits: LiveExportLimits {
                max_entries: 10_000,
                max_plaintext_bytes: 32 * 1024 * 1024,
                max_inventory_path_bytes: 1024 * 1024,
                copy_timeout: Duration::from_secs(2),
            },
            max_stored_bytes: 128 * 1024 * 1024,
            min_free_bytes: 1024 * 1024,
        };
        state.checkpoint_jobs = CheckpointJobs::open(Some(policy), &state.config).unwrap();
        let state = Arc::new(state);
        let jobs = state.checkpoint_jobs.clone();
        let until = |done: fn(&CheckpointStatus) -> bool| {
            let jobs = jobs.clone();
            async move {
                let looking = async {
                    while !done(&jobs.status()) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    jobs.status()
                };
                tokio::time::timeout(Duration::from_secs(20), looking).await.expect("the job ends")
            }
        };
        let over = |status: &CheckpointStatus| status.active_job_id.is_none();
        let failure = |status: CheckpointStatus| status.jobs.last().unwrap().failure_code.clone().unwrap();

        // Somebody is busy, so the job fails after its beginning was saved.
        let busy = state.instance_operations.quiesce().await.unwrap();
        jobs.start(state.clone()).unwrap();
        until(|status| status.jobs.last().unwrap().phase == CheckpointPhase::Draining).await;
        let in_hand = Arc::clone(&jobs.0.disk).acquire_owned().await.unwrap();
        assert_eq!(failure(until(over).await), "checkpoint_drain_failed");
        drop(busy);

        // The next ones are taken, end in time too, and leave no thread behind.
        for _again in 0..2 {
            jobs.start(state.clone()).unwrap();
            assert_eq!(failure(until(over).await), "storage_budget_failed");
        }
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);

        drop(in_hand);
        jobs.start(state.clone()).unwrap();
        let ready = until(over).await;
        assert_eq!(ready.jobs.last().unwrap().phase, CheckpointPhase::Ready, "{:?}", ready.jobs.last());
    }
}
