//! Local operator control for owned, bounded encrypted core checkpoint jobs.
//! This module is outside normal operation admission; it never promotes a copy.
use std::{
    collections::VecDeque,
    fs::{self, OpenOptions},
    io::Write,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use crate::{
    config::ServerConfig,
    instance_archive::source_context::{valid_job_id, validate_receipt, SourceDirectory},
    instance_archive::{LiveArchiveReceipt, LiveExportLimits},
    instance_checkpoint::InstanceCheckpointBoundary,
    state::AppState,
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

#[cfg(target_os = "linux")]
pub(crate) struct HeldReadyCapture {
    pub(crate) context: wabi_consensus::source_context::SignedSourceContext,
    pub(crate) file: fs::File,
    pub(crate) guard: ReadyCaptureGuard,
}
#[cfg(target_os = "linux")]
pub(crate) struct ReadyCaptureGuard {
    directory: Arc<SourceDirectory>,
    archive: crate::instance_archive::source_context::ArchiveLease,
    job: CheckpointJob,
    context: wabi_consensus::source_context::SignedSourceContext,
    community: String,
    node: String,
    // Release only after the actual owned publication and final checks drain.
    _permit: tokio::sync::OwnedSemaphorePermit,
}
#[cfg(target_os = "linux")]
impl ReadyCaptureGuard {
    pub(crate) fn verify(&self) -> Result<()> {
        self.archive.verify()?;
        let result = (|| {
            ensure!(
                serde_json::to_vec(&self.directory.job(&self.job.id)?)?
                    == serde_json::to_vec(&self.job)?,
                "persisted Ready capture changed"
            );
            let context = self.directory.read(&self.job.id)?;
            ensure!(context == self.context, "original source context changed");
            validate_receipt(
                &context,
                self.job.receipt.as_ref().context("missing original export receipt")?,
                &self.community,
                &self.node,
            )
        })();
        // Directory/name loss cannot be hidden by another record-read failure.
        self.archive.verify()?;
        result
    }
}

/// Trusted publisher only. A missing UI-history entry may use the original
/// private durable Ready record; a present entry remains authoritative and
/// must agree exactly. This does not expand public history or operator routes.
#[cfg(target_os = "linux")]
fn held_ready_job(
    id: &str, observed: Option<&CheckpointJob>, persisted: CheckpointJob,
) -> Result<CheckpointJob> {
    ensure!(valid_job_id(id) && persisted.schema_version == 1 && persisted.id == id,
        "persisted capture identity differs");
    if let Some(job) = observed {
        ensure!(job.phase == CheckpointPhase::Ready && job.failure_code.is_none()
            && job.receipt.is_some(), "observed checkpoint not ready");
        ensure!(serde_json::to_vec(job)? == serde_json::to_vec(&persisted)?,
            "persisted checkpoint job differs");
    }
    ensure!(persisted.phase == CheckpointPhase::Ready && persisted.failure_code.is_none()
        && persisted.receipt.is_some(), "persisted checkpoint not ready");
    Ok(persisted)
}

const HISTORY: usize = 16;
const MAX_DIRECTORY_ENTRIES: usize = 512;
const MAX_RECORD_BYTES: u64 = 64 * 1024;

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
    jobs: Mutex<JobState>,
    #[cfg(target_os = "linux")]
    peer_verification: Mutex<Option<crate::recovery_peer_jobs::PeerVerificationJobs>>,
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
    /// Configured support only; no admission, Ready or writer verdict.
    pub(crate) fn source_publication_enabled(&self) -> bool {
        self.0.policy.is_some() && self.0.source_directory.is_some()
    }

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
        policy: Option<CheckpointPolicy>,
        config: &ServerConfig,
        enabled: bool,
    ) -> Result<Self> {
        let manager = Self::open_core(policy, config, enabled)?;
        #[cfg(target_os = "linux")]
        {
            let peers = crate::recovery_peer_jobs::PeerVerificationJobs::from_environment(config, enabled)?;
            *manager.0.peer_verification.lock().unwrap_or_else(|e| e.into_inner()) = peers;
        }
        #[cfg(not(target_os = "linux"))]
        ensure!(std::env::var_os("WABI_CHECKPOINT_PEER_VERIFY_CONFIG").is_none(),
            "peer verification is supported only on Linux");
        Ok(manager)
    }

    #[cfg(target_os = "linux")]
    pub fn open_with_peer_verification(
        policy: Option<CheckpointPolicy>,
        config: &ServerConfig,
        peer_policy: crate::recovery_peer_jobs::PeerVerificationPolicy,
    ) -> Result<Self> {
        let manager = Self::open_core(policy, config, true)?;
        let peers = crate::recovery_peer_jobs::PeerVerificationJobs::open(peer_policy, config)?;
        *manager.0.peer_verification.lock().unwrap_or_else(|e| e.into_inner()) = Some(peers);
        Ok(manager)
    }

    fn open_core(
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
            jobs: Mutex::new(jobs),
            #[cfg(target_os = "linux")]
            peer_verification: Mutex::new(None),
        })))
    }

    pub fn status(&self) -> CheckpointStatus {
        let jobs = self.0.jobs.lock().unwrap_or_else(|e| e.into_inner());
        CheckpointStatus {
            enabled: self.0.policy.is_some(),
            full_instance_ready: false,
            active_job_id: jobs.active.clone(),
            jobs: jobs.history.iter().cloned().collect(),
        }
    }

    /// Owned blocking read: caller cancellation cannot drop its descriptor or
    /// pretend that completed byte verification has already stopped.
    async fn source_context(
        &self,
        id: String,
        community: String,
        node: String,
    ) -> Result<wabi_consensus::source_context::SignedSourceContext> {
        self.source_capture(id, community, node).await.map(|(context, _)| context)
    }

    async fn source_capture(
        &self,
        id: String,
        community: String,
        node: String,
    ) -> Result<(wabi_consensus::source_context::SignedSourceContext, LiveArchiveReceipt)> {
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
            Ok((context, receipt))
        })
        .await?
    }

    /// Trusted configured publisher only. The operator selects a Ready UUID;
    /// source identity, path, receipt and key come from actual server state.
    /// The returned guard must remain owned through publication and drain.
    #[cfg(target_os = "linux")]
    pub(crate) async fn held_ready_capture(
        &self,
        id: String,
        community: String,
        node: String,
        max_capture_bytes: u64,
        timeout: Duration,
    ) -> Result<HeldReadyCapture> {
        let deadline = std::time::Instant::now().checked_add(timeout)
            .context("invalid source-read deadline")?;
        ensure!(!timeout.is_zero() && timeout <= Duration::from_secs(30),
            "invalid source-read deadline");
        ensure!(valid_job_id(&id), "invalid checkpoint job ID");
        ensure!(max_capture_bytes > 0, "invalid publication archive budget");
        let directory = self.0.source_directory.clone().context("source context disabled")?;
        let policy = self.0.policy.clone().context("checkpoints disabled")?;
        let observed = self.0.jobs.lock().unwrap_or_else(|e| e.into_inner())
            .history.iter().find(|job| job.id == id).cloned();
        if let Some(job) = &observed {
            ensure!(job.phase == CheckpointPhase::Ready && job.failure_code.is_none()
                && job.receipt.is_some(), "checkpoint not ready");
        }
        let permit = self.0.source_reads.clone().try_acquire_owned()
            .map_err(|_| anyhow::anyhow!("source read already active"))?;
        // Cancellation drops the awaiting handle, never the actual blocking
        // verification or its permit. An unobserved result releases its guard.
        tokio::task::spawn_blocking(move || {
            directory.verify_owned_root()?;
            let result = (|| {
            ensure!(std::time::Instant::now() < deadline, "source-read deadline elapsed");
            let job = held_ready_job(&id, observed.as_ref(), directory.job(&id)?)?;
            let receipt = job.receipt.clone().context("missing export receipt")?;
            let context = directory.read(&id)?;
            validate_receipt(&context, &receipt, &community, &node)?;
            let (file, archive) = directory.verified_archive_with_lease(
                &id,
                &receipt,
                policy.max_stored_bytes.min(max_capture_bytes),
                policy.export_limits.copy_timeout.min(deadline
                    .checked_duration_since(std::time::Instant::now())
                    .context("source-read deadline elapsed")?),
            )?;
            let guard = ReadyCaptureGuard {
                directory: directory.clone(), archive, job, context: context.clone(), community, node,
                _permit: permit,
            };
            guard.verify()?;
            Ok(HeldReadyCapture { context, file, guard })
            })();
            directory.verify_owned_root()?;
            ensure!(std::time::Instant::now() < deadline, "source-read deadline elapsed");
            result
        }).await?
    }

    /// Stop admission and drain actual owned peer IO before runtime teardown.
    pub async fn shutdown_peer_verification(&self) {
        #[cfg(target_os = "linux")]
        {
            let peers = self.0.peer_verification.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(peers) = peers { peers.shutdown().await; }
        }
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
            let mut finished = running;
            finished.finished_at_unix_ms = Some(now_ms());
            match result {
                Ok(Ok(receipt)) => {
                    finished.phase = CheckpointPhase::Ready;
                    finished.receipt = Some(receipt);
                }
                Ok(Err(code)) => {
                    finished.phase = CheckpointPhase::Failed;
                    finished.failure_code = Some(code.into());
                }
                Err(_) => {
                    finished.phase = CheckpointPhase::Failed;
                    finished.failure_code = Some("worker_interrupted".into());
                }
            }
            // No journal was allocated when the initial resource reserve was
            // refused. Persisting those refusals would itself bypass the disk
            // and directory ceilings with an unlimited stream of failed jobs.
            if finished.failure_code.as_deref() != Some("storage_budget_failed") {
                let persisted = finished.clone();
                if !tokio::task::spawn_blocking(move || persist(&policy, &persisted))
                    .await
                    .is_ok_and(|result| result.is_ok())
                {
                    finished.phase = CheckpointPhase::Failed;
                    finished.failure_code = Some("receipt_persistence_failed".into());
                }
            }
            let mut jobs = manager.0.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(slot) = jobs.history.iter_mut().find(|job| job.id == finished.id) {
                *slot = finished;
            }
            jobs.active = None;
        });
        Ok(job)
    }

    async fn phase(
        &self,
        policy: CheckpointPolicy,
        mut job: CheckpointJob,
        phase: CheckpointPhase,
    ) -> std::result::Result<(), &'static str> {
        job.phase = phase;
        let persisted = job.clone();
        tokio::task::spawn_blocking(move || persist(&policy, &persisted))
            .await
            .map_err(|_| "receipt_persistence_failed")?
            .map_err(|_| "receipt_persistence_failed")?;
        let mut jobs = self.0.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = jobs.history.iter_mut().find(|slot| slot.id == job.id) {
            *slot = job;
        }
        Ok(())
    }
}

async fn execute(
    manager: CheckpointJobs,
    state: Arc<AppState>,
    policy: CheckpointPolicy,
    job: CheckpointJob,
) -> std::result::Result<LiveArchiveReceipt, &'static str> {
    let budget_policy = policy.clone();
    let source_enabled = manager.0.source_directory.is_some();
    tokio::task::spawn_blocking(move || {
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
                    wabi_consensus::source_context::MAX_SOURCE_CONTEXT_BYTES as u64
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
        ensure!(
            fs4::available_space(&budget_policy.directory)?
                >= reserve
                    .checked_add(budget_policy.min_free_bytes)
                    .context("checkpoint free-space reserve overflow")?,
            "checkpoint disk headroom is insufficient"
        );
        Ok::<_, anyhow::Error>(())
    })
    .await
    .map_err(|_| "storage_budget_failed")?
    .map_err(|_| "storage_budget_failed")?;
    manager
        .phase(policy.clone(), job.clone(), CheckpointPhase::Draining)
        .await?;
    let boundary =
        InstanceCheckpointBoundary::prepare_with_timeout(state.clone(), policy.drain_timeout)
            .await
            .map_err(|_| "checkpoint_drain_failed")?;
    manager
        .phase(policy.clone(), job.clone(), CheckpointPhase::Copying)
        .await?;
    let source = manager
        .0
        .source_directory
        .as_ref()
        .map(|_| boundary.source_identity());
    let receipt = boundary
        .export_encrypted(
            policy.recipient,
            policy.directory.join(format!("{}.age", job.id)),
            policy.export_limits,
        )
        .await
        .map_err(|_| "checkpoint_copy_failed")?
        .map_err(|_| "checkpoint_copy_failed")?;
    if let (Some(source), Some(directory)) = (source, manager.0.source_directory.clone()) {
        // The completed export is tied to the identity captured under both
        // guards. No caller can supply its own claims or signing bytes.
        let context = state
            .community_roster
            .sign_checkpoint_source(&source, &receipt)
            .map_err(|_| "source_context_signing_failed")?;
        let id = job.id;
        tokio::task::spawn_blocking(move || directory.publish(&id, &context))
            .await
            .map_err(|_| "source_context_publication_failed")?
            .map_err(|_| "source_context_publication_failed")?;
    }
    Ok(receipt)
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
    Json(state.checkpoint_jobs.status()).into_response()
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
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PeerVerificationRequest {
    capture_job_id: String,
    peer_node_id: u64,
    manifest_sha256: String,
}

async fn peer_verification_status(
    State(state): State<Arc<AppState>>, headers: HeaderMap, peer: ConnectInfo<SocketAddr>,
) -> Response {
    if let Err(response) = crate::api::operator::operator_auth(&headers, peer) { return response; }
    #[cfg(target_os = "linux")]
    {
        let peers = state.checkpoint_jobs.0.peer_verification.lock().unwrap_or_else(|e| e.into_inner()).clone();
        Json(peers.map(|peers| peers.status()).unwrap_or_else(crate::recovery_peer_jobs::PeerVerificationStatus::disabled))
            .into_response()
    }
    #[cfg(not(target_os = "linux"))]
    { let _ = state; Json(serde_json::json!({"enabled":false,"accepting":false,"statusLifetime":"current_process",
        "fullInstanceReady":false,"canonicalWriterPermitted":false,"jobs":[]})).into_response() }
}

async fn start_peer_verification(
    State(state): State<Arc<AppState>>, headers: HeaderMap, peer: ConnectInfo<SocketAddr>,
    body: Result<Json<PeerVerificationRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    // Who is asking is checked before the body is looked at, so a caller
    // without the secret learns nothing about what the command expects.
    if let Err(response) = crate::api::operator::operator_auth(&headers, peer) { return response; }
    let input = match body { Ok(Json(input)) => input, Err(rejection) => return rejection.into_response() };
    #[cfg(target_os = "linux")]
    {
        let peers = state.checkpoint_jobs.0.peer_verification.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let Some(peers) = peers else { return (StatusCode::SERVICE_UNAVAILABLE, "Peer verification is disabled").into_response() };
        let capture = state.checkpoint_jobs.source_capture(input.capture_job_id.clone(),
            state.community_roster.community_id().into(), state.config.node_id.clone()).await;
        let Ok((context, receipt)) = capture else { return (StatusCode::NOT_FOUND, "Ready checkpoint source is unavailable").into_response() };
        match peers.start(input.capture_job_id, input.peer_node_id, input.manifest_sha256,
            context, receipt, state.community_roster.community_id()) {
            Ok(job) => (StatusCode::ACCEPTED, Json(job)).into_response(),
            Err(crate::recovery_peer_jobs::StartError::Busy) => (StatusCode::CONFLICT, "Peer verification is already active").into_response(),
            Err(crate::recovery_peer_jobs::StartError::Closed) => (StatusCode::SERVICE_UNAVAILABLE, "Peer verification is stopping").into_response(),
            Err(crate::recovery_peer_jobs::StartError::Refused) => (StatusCode::BAD_REQUEST, "Peer verification binding refused").into_response(),
        }
    }
    #[cfg(not(target_os = "linux"))]
    { let _ = (state, input); (StatusCode::NOT_IMPLEMENTED, "Peer verification requires Linux").into_response() }
}

// Original capture IDs only. The trusted startup file owns all policy.
const MAX_PUBLICATION_REQUEST_BYTES: usize = 1024;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PublicationRequest {
    capture_job_id: String,
}
fn publication_request(bytes: &[u8]) -> std::result::Result<String, ()> {
    if bytes.len() > MAX_PUBLICATION_REQUEST_BYTES { return Err(()); }
    let input: PublicationRequest = serde_json::from_slice(bytes).map_err(|_| ())?;
    if !valid_job_id(&input.capture_job_id) { return Err(()); }
    Ok(input.capture_job_id)
}
fn disabled_publication_status() -> serde_json::Value {
    serde_json::json!({
        "scope": "experimental_checkpoint_publication",
        "enabled": false, "accepting": false,
        "statusLifetime": "current_process", "historyIsDurable": false,
        "activeCaptureId": null, "jobs": [],
        "fullInstanceReady": false, "canonicalWriterPermitted": false,
    })
}
async fn publication_status(
    State(state): State<Arc<AppState>>, headers: HeaderMap, peer: ConnectInfo<SocketAddr>,
) -> Response {
    if let Err(response) = crate::api::operator::operator_auth(&headers, peer) {
        return response;
    }
    #[cfg(target_os = "linux")]
    if let Some(publisher) = &state.recovery_publication {
        let Ok(mut status) = serde_json::to_value(publisher.status()) else {
            return (StatusCode::INTERNAL_SERVER_ERROR, "Publication status unavailable").into_response();
        };
        status["scope"] = "experimental_checkpoint_publication".into();
        status["historyIsDurable"] = false.into();
        return Json(status).into_response();
    }
    let _ = state;
    Json(disabled_publication_status()).into_response()
}
#[cfg(target_os = "linux")]
fn publication_refusal(error: crate::recovery_publication_jobs::StartError) -> Response {
    use crate::recovery_publication_jobs::StartError;
    match error {
        StartError::Busy => (StatusCode::CONFLICT, "Publication is already active").into_response(),
        StartError::Closed => (StatusCode::SERVICE_UNAVAILABLE, "Publication is stopping").into_response(),
        StartError::Refused => (StatusCode::BAD_REQUEST, "Original publication binding refused").into_response(),
        StartError::Indeterminate => (StatusCode::SERVICE_UNAVAILABLE, "Publication admission is indeterminate; inspect the original capture job").into_response(),
    }
}
// This operator control bypasses the ordinary API timeout. Body reading
// starts after auth, has its own deadline, and acquires no source/runtime job.
async fn publication_body(
    body: axum::body::Body, timeout: Duration,
) -> std::result::Result<axum::body::Bytes, Response> {
    match tokio::time::timeout(timeout, axum::body::to_bytes(body, MAX_PUBLICATION_REQUEST_BYTES)).await {
        Ok(Ok(bytes)) => Ok(bytes),
        Ok(Err(_)) => Err((StatusCode::PAYLOAD_TOO_LARGE,
            "Publication body unavailable or exceeds limit").into_response()),
        Err(_) => Err((StatusCode::REQUEST_TIMEOUT,
            "Publication body deadline elapsed").into_response()),
    }
}
async fn start_publication(
    State(state): State<Arc<AppState>>, peer: ConnectInfo<SocketAddr>,
    request: axum::extract::Request,
) -> Response {
    // Authenticate before reading/parsing the body, checking status, source
    // acquisition, or queuing any runtime/admitted job.
    if let Err(response) = crate::api::operator::operator_auth(request.headers(), peer) {
        return response;
    }
    #[cfg(target_os = "linux")]
    {
        let Some(publisher) = &state.recovery_publication else {
            return (StatusCode::SERVICE_UNAVAILABLE, "Publication is not configured").into_response();
        };
        if !request.headers().get(axum::http::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.split(';').next().unwrap_or("").trim()
                .eq_ignore_ascii_case("application/json"))
        {
            return (StatusCode::UNSUPPORTED_MEDIA_TYPE, "Publication requires application/json").into_response();
        }
        let bytes = match publication_body(request.into_body(), Duration::from_secs(5)).await {
            Ok(bytes) => bytes,
            Err(response) => return response,
        };
        let Ok(capture) = publication_request(&bytes) else {
            return (StatusCode::BAD_REQUEST, "Only an original canonical captureJobId is accepted").into_response();
        };
        match publisher.start(capture, Arc::clone(&state)).await {
            Ok(job) => (StatusCode::ACCEPTED, Json(job)).into_response(),
            Err(error) => publication_refusal(error),
        }
    }
    #[cfg(not(target_os = "linux"))]
    { let _ = (state, request); (StatusCode::NOT_IMPLEMENTED, "Publication requires Linux").into_response() }
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/operator/checkpoints", get(status).post(start))
        .route("/api/operator/checkpoints/", get(status).post(start))
        .route("/api/operator/checkpoints/peer-verifications", get(peer_verification_status).post(start_peer_verification))
        .route("/api/operator/checkpoints/publications", get(publication_status).post(start_publication))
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

#[cfg(all(test, target_os = "linux"))]
mod held_ready_history_tests {
    use super::*;

    fn ready() -> CheckpointJob {
        // Synthetic job/receipt eligibility fixture, not a signed source,
        // genuine encrypted archive or publication acceptance.
        CheckpointJob {
            schema_version: 1,
            id: "00112233-4455-6677-8899-aabbccddeeff".into(),
            phase: CheckpointPhase::Ready, started_at_unix_ms: 1,
            finished_at_unix_ms: Some(2), failure_code: None,
            receipt: Some(LiveArchiveReceipt {
                schema_version: 1, applied_commit_seq: 16,
                commit_prefix_fingerprint: "ab".repeat(32),
                file_count: 1, directory_count: 1, plaintext_file_bytes: 3,
                ciphertext_bytes: 3, inventory_sha256: "cd".repeat(32),
                encrypted_archive_sha256: "ef".repeat(32), full_instance_ready: false,
            }),
        }
    }

    #[test]
    fn absent_bounded_history_uses_only_original_persisted_ready_record() {
        let original = ready();
        let job = held_ready_job(&original.id, None, original.clone()).unwrap();
        assert_eq!(serde_json::to_vec(&job).unwrap(), serde_json::to_vec(&original).unwrap());
        assert!(held_ready_job("11223344-5566-7788-99aa-bbccddeeff00", None, original).is_err());
    }

    #[test]
    fn present_nonready_or_failed_history_cannot_be_bypassed_by_ready_disk_record() {
        for phase in [CheckpointPhase::Queued, CheckpointPhase::Draining,
            CheckpointPhase::Copying, CheckpointPhase::Failed] {
            let persisted = ready();
            let mut observed = persisted.clone(); observed.phase = phase;
            assert!(held_ready_job(&persisted.id, Some(&observed), persisted.clone()).is_err());
        }
        let persisted = ready();
        let mut observed = persisted.clone(); observed.failure_code = Some("failed".into());
        assert!(held_ready_job(&persisted.id, Some(&observed), persisted.clone()).is_err());
        observed = persisted.clone(); observed.receipt = None;
        assert!(held_ready_job(&persisted.id, Some(&observed), persisted.clone()).is_err());
    }

    #[test]
    fn present_ready_history_requires_unchanged_persisted_record_and_receipt() {
        let observed = ready();
        let mut persisted = observed.clone(); persisted.finished_at_unix_ms = Some(3);
        assert!(held_ready_job(&observed.id, Some(&observed), persisted).is_err());
        let mut persisted = observed.clone(); persisted.receipt.as_mut().unwrap().ciphertext_bytes += 1;
        assert!(held_ready_job(&observed.id, Some(&observed), persisted).is_err());
        assert!(held_ready_job(&observed.id, Some(&observed), observed.clone()).is_ok());
    }

    #[test]
    fn persisted_fallback_refuses_failed_nonready_missing_receipt_or_unknown_schema() {
        let id = ready().id;
        for fault in 0..4 {
            let mut persisted = ready();
            match fault {
                0 => persisted.phase = CheckpointPhase::Failed,
                1 => persisted.failure_code = Some("failed".into()),
                2 => persisted.receipt = None,
                _ => persisted.schema_version = 2,
            }
            assert!(held_ready_job(&id, None, persisted).is_err());
        }
    }
}

#[cfg(test)]
mod publication_operator_tests {
    use super::*;

    #[test]
    fn publication_request_keeps_only_exact_canonical_original_identity() {
        let id = "00112233-4455-6677-8899-aabbccddeeff";
        let body = serde_json::json!({"captureJobId": id});
        assert_eq!(publication_request(&serde_json::to_vec(&body).unwrap()).unwrap(), id);
        for invalid in ["", "../capture", "00112233445566778899aabbccddeeff",
            "00112233-4455-6677-8899-AABBCCDDEEFF"] {
            assert!(publication_request(&serde_json::to_vec(&serde_json::json!({
                "captureJobId": invalid,
            })).unwrap()).is_err());
        }
    }

    #[test]
    fn publication_request_refuses_unknown_duplicate_missing_and_oversized_input() {
        let id = "00112233-4455-6677-8899-aabbccddeeff";
        for key in ["path", "policy", "peers", "nodeId", "manifestSha256", "identityDirectory"] {
            let mut body = serde_json::json!({"captureJobId": id});
            body[key] = serde_json::json!("untrusted");
            assert!(publication_request(&serde_json::to_vec(&body).unwrap()).is_err());
        }
        let duplicate = format!("{{\"captureJobId\":\"{id}\",\"captureJobId\":\"{id}\"}}");
        for bytes in [duplicate.as_bytes(), b"{}", b"[]", b"null", b"{bad"] {
            assert!(publication_request(bytes).is_err());
        }
        assert!(publication_request(&vec![b' '; MAX_PUBLICATION_REQUEST_BYTES + 1]).is_err());
    }

    #[tokio::test]
    async fn publication_body_refuses_actual_stalled_or_oversized_stream_before_admission() {
        use axum::body::{Body, Bytes};
        let stalled = Body::from_stream(futures::stream::pending::<
            std::result::Result<Bytes, std::io::Error>>());
        let response = tokio::time::timeout(Duration::from_secs(1),
            publication_body(stalled, Duration::from_millis(1)))
            .await.expect("actual body deadline must complete").unwrap_err();
        assert_eq!(response.status(), StatusCode::REQUEST_TIMEOUT);
        let response = publication_body(
            Body::from(vec![b' '; MAX_PUBLICATION_REQUEST_BYTES + 1]), Duration::from_secs(1))
            .await.unwrap_err();
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let bytes = publication_body(Body::from("{}"), Duration::from_secs(1)).await.unwrap();
        assert_eq!(bytes.as_ref(), b"{}");
    }

    #[test]
    fn disabled_publication_is_truthfully_process_local_without_source_or_permissions() {
        let status = disabled_publication_status();
        assert_eq!(status["enabled"], false);
        assert_eq!(status["accepting"], false);
        assert_eq!(status["statusLifetime"], "current_process");
        assert_eq!(status["historyIsDurable"], false);
        assert_eq!(status["fullInstanceReady"], false);
        assert_eq!(status["canonicalWriterPermitted"], false);
        assert_eq!(status["jobs"], serde_json::json!([]));
        for key in ["sourceContext", "identity", "directory", "policy", "secret", "peers"] {
            assert!(status.get(key).is_none());
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn publication_admission_refusals_are_explicit_and_not_success() {
        use crate::recovery_publication_jobs::StartError;
        for (error, expected) in [(StartError::Busy, StatusCode::CONFLICT),
            (StartError::Closed, StatusCode::SERVICE_UNAVAILABLE),
            (StartError::Refused, StatusCode::BAD_REQUEST)] {
            assert_eq!(publication_refusal(error).status(), expected);
        }
    }

    #[tokio::test]
    async fn full_router_publication_denials_precede_body_and_job_admission_during_pause() {
        use crate::config::{LoreAddonConfig, ServerRole};
        use axum::{body::{to_bytes, Body}, http::Request};
        use tower::ServiceExt;
        // No environment mutation or live operator policy. This is an actual
        // disposable AppState/router denial seam, not configured publication.
        for variable in ["WABIDB_ROOT_KEY", "WABIDB_PEER_ENDPOINT", "WABI_CHECKPOINT_DIR",
            "WABI_CHECKPOINT_RECIPIENT", "WABI_CHECKPOINT_SOURCE_CONTEXT",
            "WABI_CHECKPOINT_PEER_VERIFY_CONFIG", "WABI_RECOVERY_PUBLISHER_CONFIG"] {
            assert!(std::env::var_os(variable).is_none(), "isolated fixture requires absent {variable}");
        }
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let uploads = root.path().join("uploads");
        std::fs::create_dir_all(&uploads).unwrap();
        let state = Arc::new(AppState::new(ServerConfig {
            host: "127.0.0.1".into(), port: 0,
            data_dir: data.to_string_lossy().into(), uploads_dir: uploads.to_string_lossy().into(),
            jwt_secret: "isolated-publication-operator-fixture-key".into(),
            turn_enabled: false, turn_uri: None, turn_secret: None,
            node_id: "publication-operator-fixture".into(), is_primary: true,
            server_role: ServerRole::Authority, authority_url: None,
            admin_user_ids: vec![], blacklist_file: data.join("blacklist.txt").to_string_lossy().into(),
            max_body_size: None, mesh_enabled: false, mesh_peers: vec![],
            lore: LoreAddonConfig::default(),
        }).await.unwrap());
        let app = crate::app_router::build_operator_router(Arc::clone(&state));
        let pause = state.instance_operations.quiesce().await.unwrap();
        for (method, peer, secret) in [("GET", "127.0.0.1:33031", None),
            ("POST", "127.0.0.1:33032", None),
            ("GET", "100.64.0.30:33033", Some("fixture-denial")),
            ("POST", "100.64.0.30:33034", Some("fixture-denial")),
            ("POST", "[::1]:33035", None)] {
            let mut request = Request::builder().method(method)
                .uri("/api/operator/checkpoints/publications")
                .header("content-type", "application/json");
            if let Some(secret) = secret { request = request.header("x-operator-secret", secret); }
            let mut request = request.body(Body::from("{malformed")).unwrap();
            request.extensions_mut().insert(ConnectInfo(peer.parse::<SocketAddr>().unwrap()));
            let response = tokio::time::timeout(Duration::from_secs(2), app.clone().oneshot(request))
                .await.expect("operator controls must remain outside checkpoint pause").unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            assert_eq!(response.headers().get(axum::http::header::CACHE_CONTROL).unwrap(), "no-store, private");
            let body = to_bytes(response.into_body(), 4096).await.unwrap();
            assert!(!String::from_utf8_lossy(&body).contains("Publication body"));
            assert!(state.checkpoint_jobs.status().active_job_id.is_none());
        }
        drop(pause);
        let io = state.sio.write().unwrap().take();
        if let Some(io) = io { io.close().await; }
        state.checkpoint_jobs.shutdown_peer_verification().await;
        state.tailcat.shutdown().await;
        drop(app);
    }
}
