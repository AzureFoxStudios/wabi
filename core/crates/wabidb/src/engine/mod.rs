//! Engine startup and bootstrap.
//!
//! The `WabiDbEngine` is the main entry point for the storage engine.
//! Opening an engine involves: validating the data directory, acquiring
//! a lock file, loading the bootstrap key, reading/writing the storage
//! manifest, and initializing the commit sequencer, projection dispatcher,
//! and linearizability barrier.

pub mod locks;
pub mod checkpoint;
pub mod core_projections;
pub(crate) mod incomplete_log;
pub mod key_check;
pub mod node_identity;
pub mod offline_inspect;
pub(crate) mod quarantine;
pub mod replay;
pub mod wabi_store;

#[cfg(test)]
mod core_projections_tests;
#[cfg(test)]
mod process_lock_tests;

use crate::commit_index::batcher::{new_batcher, BatcherHandle};
use crate::commit_index::record::CommitIndexEntry;
use crate::crypto::bootstrap::{load_bootstrap_key, BootstrapSource};
use crate::crypto::stream_key_registry::StreamKeyRegistry;
use crate::engine::locks::{spawn_projection_dispatcher_with_lock, ProjectionState, SequencerPermit};
use crate::projections::read_model::FileState;
use crate::projections::read_model::explain_failed_start;
use crate::error::{ErrorCategory, Result, WabiError};
use crate::projections::barrier::LinearizabilityBarrier;
use crate::projections::handler::DispatchTable;
use crate::replication::{new_noop_transport, SyncTransport};
use crate::sequencer::run_command::{run_command as submit_command_inner, CommitSequencer};
use crate::sequencer::types::{CommandCommit, CommandOutcome};
use crate::storage::fsync::{create_dir_durable, fsync_dir};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, RwLock, Semaphore};

const WRITER_FENCE_MARKER: &str = "writer-fenced-v1";
const ACTIVATION_PENDING_MARKER: &str = "activation-pending-v1";
pub const LIVE_CHECKPOINT_MARKER: &str = "live-checkpoint-v1";

/// Configuration for opening a `WabiDbEngine`.
#[derive(Debug, Clone)]
pub struct WabiDbConfig {
    /// The data directory. Will be created if it doesn't exist.
    pub data_dir: PathBuf,

    /// Where to load the bootstrap key from.
    pub bootstrap_source: BootstrapSource,

    /// The Argon2id salt (for passphrase-based bootstrap). If `None`, a fresh
    /// salt is generated when the data dir is empty.
    pub bootstrap_salt: Option<[u8; 16]>,

    /// If `true`, allow the engine to start with an empty data dir (initializing
    /// a fresh manifest). If `false`, refuse to start on an empty data dir.
    pub allow_init: bool,

    /// Optional replication configuration. When `Some`, the engine will spawn
    /// a background sync worker that periodically sends missing commits to a
    /// fenced peer after checking its applied position.
    pub replication_config: Option<crate::replication::config::ReplicationConfig>,

    /// Transport implementation for replication. Required when
    /// `replication_config` is set; `None` is single-node mode.
    pub sync_transport: Option<std::sync::Arc<dyn SyncTransport>>,

    /// Retained for source compatibility. Advisory locks no longer use a
    /// boot wallclock or filesystem timestamps; this field is ignored.
    #[doc(hidden)]
    pub test_boot_wallclock_override: Option<std::time::SystemTime>,

    /// Open data whose stored records the root key does not open. Only for an
    /// operator whose original key is lost for good: what the saved projections
    /// hold stays readable, but nothing can be rebuilt from the old log. Without
    /// it such an open is refused with [`WabiError::WrongRootKey`]; see
    /// [`key_check`].
    pub accept_unmatched_root_key: bool,

    /// Account numbers that files outside the engine name. An account is
    /// numbered by the commit that made it, so when only the database is put
    /// back from a backup, such a number must not go to somebody else: commits
    /// continue above the highest. One that lies further than
    /// [`PLAUSIBLE_AHEAD`] above the newest entry is a typing error, or somebody's
    /// invention, and is not followed.
    pub numbers_in_use: Vec<u64>,
}

impl WabiDbConfig {
    /// Create a config with all defaults.
    pub fn new(data_dir: PathBuf, bootstrap_source: BootstrapSource) -> Self {
        Self {
            data_dir,
            bootstrap_source,
            bootstrap_salt: None,
            allow_init: false,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        }
    }

    /// Create a config that uses the env-var bootstrap source.
    pub fn from_env_var(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            bootstrap_source: BootstrapSource::EnvVar,
            bootstrap_salt: None,
            allow_init: false,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        }
    }

    /// Create a config that uses the passphrase bootstrap source.
    pub fn from_passphrase(data_dir: PathBuf, passphrase: String, salt: [u8; 16]) -> Self {
        Self {
            data_dir,
            bootstrap_source: BootstrapSource::Passphrase { passphrase, salt },
            bootstrap_salt: Some(salt),
            allow_init: false,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        }
    }
}

/// See [`WabiDbConfig::numbers_in_use`].
pub const PLAUSIBLE_AHEAD: u64 = 10_000_000;

/// The main WabiDB engine. Holds all runtime components: sequencer,
/// projection state, dispatcher, subscription engine, and lock-file tracking.
pub struct WabiDbEngine {
    /// Selected and validated before startup; commands cannot replace it.
    local_node_id: String,
    /// The data directory path.
    data_dir: PathBuf,
    /// The loaded bootstrap key (32 bytes). Held in memory only; never persisted.
    bootstrap_key: [u8; 32],
    /// Dispatch table mapping event types to projection handlers.
    dispatch_table: Arc<DispatchTable>,
    /// Projection state (lock-free skip maps for each index).
    projection_state: Arc<ProjectionState>,
    /// Linearizability barrier for read-after-write consistency.
    barrier: Arc<LinearizabilityBarrier>,
    /// Sequencer handle for submitting commands.
    sequencer: Option<CommitSequencer>,
    /// Join handle for the sequencer task. Kept alive for the engine's lifetime.
    _sequencer_handle: Option<tokio::task::JoinHandle<Result<()>>>,
    /// Background disk-writer joins permit exact draining before test handoff.
    _batcher_handle: Option<tokio::task::JoinHandle<Result<()>>>,
    _dispatcher_handle: Option<tokio::task::JoinHandle<()>>,
    /// Stream key registry. Shared between the sequencer task and external
    /// code (so callers can register keys for new streams).
    key_registry: Arc<tokio::sync::Mutex<StreamKeyRegistry>>,
    /// Exclusive advisory lock, also retained by every background disk writer.
    _process_lock: Option<Arc<std::fs::File>>,
    /// Replication transport (noop in single-node mode).
    sync_transport: Arc<dyn SyncTransport>,
    /// Batcher handle for replicated entries (segment shipping from peers).
    replication_batcher: Option<BatcherHandle>,
    /// Serialize inbound commits and stop after an on-disk commit cannot be
    /// applied in memory; a restart must replay before receiving more data.
    replication_ingest: Arc<tokio::sync::Mutex<()>>,
    replication_poisoned: AtomicBool,
    /// The commit `write_last_snapshot` covered, plus one; 0 when it did not run.
    last_snapshot: std::sync::atomic::AtomicU64,
    /// Join handle for the background sync worker.
    _sync_handle: Option<tokio::task::JoinHandle<()>>,
    /// Held across each complete local commit window; an operator fence takes
    /// the write lock and waits for all earlier acknowledgments to settle.
    write_fence: Arc<RwLock<bool>>,
    /// Set only after the writer-fenced marker has been observed at startup
    /// or its file and parent directory have synced successfully.
    durable_writer_fence: AtomicBool,
    /// Why the sequencer stopped, when it did.
    halted: Arc<std::sync::Mutex<Option<String>>>,
    /// The domain modules this engine was opened with (`crate::domain_modules`).
    domain_modules: Vec<crate::domain_modules::DomainModule>,
}

impl std::fmt::Debug for WabiDbEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WabiDbEngine")
            .field("data_dir", &self.data_dir)
            .field("bootstrap_key", &"[redacted]")
            .field("dispatch_table", &self.dispatch_table)
            .field("projection_state", &self.projection_state)
            .field("barrier", &self.barrier)
            .field("sequencer", &self.sequencer)
            .finish_non_exhaustive()
    }
}

impl WabiDbEngine {
    /// Open the engine.
    ///
    /// Performs, in order:
    /// 1. Validates / creates the data directory.
    /// 2. Exclusively locks the persistent `$DATA_DIR/.lock` inode.
    /// 3. Loads the bootstrap key.
    /// 4. Reads or writes a minimal storage manifest.
    /// 5. Initializes the stream key registry (empty; persistence deferred).
    /// 6. Builds the projection dispatch table.
    /// 7. Creates the projection state, barrier, and dispatcher.
    /// 8. Creates the commit-index batcher.
    /// 9. Spawns the sequencer task with all components wired together.
    ///
    /// # Errors
    ///
    /// - `WabiError::Io` if filesystem operations fail.
    /// - `WabiError::AlreadyRunning` if the data dir is locked by another instance.
    /// - `WabiError::KeychainUnavailable` if OS keychain is requested (stub).
    /// - `WabiError::Validation` if the bootstrap source is invalid.
    /// - `WabiError::WrongRootKey` if the key is not the key of this data.
    pub async fn open(config: WabiDbConfig) -> Result<Self> {
        Self::open_with_node_id(config, node_identity::DEFAULT_NODE_ID.into()).await
    }

    /// Select the local writer identity before any file mutation, replay or
    /// worker startup. Keep this operator-configured identity stable across
    /// restarts; it does not grant a distributed lease or enable another writer.
    pub async fn open_with_node_id(config: WabiDbConfig, local_node_id: String) -> Result<Self> {
        Self::open_with_modules(config, local_node_id, Vec::new()).await
    }

    /// [`Self::open_with_node_id`] with domain modules: projections over
    /// their own event types, supplied by crates outside the engine. See
    /// [`crate::domain_modules`] for what a module is given and what it must
    /// keep to. Fails before touching the data directory if a module is
    /// malformed or names an event type that is already taken.
    pub async fn open_with_modules(
        config: WabiDbConfig,
        local_node_id: String,
        modules: Vec<crate::domain_modules::DomainModule>,
    ) -> Result<Self> {
        crate::domain_modules::validate(&modules)?;
        // Also refuses a module event type that a core projection handles.
        build_type_registry(&modules)?;
        node_identity::validate(&local_node_id)?;
        if let Some(ref replication) = config.replication_config {
            replication.validate()?;
        }
        if config.replication_config.is_some() && config.sync_transport.is_none() {
            return Err(WabiError::Validation {
                command: "open_replicated_engine".into(),
                reason: "replication configuration requires an explicit transport".into(),
            });
        }
        let data_dir = &config.data_dir;

        // 1. Validate / create data directory
        if !data_dir.exists() {
            if config.allow_init {
                tokio::fs::create_dir_all(data_dir)
                    .await
                    .map_err(|e| WabiError::Corrupt {
                        location: format!("data dir create: {}", data_dir.display()),
                        detail: format!("create_dir_all failed: {e}"),
                    })?;
            } else {
                return Err(WabiError::Corrupt {
                    location: format!("data dir: {}", data_dir.display()),
                    detail: "does not exist; pass allow_init=true to create".into(),
                });
            }
        }

        // 2. The OS owns exclusion. Keep this guard through all startup errors
        // and transfer it to the engine and its disk writers on success.
        let lock_path = data_dir.join(".lock");
        let process_lock = acquire_lock_file(&lock_path).await?;
        fsync_dir(data_dir).await?;

        // Any marker, including one left by an interrupted fence write,
        // disables local commits. A restored copy of a fenced node must not
        // silently become writable merely because it starts on a new host.
        let mut initially_fenced = false;
        let mut durable_writer_fence = false;
        for marker in [WRITER_FENCE_MARKER, ACTIVATION_PENDING_MARKER, LIVE_CHECKPOINT_MARKER] {
            match tokio::fs::symlink_metadata(data_dir.join(marker)).await {
                Ok(metadata) => {
                    initially_fenced = true;
                    if marker == WRITER_FENCE_MARKER
                        && metadata.is_file()
                        && !metadata.file_type().is_symlink()
                    {
                        durable_writer_fence = true;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(WabiError::Io(error)),
            }
        }
        let write_fence = Arc::new(RwLock::new(initially_fenced));

        // 3. Load the bootstrap key
        let bootstrap_key = load_bootstrap_key(&config.bootstrap_source)?;

        // 3.1 Is it the key of this data? Asked before anything is written
        // (the lock file aside). See `key_check` for what counts as an answer.
        let index_entries = crate::commit_index::batcher::read_all_entries(
            &data_dir.join("global").join("commit-index"),
        )?;
        match key_check::check(data_dir, &bootstrap_key, &index_entries).await {
            key_check::KeyVerdict::OpensNone { tried } if config.accept_unmatched_root_key => {
                tracing::warn!(
                    "the root key opens none of the {tried} stored entries tried. This start was \
                     allowed although it is not the key of this data: older entries can never be \
                     read back from the log again"
                );
            }
            key_check::KeyVerdict::OpensNone { tried } => {
                tracing::error!("the root key opens none of the {tried} stored entries tried; nothing was changed");
                return Err(WabiError::WrongRootKey {
                    explanation: "the root key is not the key of this data; nothing was changed".into(),
                });
            }
            key_check::KeyVerdict::Opens { not_opened } if !not_opened.is_empty() => {
                tracing::warn!(
                    "the root key does not open every stored entry (not opened, among those tried: \
                     commits {not_opened:?}). This data was written with more than one key. The \
                     server runs, but its data cannot be rebuilt from the log: keep every key that \
                     was ever used, and keep backups of the whole data directory"
                );
            }
            key_check::KeyVerdict::Opens { .. } | key_check::KeyVerdict::Undecided => {}
        }

        // 4. Storage manifest: create if not present
        let manifest_path = data_dir.join("storage-manifest.json");
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as i64;
        if !manifest_path.exists() {
            let manifest = serde_json::json!({
                "schema_version": 1,
                "format_version": 1,
                "engine_version": "0.1.0",
                "created_at_micros": now,
                "highest_commit_seq": 0,
            });
            let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| {
                WabiError::InternalInvariantViolated {
                    invariant: format!("manifest serialize: {e}"),
                }
            })?;
            tokio::fs::write(&manifest_path, &manifest_bytes)
                .await
                .map_err(WabiError::Io)?;
            {
                // Flush through a writable handle: on Windows, FlushFileBuffers
                // refuses a handle opened read-only (Access is denied).
                let f = tokio::fs::OpenOptions::new()
                    .write(true)
                    .open(&manifest_path)
                    .await
                    .map_err(WabiError::Io)?;
                f.sync_all().await.map_err(WabiError::Io)?;
            }
            fsync_dir(data_dir).await?;
        }

        // 5. Initialize stream key registry (empty; key persistence is a future concern)
        let key_registry = Arc::new(tokio::sync::Mutex::new(StreamKeyRegistry::new()));

        // 6. Build type registry and projection dispatch table with all registered handlers
        let type_registry = build_type_registry(&modules)?;
        let dispatch_table = type_registry.dispatch_table().clone();

        // 7. Load the saved projections: the snapshot of the in-memory ones,
        // and the SQLite read model (messages, channels, channel members). Each
        // has its own watermark.
        // Replay starts at the snapshot's. The read model is normally ahead
        // of it (it commits every commit; the snapshot is written every
        // 1,000), and replay then skips the events it already holds.
        //
        // A read model that is missing, unusable (another build's, damaged,
        // or marked for rebuild) or behind the snapshot is rebuilt from the
        // whole log; every other projection still loads from the snapshot
        // (see `replay_projections_with`). That is allowed
        // only while the log still reaches both saved projections: see
        // `plan_startup`. Nothing is deleted before that is decided, and a
        // rebuild writes nothing to the snapshot file before replay succeeds.
        let index_high_seq = index_entries.iter().map(|e| e.commit_seq).max().unwrap_or(0);
        let index_first_seq = index_entries.iter().map(|e| e.commit_seq).min();
        drop(index_entries);
        let saved = ProjectionState::load_snapshot_full(data_dir)?;
        let saved_watermark = saved.as_ref().map_or(0, |loaded| loaded.watermark);
        if saved_watermark > crate::projections::read_model::MAX_COMMIT_SEQ {
            return Err(WabiError::Corrupt {
                location: ProjectionState::snapshot_path(data_dir).display().to_string(),
                detail: format!(
                    "the snapshot's watermark {saved_watermark} is not a plausible commit \
                     number (above 2^62); repair required before startup"
                ),
            });
        }
        let model_file = crate::projections::read_model::ReadModel::probe(data_dir)?;
        let model_claimed_seq = match &model_file {
            FileState::Missing => 0,
            FileState::Usable { applied } | FileState::Unusable { applied, .. } => *applied,
        };
        let manifest_high_seq = manifest_high_seq(data_dir)?;
        let recorded_incomplete = incomplete_log::load_with(
            data_dir,
            saved.as_ref().and_then(|loaded| loaded.incomplete_log_below),
        )?;
        // The log's head. Nothing in this engine removes commit-index or
        // segment files, so if the lowest indexed commit is above the one
        // recorded earlier, the head of the log was lost. (Commit numbers can
        // legitimately be missing from the middle and from the start of the
        // index, so "the index starts at 1" is no test; "it starts no higher
        // than it did" is.)
        let manifest_head = manifest_field(data_dir, LOG_HEAD_KEY);
        let head_lost_below = match (manifest_head, index_first_seq) {
            (Some(recorded), Some(first)) if first > recorded => Some(first - 1),
            _ => None,
        };
        let incomplete_below = match (recorded_incomplete, head_lost_below) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let plan = match plan_startup(index_high_seq, saved_watermark, &model_file, incomplete_below)
        {
            Ok(plan) => plan,
            Err(detail) => {
                // The one thing a refused start writes: the highest commit
                // any file names, so that deleting the file that named it
                // cannot let a later start hand those numbers out again.
                let claimed = index_high_seq.max(saved_watermark).max(model_claimed_seq);
                if claimed > manifest_high_seq {
                    if let Err(error) = raise_manifest_height(data_dir, claimed) {
                        tracing::error!("could not raise the manifest's highest_commit_seq: {error}");
                    }
                }
                return Err(WabiError::Corrupt {
                    location: data_dir.join("projections").display().to_string(),
                    detail,
                });
            }
        };
        let rebuild = plan.rebuild;
        // Domain modules whose indexes the snapshot does not hold at their
        // current version: new to this directory, absent while their events
        // were written, or changed. Their indexes are rebuilt from the whole
        // log, which is only sound while the whole log is there. (With no
        // snapshot everything is replayed anyway.)
        let saved_domains = saved.as_ref().map(|loaded| loaded.domains.clone()).unwrap_or_default();
        let stale_modules: Vec<&crate::domain_modules::DomainModule> = modules
            .iter()
            .filter(|module| saved_watermark > 0 && saved_domains.get(module.id) != Some(&module.version))
            .collect();
        if let (Some(module), Some(below)) =
            (stale_modules.first(), incomplete_below.or(plan.record_incomplete_below))
        {
            return Err(WabiError::Corrupt {
                location: data_dir.join("projections").display().to_string(),
                detail: format!(
                    "domain module {:?} (version {}) has no current indexes in                      projections/snapshot.json and must be rebuilt from the log, but the log of                      this directory is incomplete below commit {below}: the rebuild would drop                      what the missing commits did. Start without this module, or restore the                      whole data directory from a backup taken before the log lost its commits",
                    module.id, module.version
                ),
            });
        }
        // Persist the evidence when this start has just learned of a hole.
        let learned = plan.record_incomplete_below.or_else(|| {
            head_lost_below.filter(|below| recorded_incomplete.map_or(true, |r| r < *below))
        });
        let incomplete_below = match learned {
            Some(below) => Some(incomplete_log::record(data_dir, below)?),
            None => incomplete_below,
        };
        if let Some(below) = incomplete_below {
            tracing::warn!(
                "the log of {} is incomplete below commit {below} (global/incomplete-log.json, \
                 the manifest and the snapshot). It runs, because the saved projections hold \
                 what the missing commits did, but it cannot survive losing its read model, a \
                 read-model generation change or a quarantine: any start that needs a rebuild \
                 from the log will refuse. Take a backup of the whole data directory now",
                data_dir.display()
            );
        }
        // A directory with no evidence of a hole: remember where its log
        // starts, so that losing the head later can be seen. Written only once
        // this start has succeeded (a refused start changes nothing but what
        // `REFUSAL_WRITES` lists).
        let head_to_record = match (incomplete_below, index_first_seq) {
            (None, Some(first)) if manifest_head.map_or(true, |recorded| first < recorded) => {
                Some(first)
            }
            _ => None,
        };
        let opened = match &model_file {
            FileState::Unusable { reason, .. } => {
                tracing::warn!(
                    "projection read model is replaced and rebuilt from the log: {reason}"
                );
                crate::projections::read_model::ReadModel::recreate(data_dir)
            }
            _ => crate::projections::read_model::ReadModel::open(data_dir),
        };
        let read_model = Arc::new(opened.map_err(explain_failed_start)?);
        // A rebuild rebuilds only what lives in the read model. The other
        // projections load from the snapshot exactly as without a rebuild
        // (open-time repairs included); replay feeds the read model the commits
        // the snapshot covers.
        let rebuild_started = (rebuild && index_high_seq > 0).then(|| {
            tracing::warn!(
                "rebuilding the projection read model from the log (it covers commit \
                 {model_claimed_seq}, the snapshot {saved_watermark}, the log {index_high_seq}); \
                 the server does not answer until this is done"
            );
            std::time::Instant::now()
        });
        let (state, saved_marks) = match saved {
            Some(loaded) => (loaded.state, loaded.core_marks),
            None => (ProjectionState::new(), Default::default()),
        };
        // Core projections an older build counted another way: decided on the
        // saved rows, recounted after replay (below).
        let core_upgrade = core_projections::begin(&state, saved_marks, saved_watermark);
        if let Some(below) = incomplete_below {
            state.set_incomplete_log_below(below);
        }
        // Until replay has succeeded, a snapshot written from this state may
        // only vouch for the modules whose indexes it loaded intact.
        let mut rebuild_event_types = std::collections::HashSet::new();
        for module in &stale_modules {
            tracing::warn!(
                "domain module {:?} (version {}) is rebuilt from the log: the snapshot holds {}",
                module.id,
                module.version,
                match saved_domains.get(module.id) {
                    Some(version) => format!("version {version}"),
                    None => "no complete indexes for it".to_string(),
                }
            );
            state.drop_domain_indexes(module.id);
            rebuild_event_types.extend(module.event_types.iter().map(|t| t.to_string()));
        }
        state.set_domain_versions(
            modules
                .iter()
                .filter(|module| saved_domains.get(module.id) == Some(&module.version))
                .map(|module| (module.id.to_string(), module.version))
                .collect(),
        );
        state.attach_read_model(Arc::clone(&read_model));
        let projection_state = Arc::new(state);
        // Older snapshots may lack the album ID lookup. Rebuild it before
        // the dispatcher or sequencer can use the state.
        let rebuilt_albums =
            crate::projections::albums::AlbumProjection::rebuild_id_index(&projection_state)?;
        if rebuilt_albums > 0 {
            projection_state.save_snapshot(data_dir)?;
        }
        let snapshot_watermark = projection_state.applied_commit_seq();

        // 7.1 Create barrier. Replay/validation must finish before any writer
        // task is spawned, so a failed open releases its own process lock.
        let barrier = Arc::new(LinearizabilityBarrier::new(Arc::clone(&projection_state)));

        // 7.2 Replay events after the snapshot watermark. Replay applies
        // events while it validates the log, so everything it writes to the
        // read model is one transaction: committed only when the whole log
        // replayed, rolled back otherwise.
        // Returns the highest commit_seq observed on disk (orphans included).
        read_model.begin_startup(rebuild).map_err(explain_failed_start)?;
        let replayed = replay::replay_projections_rebuilding(
            data_dir,
            &key_registry,
            &bootstrap_key,
            &projection_state,
            &dispatch_table,
            &barrier,
            snapshot_watermark,
            rebuild,
            &rebuild_event_types,
        )
        .await;
        let replay_high_seq = match replayed {
            Ok(high) => high,
            Err(error) => {
                read_model.rollback();
                return Err(explain_failed_start(error));
            }
        };
        if let Err(error) = read_model.commit_startup(barrier.current()) {
            read_model.rollback();
            return Err(explain_failed_start(error));
        }
        if let Some(started) = rebuild_started {
            tracing::warn!(
                "the projection read model is rebuilt ({:.1} s)",
                started.elapsed().as_secs_f64()
            );
        }
        core_upgrade.finish(&projection_state, data_dir, &bootstrap_key, incomplete_below).await;
        // Every registered module's indexes now match the log. Save a
        // rebuild at once, so that it is not repeated at every start until
        // the next checkpoint.
        projection_state.set_domain_versions(crate::domain_modules::versions(&modules));
        if !rebuild_event_types.is_empty() {
            projection_state.save_snapshot(data_dir)?;
        }
        if let Some(first) = head_to_record {
            if let Err(error) = update_manifest(data_dir, |object| {
                object.insert(LOG_HEAD_KEY.to_string(), serde_json::json!(first));
            }) {
                tracing::warn!("could not record the log head in the manifest: {error}");
            }
        }

        // 8. Create commit-index batcher
        let commit_index_dir = data_dir.join("global").join("commit-index");
        create_dir_durable(data_dir, &commit_index_dir).await?;
        let (batcher, batcher_fut) = new_batcher(commit_index_dir, None, None);
        let replication_batcher = Some(batcher.clone());

        // 8.1 Recover the sequencer's high-water mark: the highest commit_seq
        // any durable state names. That is the commit index, the on-disk
        // segments (replay scan), and every saved projection as it was on
        // disk before this open changed anything: the snapshot's watermark,
        // the read model's applied_commit_seq (even of a file that was then
        // replaced) and the manifest's recorded height. The sequencer
        // continues ABOVE this number so a restart never reuses a commit_seq
        // that a prior incarnation already encrypted with the same derived
        // stream key (nonce reuse, Council Review #1 §1.1) or recorded in
        // the commit index, whatever was rebuilt above.
        let recovered_high_seq = replay_high_seq
            .max(index_high_seq)
            .max(saved_watermark)
            .max(model_claimed_seq)
            .max(manifest_high_seq);
        let newest_entry = recovered_high_seq;
        let recovered_high_seq = config
            .numbers_in_use
            .iter()
            .copied()
            .filter(|number| *number <= newest_entry.saturating_add(PLAUSIBLE_AHEAD))
            .fold(newest_entry, u64::max)
            .min(crate::projections::read_model::MAX_COMMIT_SEQ.max(newest_entry));
        if recovered_high_seq > newest_entry {
            tracing::warn!(
                "files beside the database name account {recovered_high_seq}, but the newest entry of \
                 the database is {newest_entry}: it seems that only the database was put back from a \
                 backup. New accounts get higher numbers than that"
            );
        }
        if recovered_high_seq > 0 {
            tracing::info!(
                "sequencer continuing above commit_seq {recovered_high_seq} \
                 (segments={replay_high_seq} index={index_high_seq} snapshot={saved_watermark} \
                 read_model={model_claimed_seq} manifest={manifest_high_seq})"
            );
            // Keep the manifest's recorded high-water mark current (best-effort).
            update_manifest_high_seq(data_dir, recovered_high_seq);
        }

        // 8.2 Replay has already refused an unreadable quarantine file. A
        // listed seq above everything on disk would be given to the next real
        // write, which the dispatcher would then skip.
        let quarantined = quarantine::load(data_dir)?;
        if let Some(seq) = quarantined.iter().find(|seq| **seq > recovered_high_seq) {
            return Err(WabiError::Corrupt {
                location: quarantine::path(data_dir).display().to_string(),
                detail: format!(
                    "lists commit {seq}, above every commit on disk ({recovered_high_seq}); \
                     the next write would receive that seq and be skipped"
                ),
            });
        }

        // 9. Create command channel and acquire the sequencer permit
        let (cmd_tx, cmd_rx) = mpsc::channel::<CommandCommit>(1024);
        let sem = Arc::new(Semaphore::new(1));
        let permit = SequencerPermit::acquire(&sem).await?;

        let dispatcher_handle = spawn_projection_dispatcher_with_lock(
            Arc::clone(&projection_state),
            Arc::clone(&dispatch_table),
            None,
            Some(data_dir.clone()),
            Some(1000),
            Some(Arc::clone(&process_lock)),
            quarantined,
        )?;
        let dispatcher_tx = dispatcher_handle.sender;
        let dispatcher_task = dispatcher_handle.handle;
        let batcher_process_lock = Arc::clone(&process_lock);
        let batcher_handle = tokio::spawn(async move {
            let _process_lock = batcher_process_lock;
            batcher_fut.await
        });

        // 10. Spawn the sequencer task
        let data_dir_clone = data_dir.clone();
        let key_registry_for_engine = Arc::clone(&key_registry);
        let sequencer_write_fence = Arc::clone(&write_fence);
        let sequencer_projection_state = Arc::clone(&projection_state);
        let sequencer_node_id = local_node_id.clone();
        let sequencer_process_lock = Arc::clone(&process_lock);
        let halted: Arc<std::sync::Mutex<Option<String>>> = Default::default();
        let why_halted = Arc::clone(&halted);
        let sequencer_handle = tokio::spawn(async move {
            let _process_lock = sequencer_process_lock;
            let ended = crate::sequencer::run(
                permit,
                key_registry,
                batcher,
                dispatcher_tx,
                cmd_rx,
                data_dir_clone,
                recovered_high_seq,
                sequencer_write_fence,
                sequencer_projection_state,
                sequencer_node_id,
            )
            .await;
            if let Err(error) = &ended {
                tracing::error!("the database stopped taking writes until the next start: {error}");
                *why_halted.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(error.to_string());
            }
            ended
        });

        // 11. Create CommitSequencer for public API
        let sequencer = CommitSequencer::new(cmd_tx);

        // 13. Spawn background sync worker if replication is configured
        let transport_for_sync: Arc<dyn SyncTransport> = config
            .sync_transport
            .clone()
            .unwrap_or_else(new_noop_transport);
        let sync_handle = if let Some(ref rep_config) = config.replication_config {
            let sync_transport = Arc::clone(&transport_for_sync);
            let sync_writer_fence = Arc::clone(&write_fence);
            let sync_projection_state = Arc::clone(&projection_state);
            let commit_index_dir = data_dir.join("global").join("commit-index");
            let peer_endpoint = rep_config.peer_endpoint.clone();
            let interval = Duration::from_micros(rep_config.sync_interval_micros);
            let handle = tokio::spawn(async move {
                loop {
                    tokio::time::sleep(interval).await;
                    if *sync_writer_fence.read().await {
                        continue;
                    }
                    // A peer's applied position is meaningful only after the
                    // transport verifies the root-key fingerprint. The old
                    // metadata-only pull advanced a false progress watermark.
                    let peer_position = match sync_transport.latest_position(&peer_endpoint).await {
                        Ok(position) => position,
                        Err(error) => {
                            tracing::warn!(%error, "replication: peer applied position unavailable");
                            continue;
                        }
                    };
                    let mut peer_applied = peer_position.applied_seq;
                    let local = match crate::commit_index::batcher::read_all_entries(
                        &commit_index_dir,
                    ) {
                        Ok(entries) => entries,
                        Err(error) => {
                            tracing::warn!(%error, "replication: local commit index unavailable");
                            continue;
                        }
                    };
                    let local_high = local.last().map(|entry| entry.commit_seq).unwrap_or(0);
                    if peer_applied > local_high {
                        tracing::warn!(
                            peer_applied,
                            local_high,
                            "replication: peer is ahead of this Authority"
                        );
                        continue;
                    }
                    let local_prefix =
                        crate::replication::commit_prefix_fingerprint(&local, peer_applied);
                    if local_prefix != peer_position.prefix_fingerprint {
                        tracing::warn!(
                            peer_applied,
                            "replication: peer commit prefix diverges from this Authority"
                        );
                        continue;
                    }
                    let pending: Vec<_> = local
                        .into_iter()
                        .filter(|entry| entry.commit_seq > peer_applied)
                        .collect();
                    for batch in pending.chunks(32).take(32) {
                        if *sync_writer_fence.read().await {
                            break;
                        }
                        if let Err(error) =
                            sync_transport.push(&peer_endpoint, batch.to_vec()).await
                        {
                            tracing::warn!(%error, peer_applied, "replication: batch push failed");
                            break;
                        }
                        peer_applied = batch.last().unwrap().commit_seq;
                        tracing::info!(
                            peer_applied,
                            sent = batch.len(),
                            "replication: peer applied batch"
                        );
                    }
                    if peer_applied == local_high && !*sync_writer_fence.read().await {
                        if let Err(error) = sync_transport
                            .sync_auxiliary(&peer_endpoint, &sync_projection_state)
                            .await
                        {
                            tracing::warn!(%error, "replication: external asset sync failed");
                        }
                    }
                }
            });
            Some(handle)
        } else {
            None
        };

        tracing::info!("WabiDbEngine opened at {}", data_dir.display());

        Ok(Self {
            local_node_id,
            data_dir: data_dir.clone(),
            bootstrap_key,
            dispatch_table,
            projection_state,
            barrier,
            sequencer: Some(sequencer),
            _sequencer_handle: Some(sequencer_handle),
            _batcher_handle: Some(batcher_handle),
            _dispatcher_handle: dispatcher_task,
            key_registry: key_registry_for_engine,
            _process_lock: Some(process_lock),
            sync_transport: transport_for_sync,
            replication_batcher,
            replication_ingest: Arc::new(tokio::sync::Mutex::new(())),
            replication_poisoned: AtomicBool::new(false),
            last_snapshot: std::sync::atomic::AtomicU64::new(0),
            _sync_handle: sync_handle,
            write_fence,
            durable_writer_fence: AtomicBool::new(durable_writer_fence),
            halted,
            domain_modules: modules,
        })
    }

    /// The data directory this engine is bound to.
    pub fn data_dir(&self) -> &std::path::Path {
        &self.data_dir
    }

    /// Immutable identity of this runtime, also held by its sequencer.
    pub fn local_node_id(&self) -> &str {
        &self.local_node_id
    }

    /// Access the stream key registry for retention operations.
    pub fn key_registry(&self) -> &Arc<tokio::sync::Mutex<StreamKeyRegistry>> {
        &self.key_registry
    }

    /// The bootstrap key (32 bytes). Held in memory only.
    pub fn bootstrap_key(&self) -> &[u8; 32] {
        &self.bootstrap_key
    }

    /// Peer-consistency fingerprint of this engine's root key. It does not
    /// grant access or prove that the complete Wabi instance is replicated.
    pub fn replica_fingerprint(&self) -> String {
        crate::replication::replica_fingerprint(&self.bootstrap_key)
    }

    /// The dispatch table mapping event types to projection handlers.
    pub fn dispatch_table(&self) -> &Arc<DispatchTable> {
        &self.dispatch_table
    }

    /// Register an encryption key for a stream. Required before any write
    /// to the stream can succeed (writes will fail with `UnknownStreamKey`
    /// otherwise).
    ///
    /// In production, `wabi-server` calls this when provisioning a new
    /// channel. Tests call this in setup to enable round-trip verification.
    pub async fn register_stream_key(&self, stream_id: &str, key_material: [u8; 32]) -> Result<()> {
        let mut registry = self.key_registry.lock().await;
        registry.create_stream(stream_id, key_material)
    }

    /// Ensure a stream key exists, deriving one from the bootstrap key if
    /// needed. Safe to call before every write — the registry short-circuits
    /// if the stream already has a key.
    pub async fn get_or_create_stream_key(&self, stream_id: &str) -> Result<()> {
        let mut registry = self.key_registry.lock().await;
        if registry.has_stream(stream_id) {
            return Ok(());
        }
        // Derive a deterministic stream key from the bootstrap key via BLAKE3.
        registry.create_stream(stream_id, key_check::derive_stream_key(&self.bootstrap_key, stream_id))
    }

    /// Submit a command to the sequencer and await its durable outcome.
    ///
    /// Returns an error if the engine was not fully initialized (e.g.,
    /// `new_for_tests`).
    pub async fn run_command(&self, command: CommandCommit) -> Result<CommandOutcome> {
        match &self.sequencer {
            Some(seq) => submit_command_inner(command, seq).await,
            None => Err(WabiError::InternalInvariantViolated {
                invariant: "engine not fully initialized (sequencer not running".into(),
            }),
        }
    }

    /// Write the events of one command of domain module `domain_id` and wait
    /// until they are durable and applied to its indexes. Only that module's
    /// registered event types and its own streams (`<id>.<name>`) are
    /// accepted, at most one event per stream.
    ///
    /// `idempotency_key` de-duplicates a retried command only within this
    /// process's lifetime; it does not yet survive a restart.
    pub async fn write_domain_events(
        &self,
        domain_id: &str,
        caller_user_id: u64,
        command_name: &str,
        idempotency_key: Option<String>,
        events: Vec<crate::domain_modules::DomainEvent>,
    ) -> Result<CommandOutcome> {
        let module = self.domain_module(domain_id)?;
        crate::domain_modules::check_events(module.id, module.event_types, &events)?;
        let mut to_write = Vec::with_capacity(events.len());
        for event in events {
            self.get_or_create_stream_key(&event.stream_id).await?;
            to_write.push(crate::sequencer::types::EventToWrite {
                stream_id: event.stream_id,
                event_type: event.event_type,
                stream_kind: 0,
                record_kind: crate::format::record::RecordKind::Event,
                plaintext: event.payload,
            });
        }
        self.run_command(CommandCommit {
            caller_user_id,
            caller_device_id: "primary".into(),
            command_name: format!("{}.{command_name}", module.id),
            idempotency_key,
            room_owner_precondition: None,
            events: to_write,
            essential: true,
            response_tx: tokio::sync::oneshot::channel().0,
        })
        .await
    }

    /// Read access to the indexes of domain module `domain_id`.
    pub fn domain_reader(&self, domain_id: &str) -> Result<crate::domain_modules::DomainReader> {
        let module = self.domain_module(domain_id)?;
        Ok(crate::domain_modules::DomainReader {
            state: Arc::clone(&self.projection_state),
            id: module.id,
        })
    }

    fn domain_module(&self, domain_id: &str) -> Result<&crate::domain_modules::DomainModule> {
        self.domain_modules.iter().find(|module| module.id == domain_id).ok_or_else(|| {
            WabiError::Validation {
                command: "domain_module".into(),
                reason: format!("no domain module {domain_id:?} is registered with this engine"),
            }
        })
    }

    /// Durably stop local canonical commits. Returns only after any commit
    /// window already in progress has reached its normal acknowledgment path.
    /// There is deliberately no automatic unfence: promotion needs a separate
    /// quorum/epoch protocol and a full state reconciliation contract.
    pub async fn fence_local_writer(&self) -> Result<()> {
        use tokio::io::AsyncWriteExt;

        let mut fenced = self.write_fence.write().await;
        *fenced = true; // Fail closed in this process even if persistence fails.
        let marker = self.data_dir.join(WRITER_FENCE_MARKER);
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            options.mode(0o600);
        }
        match options.open(&marker).await {
            Ok(mut file) => {
                file.write_all(b"fenced\n").await.map_err(WabiError::Io)?;
                file.sync_all().await.map_err(WabiError::Io)?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let metadata = tokio::fs::symlink_metadata(&marker).await?;
                if !metadata.is_file() || metadata.file_type().is_symlink() {
                    return Err(replication_validation(
                        "writer fence marker is not a regular file",
                    ));
                }
            }
            Err(error) => return Err(WabiError::Io(error)),
        }
        fsync_dir(&self.data_dir).await?;
        self.durable_writer_fence.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Whether this engine refuses local canonical commits.
    pub async fn local_writer_fenced(&self) -> bool {
        *self.write_fence.read().await
    }

    /// Whether the local writer fence has a durable marker. An in-memory
    /// fail-closed fence after an I/O error is insufficient for replication.
    pub fn durable_writer_fenced(&self) -> bool {
        self.durable_writer_fence.load(Ordering::SeqCst)
    }

    /// Ingest a replicated commit from a peer (segment shipping model).
    ///
    /// Accepts only on a locally fenced engine. Validates every referenced
    /// encrypted record before appending segment bytes, durably indexes the
    /// commit, and applies its events to live projections in index order.
    ///
    /// # Segment shipping model
    ///
    /// The push endpoint receives encrypted segment bytes alongside each
    /// commit entry. This method writes those bytes to `.wseg` files in the
    /// correct stream directory, matching the paths the sequencer would have
    /// used if the commit had originated locally.
    pub async fn ingest_replicated_commit(
        &self,
        entry: CommitIndexEntry,
        segments: Vec<(String, u8, u64, Vec<u8>)>,
    ) -> Result<()> {
        use tokio::io::AsyncWriteExt;
        validate_replicated_segment_identities(&entry, &segments)?;
        let _ingest = self.replication_ingest.lock().await;
        if !*self.write_fence.read().await {
            return Err(replication_validation(
                "receiving engine is still a local writer",
            ));
        }
        if !self.durable_writer_fenced() {
            return Err(replication_validation(
                "receiving engine has no durable writer fence",
            ));
        }
        if self.replication_poisoned.load(Ordering::SeqCst) {
            return Err(replication_validation(
                "previous replicated commit needs restart and replay",
            ));
        }
        let index_dir = self.data_dir.join("global").join("commit-index");
        let indexed = crate::commit_index::batcher::read_all_entries(&index_dir)?;
        if indexed
            .iter()
            .any(|candidate| candidate.commit_seq > self.barrier.current())
        {
            self.replication_poisoned.store(true, Ordering::SeqCst);
            return Err(replication_validation(
                "indexed commit is not applied; restart and replay before receiving more data",
            ));
        }
        let duplicate = if let Some(existing) = indexed
            .iter()
            .find(|candidate| candidate.commit_seq == entry.commit_seq)
        {
            if existing != &entry {
                return Err(replication_validation(
                    "commit sequence conflicts with a local entry",
                ));
            }
            true
        } else {
            false
        };
        if !duplicate
            && indexed
                .iter()
                .any(|candidate| candidate.commit_seq >= entry.commit_seq)
        {
            return Err(replication_validation(
                "replicated commit arrived out of order",
            ));
        }
        let events = self.validate_replicated_events(&entry, &segments).await?;

        // Preflight every target before writing any bytes. An existing segment
        // may be an identical/longer copy, or an exact prefix to extend. Never
        // truncate it: the same segment can contain several later commits.
        let mut writes = Vec::with_capacity(segments.len());
        for (stream_id, stream_kind, segment_id, data) in &segments {
            let kind_dir = crate::sequencer::stream_kind_dir_name(*stream_kind);
            let seg_dir = crate::sequencer::resolve_stream_dir(
                &self.data_dir.join("streams").join(kind_dir),
                stream_id,
            )?
            .join("events");
            let seg_path = seg_dir.join(format!("{segment_id:08}.wseg"));
            let (existing_len, exists) = match tokio::fs::symlink_metadata(&seg_path).await {
                Ok(metadata) => {
                    if !metadata.is_file() || metadata.file_type().is_symlink() {
                        return Err(replication_validation(
                            "segment target is not a regular file",
                        ));
                    }
                    let old = tokio::fs::read(&seg_path).await?;
                    if data.starts_with(&old) {
                        (old.len(), true)
                    } else if old.starts_with(data) {
                        (data.len(), true)
                    } else {
                        return Err(replication_validation(
                            "replicated segment conflicts with stored bytes",
                        ));
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (0, false),
                Err(error) => return Err(WabiError::Io(error)),
            };
            writes.push((seg_dir, seg_path, existing_len, exists));
        }
        for ((_, _, _, data), (seg_dir, seg_path, existing_len, exists)) in
            segments.iter().zip(writes)
        {
            create_dir_durable(&self.data_dir, &seg_dir).await?;
            if existing_len == data.len() {
                continue;
            }
            let mut options = tokio::fs::OpenOptions::new();
            options.write(true);
            if !exists {
                options.create_new(true);
            } else {
                options.append(true);
            }
            let mut file = options.open(&seg_path).await?;
            file.write_all(&data[existing_len..]).await?;
            file.sync_all().await?;
            fsync_dir(&seg_dir).await?;
        }
        if duplicate {
            return Ok(());
        }

        // Commit index publication follows durable segment bytes. A crash
        // before this point leaves only orphan bytes, which replay ignores.
        match &self.replication_batcher {
            Some(batcher) => {
                batcher.submit(entry.clone())?;
                if let Err(error) = batcher.flush_now().await {
                    self.replication_poisoned.store(true, Ordering::SeqCst);
                    return Err(error);
                }
            }
            None => {
                return Err(WabiError::InternalInvariantViolated {
                    invariant: "engine has no replication batcher (not fully opened)".into(),
                })
            }
        };
        let applied = (|| {
            for event in events {
                if let Some(handler) = self.dispatch_table.get(&event.event_type) {
                    handler.apply(&event, &self.projection_state)?;
                } else {
                    self.projection_state.insert(
                        "events",
                        event.event_type.as_bytes().to_vec(),
                        event.payload,
                        event.commit_seq,
                    );
                }
            }
            // One read-model transaction per commit, as in the dispatcher.
            self.projection_state.read_model().finish_commit(entry.commit_seq)?;
            self.barrier.advance(entry.commit_seq)
        })();
        if applied.is_err() {
            self.projection_state.read_model().rollback();
            self.replication_poisoned.store(true, Ordering::SeqCst);
        }
        applied
    }

    async fn validate_replicated_events(
        &self,
        entry: &CommitIndexEntry,
        segments: &[(String, u8, u64, Vec<u8>)],
    ) -> Result<Vec<crate::projections::handler::DurableEvent>> {
        use crate::format::record::{RecordHeader, HEADER_LEN};
        use crate::sequencer::types::ReplayEnvelope;
        let mut events = Vec::with_capacity(entry.event_refs.len());
        for (reference, expected_hash) in entry.event_refs.iter().zip(&entry.payload_hashes) {
            let (stream_id, _, _, data) = segments
                .iter()
                .find(|(stream_id, kind, id, _)| {
                    crate::stream_identity::stream_id_hash(stream_id) == reference.stream_id_hash
                        && *kind == reference.stream_kind
                        && *id == reference.segment_id
                })
                .ok_or_else(|| replication_validation("commit is missing a referenced segment"))?;
            let start = reference.offset as usize;
            let end = start
                .checked_add(reference.length as usize)
                .ok_or_else(|| replication_validation("record reference overflows"))?;
            if end > data.len() || reference.length < HEADER_LEN as u32 {
                return Err(replication_validation(
                    "record reference is outside segment",
                ));
            }
            let record = &data[start..end];
            let header = RecordHeader::decode(&record[..HEADER_LEN as usize])?;
            if header.commit_seq != entry.commit_seq
                || header.stream_id_hash != reference.stream_id_hash
                || header.total_size() != record.len()
            {
                return Err(replication_validation(
                    "record header does not match commit reference",
                ));
            }
            let payload_end = HEADER_LEN as usize + header.payload_len as usize;
            let ciphertext = &record[HEADER_LEN as usize..payload_end];
            if record[payload_end..].iter().any(|byte| *byte != 0) {
                return Err(replication_validation(
                    "replicated record has nonzero padding",
                ));
            }
            header.verify_payload_crc(ciphertext)?;
            if blake3::hash(ciphertext).as_bytes() != expected_hash {
                return Err(replication_validation("replicated payload hash mismatch"));
            }
            self.get_or_create_stream_key(stream_id).await?;
            let key = self
                .key_registry
                .lock()
                .await
                .get_active_key(stream_id, entry.commit_seq)?
                .key_material;
            let plaintext = crate::crypto::aes_gcm_record::decrypt_record(
                &key,
                entry.commit_seq,
                &header.encode(),
                ciphertext,
            )?;
            let envelope: ReplayEnvelope = serde_json::from_slice(&plaintext).map_err(|_| {
                replication_validation("replicated payload is not a replay envelope")
            })?;
            if envelope.stream_id != *stream_id {
                return Err(replication_validation(
                    "replicated envelope names a different stream",
                ));
            }
            events.push(crate::projections::handler::DurableEvent {
                commit_seq: entry.commit_seq,
                stream_id: envelope.stream_id,
                event_type: envelope.event_type,
                payload: envelope.payload,
            });
        }
        Ok(events)
    }


    /// A reference to the projection state, for read queries.
    pub fn projection_state(&self) -> &Arc<ProjectionState> {
        &self.projection_state
    }

    /// Ready to accept writes and serve projections without a known apply gap.
    pub fn is_healthy(&self) -> bool {
        self.projection_state.is_healthy() && self.is_writer_running()
    }

    /// Why the engine takes no more writes, as far as it is known. For the
    /// operator: it can name files. Writing never starts again by itself. After
    /// a write that failed half way it is not known what reached the disk; a new
    /// start reads the files and finds out, a running engine does not.
    pub fn halt_reason(&self) -> Option<String> {
        if self.is_healthy() {
            return None;
        }
        let known = self.halted.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        Some(known.unwrap_or_else(|| "a change could not be applied, or the database file is damaged".into()))
    }

    /// Whether the sequencer still accepts commands and its task is alive,
    /// and the commit-index batcher it depends on has not exited (once it
    /// has, every write fails even though the sequencer loop keeps running).
    /// This is runtime liveness, not an acknowledgement of any particular write.
    pub fn is_writer_running(&self) -> bool {
        self.sequencer
            .as_ref()
            .is_some_and(|s| !s.sender().is_closed())
            && self
                ._sequencer_handle
                .as_ref()
                .is_some_and(|h| !h.is_finished())
            && self
                ._batcher_handle
                .as_ref()
                .is_some_and(|h| !h.is_finished())
    }

    /// A reference to the linearizability barrier.
    pub fn barrier(&self) -> &Arc<LinearizabilityBarrier> {
        &self.barrier
    }

    /// A reference to the commit sequencer handle.
    pub fn sequencer(&self) -> Option<&CommitSequencer> {
        self.sequencer.as_ref()
    }

    /// Create a minimal engine instance for testing (avoids async open).
    ///
    /// Uses a temporary data dir and a zeroed bootstrap key. The sequencer
    /// is not running; callers that need a real sequencer must use `open()`.
    pub fn new_for_tests() -> Self {
        let mut data_dir = std::env::temp_dir();
        data_dir.push(format!("wabidb-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&data_dir);
        Self {
            local_node_id: node_identity::DEFAULT_NODE_ID.into(),
            data_dir,
            bootstrap_key: [0u8; 32],
            dispatch_table: Arc::new(DispatchTable::new(vec![]).unwrap()),
            projection_state: Arc::new(ProjectionState::new()),
            barrier: Arc::new(LinearizabilityBarrier::new(
                Arc::new(ProjectionState::new()),
            )),
            sequencer: None,
            _sequencer_handle: None,
            _batcher_handle: None,
            _dispatcher_handle: None,
            key_registry: Arc::new(tokio::sync::Mutex::new(StreamKeyRegistry::new())),
            _process_lock: None,
            sync_transport: new_noop_transport(),
            replication_batcher: None,
            replication_ingest: Arc::new(tokio::sync::Mutex::new(())),
            replication_poisoned: AtomicBool::new(false),
            last_snapshot: std::sync::atomic::AtomicU64::new(0),
            _sync_handle: None,
            write_fence: Arc::new(RwLock::new(false)),
            durable_writer_fence: AtomicBool::new(false),
            halted: Default::default(),
            domain_modules: Vec::new(),
        }
    }

    /// The error category of any future engine-open errors.
    #[allow(dead_code)]
    fn _category() -> ErrorCategory {
        ErrorCategory::Sequencer
    }

    /// Test handoffs to a child process must await every disk writer before
    /// blocking the parent runtime on the child's completion. Dropping an
    /// engine only closes admission; its tasks retain the lock while draining.
    #[cfg(test)]
    pub(crate) async fn close_for_tests(mut self) -> Result<()> {
        drop(self.sequencer.take());
        drop(self.replication_batcher.take());
        let join_error = |task: &str, error| WabiError::InternalInvariantViolated {
            invariant: format!("{task} failed while draining engine: {error}"),
        };
        let sequencer = match self._sequencer_handle.take() {
            Some(handle) => handle.await.map_err(|error| join_error("sequencer", error))?,
            None => Ok(()),
        };
        let dispatcher = match self._dispatcher_handle.take() {
            Some(handle) => handle.await.map_err(|error| join_error("dispatcher", error)),
            None => Ok(()),
        };
        let batcher = match self._batcher_handle.take() {
            Some(handle) => handle.await.map_err(|error| join_error("batcher", error))?,
            None => Ok(()),
        };
        drop(self);
        sequencer?;
        dispatcher?;
        batcher
    }
}

fn replication_validation(reason: &str) -> WabiError {
    WabiError::Validation {
        command: "ingest_replicated_commit".into(),
        reason: reason.into(),
    }
}

// Keep this preflight pure: peer-controlled identities must be checked before
// reading the commit index, deriving keys or touching any segment path.
fn validate_replicated_segment_identities(
    entry: &CommitIndexEntry,
    segments: &[(String, u8, u64, Vec<u8>)],
) -> Result<()> {
    if entry.event_refs.len() != entry.payload_hashes.len() {
        return Err(replication_validation(
            "event reference and payload hash counts differ",
        ));
    }
    let mut seen = std::collections::HashSet::new();
    for (stream_id, stream_kind, segment_id, data) in segments {
        if !crate::stream_identity::is_safe_stream_id(stream_id)
            || data.len() > 128 * 1024 * 1024
        {
            return Err(replication_validation(
                "invalid replicated segment identity or size",
            ));
        }
        if !seen.insert((stream_id, stream_kind, segment_id)) {
            return Err(replication_validation("duplicate replicated segment"));
        }
        let hash = crate::stream_identity::stream_id_hash(stream_id);
        if !entry.event_refs.iter().any(|reference| {
            reference.stream_id_hash == hash
                && reference.stream_kind == *stream_kind
                && reference.segment_id == *segment_id
        }) {
            return Err(replication_validation(
                "segment is not referenced by its commit",
            ));
        }
    }
    Ok(())
}

/// Allow a short drain window when a prior engine has been dropped but its
/// sequencer/batcher/dispatcher still own admitted work. A live writer remains
/// excluded throughout; neither PID contents nor timestamps grant ownership.
async fn acquire_lock_file(lock_path: &std::path::Path) -> Result<Arc<std::fs::File>> {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(100);
    loop {
        if let Some(lock) = locks::try_acquire_process_lock(lock_path)? {
            return Ok(lock);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(WabiError::AlreadyRunning);
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// What startup does with the saved projections.
pub(crate) struct StartupPlan {
    /// Rebuild the read model from the whole log (the other projections
    /// load from the snapshot).
    pub rebuild: bool,
    /// Start in keep-both mode over a short log: record that the log is
    /// incomplete below this commit.
    pub record_incomplete_below: Option<u64>,
}

/// Manifest field: the lowest commit in the commit index when this directory
/// was last known to have a whole log head.
pub(crate) const LOG_HEAD_KEY: &str = "log_head_commit";

/// What a refused start may change. Said in every refusal, and in
/// `docs/deployment/BACKUP_AND_RECOVERY.md`.
pub(crate) const REFUSAL_WRITES: &str = "This refusal changes no saved projection. It may \
raise `highest_commit_seq` in storage-manifest.json to the highest commit any file names (so a \
later start cannot hand those numbers out again), and SQLite may recreate \
projections/read-model.sqlite3-shm, an index it rebuilds.";

/// What startup does with the saved projections, given how far the commit
/// index reaches and whether this directory is already known to have an
/// incomplete log: `Ok` with the plan, or `Err` with the reason it must
/// refuse to start.
///
/// The log is the source of truth, and both saved projections are derived
/// from it. But when the log ends below what a saved projection covers, the
/// log has lost commits and that projection is the only copy of their effect.
/// Rebuilding from such a log would silently drop them, hand out their
/// sequence numbers again, and overwrite the evidence at the next checkpoint.
///
/// - Log reaches both: rebuild when the read model is missing, unusable or
///   behind the snapshot; otherwise keep both.
/// - Log is shorter than one of them: keep both only if the read model is
///   usable and at exactly the snapshot's watermark (a checkpoint that
///   outlived its log, which the engine has always opened), and record that
///   the log is incomplete below that commit. Anything else is refused.
/// - **Once a directory is recorded as incomplete, no rebuild is ever
///   allowed**, even when the commit index has since grown past both
///   watermarks, because the index cannot show what is missing below its
///   lowest entry. Any start that would rebuild refuses.
pub(crate) fn plan_startup(
    index_high_seq: u64,
    snapshot_watermark: u64,
    model: &FileState,
    incomplete_below: Option<u64>,
) -> std::result::Result<StartupPlan, String> {
    let (usable, model_seq) = match model {
        FileState::Missing => (false, 0),
        FileState::Usable { applied } => (true, *applied),
        FileState::Unusable { applied, .. } => (false, *applied),
    };
    let model_text = match model {
        FileState::Missing => "there is no read model".to_string(),
        FileState::Usable { applied } => format!("the read model covers commit {applied}"),
        FileState::Unusable { reason, applied } => {
            format!("the read model claims commit {applied} and cannot be used ({reason})")
        }
    };
    if let Some(below) = incomplete_below {
        // The in-memory projections are rebuilt by replaying from the
        // snapshot's watermark. With no snapshot at or above the hole, that
        // replay would start inside it.
        if snapshot_watermark < below {
            return Err(format!(
                "the log of this directory is incomplete below commit {below} \
                 (global/incomplete-log.json, the manifest or the snapshot), but \
                 projections/snapshot.json covers only commit {snapshot_watermark}: the \
                 in-memory projections would be rebuilt from inside the hole. Repair required \
                 before startup: restore the whole data directory from a backup taken before \
                 the hole. {REFUSAL_WRITES}"
            ));
        }
    }
    if index_high_seq >= snapshot_watermark.max(model_seq) {
        let rebuild = !usable || model_seq < snapshot_watermark;
        if rebuild {
            if let Some(below) = incomplete_below {
                return Err(format!(
                    "the log of this directory is incomplete below commit {below} \
                     (global/incomplete-log.json: an earlier start kept the saved projections \
                     over a log that ended below its checkpoint), and a rebuild from it is \
                     needed ({model_text}; snapshot at commit {snapshot_watermark}), so the \
                     read model cannot be rebuilt: the rebuild would drop what the missing \
                     commits did. Repair required before startup: either restore the whole \
                     data directory from a backup taken before the log lost its commits (the \
                     commits written since are lost with it), or keep running on the read \
                     model you have, which this start refuses to replace, and take a fresh \
                     backup now. Copying the missing log files into this directory does not \
                     work once commits were written after the loss, and removing \
                     global/incomplete-log.json does not lift this: the manifest and the \
                     snapshot carry the same evidence. {REFUSAL_WRITES}"
                ));
            }
        }
        return Ok(StartupPlan { rebuild, record_incomplete_below: None });
    }
    if usable && model_seq == snapshot_watermark {
        return Ok(StartupPlan {
            rebuild: false,
            record_incomplete_below: Some(snapshot_watermark),
        });
    }
    Err(format!(
        "the commit index ends at commit {index_high_seq}, but projections/snapshot.json covers \
         commit {snapshot_watermark} and {model_text}; the log has lost commits, and rebuilding \
         the projections from it would discard their effect. Repair required before startup: \
         restore the missing files under streams/ and global/commit-index/ from a backup. \
         {REFUSAL_WRITES}"
    ))
}

/// `highest_commit_seq` recorded in the storage manifest, zero when absent
/// or unreadable. A value above 2^62 is not a count of commits (a value near
/// `u64::MAX` would stop the sequencer at its first write, and one above 2^63
/// does not fit the SQLite column the read model stores commit numbers in), so
/// it is a corrupt manifest and startup refuses.
pub(crate) fn manifest_high_seq(data_dir: &std::path::Path) -> Result<u64> {
    let path = data_dir.join("storage-manifest.json");
    let high = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| value.get("highest_commit_seq").and_then(|v| v.as_u64()))
        .unwrap_or(0);
    if high > crate::projections::read_model::MAX_COMMIT_SEQ {
        return Err(WabiError::Corrupt {
            location: path.display().to_string(),
            detail: format!(
                "highest_commit_seq {high} is not a plausible commit number (above 2^62); \
                 repair required before startup: restore storage-manifest.json from a backup"
            ),
        });
    }
    Ok(high)
}

/// A numeric field of the storage manifest, `None` when absent or unreadable.
pub(crate) fn manifest_field(data_dir: &std::path::Path, key: &str) -> Option<u64> {
    std::fs::read_to_string(data_dir.join("storage-manifest.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| value.get(key).and_then(|v| v.as_u64()))
}

/// Change the storage manifest, atomically (temporary file, sync, rename,
/// directory sync). A manifest that is not a JSON object is left alone.
pub(crate) fn update_manifest(
    data_dir: &std::path::Path,
    change: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>),
) -> Result<()> {
    let path = data_dir.join("storage-manifest.json");
    let mut value: serde_json::Value = serde_json::from_slice(&std::fs::read(&path)?)
        .map_err(|e| WabiError::Corrupt {
            location: path.display().to_string(),
            detail: format!("invalid JSON: {e}"),
        })?;
    let Some(object) = value.as_object_mut() else {
        return Ok(());
    };
    let before = object.clone();
    change(object);
    if *object == before {
        return Ok(());
    }
    let bytes = serde_json::to_vec_pretty(&value).map_err(|e| WabiError::InternalInvariantViolated {
        invariant: format!("manifest serialize: {e}"),
    })?;
    incomplete_log::write_atomically(&path, &bytes)
}

/// Raise the manifest's `highest_commit_seq` to `high`, atomically. Never
/// lowers it.
fn raise_manifest_height(data_dir: &std::path::Path, high: u64) -> Result<()> {
    if high == 0 {
        return Ok(());
    }
    update_manifest(data_dir, |object| {
        let current = object.get("highest_commit_seq").and_then(|v| v.as_u64()).unwrap_or(0);
        if current < high {
            object.insert("highest_commit_seq".to_string(), serde_json::json!(high));
        }
    })
}

/// Best-effort update of the manifest's `highest_commit_seq` so the backup
/// artifact reflects reality. Failures are logged and never block startup.
fn update_manifest_high_seq(data_dir: &std::path::Path, high: u64) {
    if let Err(error) = raise_manifest_height(data_dir, high) {
        tracing::warn!("manifest highest_commit_seq update failed: {error}");
    }
}

impl WabiDbEngine {
    /// Write the snapshot the next start reads on from. For an ordinary stop:
    /// `Drop` writes it too, but only runs when nobody holds the engine any
    /// more, and a connection that is still open does. A commit after this is
    /// not lost; the next start reads it from the log.
    pub fn write_last_snapshot(&self) -> Result<()> {
        // As in `Drop`: what a failed replicated projection left must be replayed.
        if self.data_dir.as_os_str().is_empty() || self.replication_poisoned.load(Ordering::SeqCst) {
            return Ok(());
        }
        let covered = self.projection_state.applied_commit_seq();
        self.projection_state.save_snapshot(&self.data_dir)?;
        self.last_snapshot.store(covered + 1, Ordering::SeqCst);
        Ok(())
    }
}

impl Drop for WabiDbEngine {
    fn drop(&mut self) {
        // A failed replicated projection may have applied only part of a
        // committed batch. Restart must replay the prior safe snapshot.
        if !self.data_dir.as_os_str().is_empty()
            && !self.replication_poisoned.load(Ordering::SeqCst)
            && self.last_snapshot.load(Ordering::SeqCst) != self.projection_state.applied_commit_seq() + 1
        {
            let _ = self.projection_state.save_snapshot(&self.data_dir);
        }

        // Zero the bootstrap key before dropping.
        use zeroize::Zeroize;
        self.bootstrap_key.zeroize();

        // Sync workers have no local writer queue to drain. Stop their old
        // transport work; disk writers keep their own process-lock guards
        // until admitted commands, final index sealing and checkpoints finish.
        if let Some(handle) = self._sync_handle.take() {
            handle.abort();
        }
    }
}

/// Build the type registry with all registered projection handlers: the
/// engine's own, then one per domain module.
fn build_type_registry(
    modules: &[crate::domain_modules::DomainModule],
) -> Result<crate::projections::registry::TypeRegistry> {
    use crate::projections::album_items::AlbumItemsProjection;
    use crate::projections::albums::AlbumProjection;
    use crate::projections::audit::AuditProjection;
    use crate::projections::badges::BadgesProjection;
    use crate::projections::call_participants::CallParticipantsProjection;
    use crate::projections::call_sessions::CallSessionsProjection;
    use crate::projections::call_signals::CallSignalsProjection;
    use crate::projections::channel_members::ChannelMembersProjection;
    use crate::projections::channels::ChannelProjection;
    use crate::projections::dm_identities::DmIdentitiesProjection;
    use crate::projections::dm_message_recipients::DmMessageRecipientsProjection;
    use crate::projections::dm_messages::DmMessagesProjection;
    use crate::projections::emotes::EmotesProjection;
    use crate::projections::forum::ForumProjection;
    use crate::projections::gallery::{GalleryFeedbackProjection, GalleryWorkProjection};
    use crate::projections::incidents::IncidentProjection;
    use crate::projections::layouts::LayoutsProjection;
    use crate::projections::lore::{
        LoreBindingProjection, LoreCommitProjection, LoreFileChangeProjection,
        LorePromoteProjection, LoreRepoProjection, LoreTokenProjection,
    };
    use crate::projections::messages::MessagesProjection;
    use crate::projections::noop::NoopProjection;
    use crate::projections::owner::OwnerProjection;
    use crate::projections::payments::PaymentsProjection;
    use crate::projections::project_decisions::ProjectDecisionProjection;
    use crate::projections::project_handovers::ProjectHandoverProjection;
    use crate::projections::project_reviews::ProjectReviewProjection;
    use crate::projections::project_rules::ProjectRuleProjection;
    use crate::projections::project_tasks::ProjectTaskProjection;
    use crate::projections::project_runs::{ProjectRunProjection, ProjectWorkerProjection};
    use crate::projections::reactions::ReactionsProjection;
    use crate::projections::registry::{ProjectionRegistration, TypeRegistry};
    use crate::projections::user_deletion::UserDeletionProjection;
    use crate::projections::users::UsersProjection;
    use crate::projections::voice_restrictions::VoiceRestrictionsProjection;
    use crate::projections::webhooks::WebhooksProjection;
    use crate::projections::whiteboard_docs::WhiteboardDocsProjection;
    use crate::projections::wiki::{WikiProjection, WikiRevisionProjection};
    use std::sync::Arc;

    let entries = vec![
        ProjectionRegistration {
            event_types: &["role_assigned", "role_removed", "channel_settings_updated"],
            handler: Arc::new(AuditProjection),
            index_name: "audit",
            record_type_name: "wabidb::projections::audit::AuditEntry",
        },
        ProjectionRegistration {
            event_types: &[
                "message_created",
                "message_edited",
                "message_deleted",
                "channel_messages_cleared",
            ],
            handler: Arc::new(MessagesProjection),
            index_name: "messages,message_by_id_v1",
            record_type_name: "wabidb::projections::messages::MessageRecord",
        },
        ProjectionRegistration {
            event_types: &["reaction_added", "reaction_removed"],
            handler: Arc::new(ReactionsProjection),
            index_name: "reactions",
            record_type_name: "wabidb::projections::reactions::Reaction",
        },
        ProjectionRegistration {
            event_types: &[
                "channel_member_added",
                "channel_member_removed",
                "channel_members_changed",
            ],
            handler: Arc::new(ChannelMembersProjection),
            index_name: "channel_members",
            record_type_name: "wabidb::projections::channel_members::ChannelMemberRecord",
        },
        ProjectionRegistration {
            event_types: crate::projections::voice_restrictions::EVENTS,
            handler: Arc::new(VoiceRestrictionsProjection),
            index_name: "mutes,deafens",
            record_type_name: "wabidb::domain::{MuteRecord,DeafenRecord}",
        },
        ProjectionRegistration {
            event_types: &["dm_message_created"],
            handler: Arc::new(DmMessagesProjection),
            index_name: "dm_messages",
            record_type_name: "wabidb::projections::dm_messages::DmMessageRecord",
        },
        ProjectionRegistration {
            event_types: &["dm_message_recipient_added"],
            handler: Arc::new(DmMessageRecipientsProjection),
            index_name: "dm_message_recipients",
            record_type_name: "wabidb::projections::dm_message_recipients::DmRecipientRecord",
        },
        ProjectionRegistration {
            event_types: &["dm_identity_registered", "dm_onetime_prekey_consumed"],
            handler: Arc::new(DmIdentitiesProjection),
            index_name: "dm_identities",
            record_type_name: "wabidb::projections::dm_identities::DmIdentityRecord",
        },
        ProjectionRegistration {
            event_types: &["user_registered", "user_updated"],
            handler: Arc::new(UsersProjection),
            index_name: "users",
            record_type_name: "wabidb::projections::users::UserRecord",
        },
        // Guest tombstone. One handler per event type is enforced, so this
        // projection owns `user_deleted` and cascades removal across the
        // users / channel_members / dm_identities indexes itself.
        ProjectionRegistration {
            event_types: &["user_deleted"],
            handler: Arc::new(UserDeletionProjection),
            index_name: "users",
            record_type_name: "wabidb::domain::UserDeleted",
        },
        ProjectionRegistration {
            event_types: &["owner_claimed"],
            handler: Arc::new(OwnerProjection),
            index_name: "server_meta",
            record_type_name: "wabidb::projections::owner::OwnerRecord",
        },
        ProjectionRegistration {
            event_types: &["emote_upserted", "emote_deleted"],
            handler: Arc::new(EmotesProjection),
            index_name: "emotes",
            record_type_name: "wabidb::domain::Emote",
        },
        ProjectionRegistration {
            event_types: &["webhook_upserted"],
            handler: Arc::new(WebhooksProjection),
            index_name: "webhooks",
            record_type_name: "wabidb::domain::Webhook",
        },
        ProjectionRegistration {
            event_types: &["whiteboard_doc_upserted"],
            handler: Arc::new(WhiteboardDocsProjection),
            index_name: "whiteboard_docs",
            record_type_name: "wabidb::domain::WhiteboardDoc",
        },
        ProjectionRegistration {
            event_types: &["user_layout_upserted"],
            handler: Arc::new(LayoutsProjection),
            index_name: "user_layouts",
            record_type_name: "wabidb::domain::UserLayout",
        },
        ProjectionRegistration {
            event_types: &["call_session_created", "call_session_ended"],
            handler: Arc::new(CallSessionsProjection),
            index_name: "call_sessions",
            record_type_name: "wabidb::projections::call_sessions::CallSession",
        },
        ProjectionRegistration {
            event_types: &["call_participant_joined"],
            handler: Arc::new(CallParticipantsProjection),
            index_name: "call_participants",
            record_type_name: "wabidb::projections::call_participants::CallParticipant",
        },
        ProjectionRegistration {
            event_types: &["call_signal_emitted"],
            handler: Arc::new(CallSignalsProjection),
            index_name: "call_signals",
            record_type_name: "wabidb::projections::call_signals::CallSignal",
        },
        ProjectionRegistration {
            event_types: &["channel_created", "channel_updated", "channel_deleted"],
            handler: Arc::new(ChannelProjection),
            index_name: "channels",
            record_type_name: "wabidb::projections::channels::Channel",
        },
        ProjectionRegistration {
            event_types: &["wiki_page_created", "wiki_page_edited", "wiki_page_deleted"],
            handler: Arc::new(WikiProjection),
            index_name: "wiki_pages",
            record_type_name: "wabidb::projections::wiki::WikiPageRecord",
        },
        ProjectionRegistration {
            event_types: &["wiki_revision_created"],
            handler: Arc::new(WikiRevisionProjection),
            index_name: "wiki_revisions",
            record_type_name: "wabidb::projections::wiki::WikiRevisionRecord",
        },
        ProjectionRegistration {
            event_types: &["project_run_updated"], handler: Arc::new(ProjectRunProjection),
            index_name: "project_runs", record_type_name: "wabidb::projections::project_runs::ProjectRun",
        },
        ProjectionRegistration {
            event_types: &["project_worker_updated_v1"], handler: Arc::new(ProjectWorkerProjection),
            index_name: "project_workers", record_type_name: "wabidb::projections::project_runs::ProjectWorker",
        },
        ProjectionRegistration {
            event_types: &["project_task_created", "project_task_updated"],
            handler: Arc::new(ProjectTaskProjection),
            index_name: "project_tasks",
            record_type_name: "wabidb::projections::project_tasks::ProjectTaskRecord",
        },
        ProjectionRegistration {
            event_types: &["project_decision_saved"],
            handler: Arc::new(ProjectDecisionProjection),
            index_name: "project_decisions",
            record_type_name: "wabidb::projections::project_decisions::ProjectDecisionRecord",
        },
        ProjectionRegistration {
            event_types: &["project_review_saved"],
            handler: Arc::new(ProjectReviewProjection),
            index_name: "project_reviews",
            record_type_name: "wabidb::projections::project_reviews::ProjectReviewRecord",
        },
        ProjectionRegistration {
            event_types: &["project_handover_saved"],
            handler: Arc::new(ProjectHandoverProjection),
            index_name: "project_handovers",
            record_type_name: "wabidb::projections::project_handovers::ProjectHandoverRecord",
        },
        ProjectionRegistration {
            event_types: &["project_rule_saved"],
            handler: Arc::new(ProjectRuleProjection),
            index_name: "project_rules",
            record_type_name: "wabidb::projections::project_rules::ProjectRuleRecord",
        },
        ProjectionRegistration {
            event_types: &[
                "forum_thread_created",
                "forum_post_created",
                "forum_post_edited",
                "forum_post_deleted",
                "forum_post_voted",
                "forum_post_solution_set",
                "forum_thread_meta_updated",
            ],
            handler: Arc::new(ForumProjection),
            index_name: "forum_posts",
            record_type_name: "wabidb::projections::forum::ForumPostRecord",
        },
        ProjectionRegistration {
            event_types: &["incident_created", "incident_updated", "incident_resolved"],
            handler: Arc::new(IncidentProjection),
            index_name: "incidents",
            record_type_name: "wabidb::projections::incidents::IncidentRecord",
        },
        ProjectionRegistration {
            event_types: &["album_created", "album_updated", "album_deleted"],
            handler: Arc::new(AlbumProjection),
            index_name: "albums,album_by_id",
            record_type_name: "wabidb::projections::albums::AlbumRecord",
        },
        ProjectionRegistration {
            event_types: &[
                "album_item_added",
                "album_item_updated",
                "album_item_removed",
            ],
            handler: Arc::new(AlbumItemsProjection),
            index_name: "album_items",
            record_type_name: "wabidb::projections::album_items::AlbumItemRecord",
        },
        ProjectionRegistration {
            event_types: &["lore_repo_registered", "lore_repo_deleted"],
            handler: Arc::new(LoreRepoProjection),
            index_name: "lore_repos",
            record_type_name: "wabidb::projections::lore::LoreRepoRecord",
        },
        ProjectionRegistration {
            event_types: &["lore_binding_set", "lore_binding_removed"],
            handler: Arc::new(LoreBindingProjection),
            index_name: "lore_bindings",
            record_type_name: "wabidb::projections::lore::LoreBindingRecord",
        },
        ProjectionRegistration {
            event_types: &["lore_promoted"],
            handler: Arc::new(LorePromoteProjection),
            index_name: "lore_promotes",
            record_type_name: "wabidb::projections::lore::LorePromoteRecord",
        },
        ProjectionRegistration {
            event_types: &["lore_commit"],
            handler: Arc::new(LoreCommitProjection),
            index_name: "lore_commits",
            record_type_name: "wabidb::projections::lore::LoreCommitRecord",
        },
        ProjectionRegistration {
            event_types: &["lore_file_change"],
            handler: Arc::new(LoreFileChangeProjection),
            index_name: "lore_file_changes",
            record_type_name: "wabidb::projections::lore::LoreFileChangeRecord",
        },
        ProjectionRegistration {
            event_types: &["lore_token_minted", "lore_token_revoked"],
            handler: Arc::new(LoreTokenProjection),
            index_name: "lore_tokens",
            record_type_name: "wabidb::projections::lore::LoreTokenRecord",
        },
        ProjectionRegistration {
            event_types: &[
                "gallery_work_uploaded",
                "gallery_work_edited",
                "gallery_work_deleted",
            ],
            handler: Arc::new(GalleryWorkProjection),
            index_name: "gallery_works",
            record_type_name: "wabidb::projections::gallery::GalleryWorkRecord",
        },
        ProjectionRegistration {
            event_types: &["gallery_feedback_added", "gallery_feedback_deleted"],
            handler: Arc::new(GalleryFeedbackProjection),
            index_name: "gallery_feedback",
            record_type_name: "wabidb::projections::gallery::GalleryFeedbackRecord",
        },
        ProjectionRegistration {
            event_types: &[
                "payment_account_link_upserted",
                "payment_account_link_deleted",
                "payment_intent_created",
                "payment_intent_confirmed",
                "payment_intent_rejected",
                "payment_policy_upserted",
                "payment_user_block_upserted",
                "payment_user_block_deleted",
            ],
            handler: Arc::new(PaymentsProjection),
            index_name:
                "payment_account_links,payment_intents,payment_policies,payment_user_blocks",
            record_type_name: "wabidb::projections::payments",
        },
        ProjectionRegistration {
            event_types: &[crate::projections::service_access::EVENT],
            handler: Arc::new(crate::projections::service_access::ServiceAccessProjection),
            index_name: crate::projections::service_access::INDEX,
            record_type_name: "wabidb::projections::service_access::ServiceAccess",
        },
        ProjectionRegistration {
            event_types: &[crate::projections::community_roster::EVENT],
            handler: Arc::new(crate::projections::community_roster::CommunityRosterProjection),
            index_name: crate::projections::community_roster::INDEX,
            record_type_name: "wabidb::projections::community_roster::CommunityRosterRecord",
        },
        ProjectionRegistration {
            event_types: &[
                crate::projections::room_placement::EVENT,
                crate::projections::room_placement::INIT_EVENT,
            ],
            handler: Arc::new(crate::projections::room_placement::RoomPlacementProjection),
            index_name: crate::projections::room_placement::INDEX,
            record_type_name: "wabidb::projections::room_placement::RoomPlacementRecord",
        },
        ProjectionRegistration {
            event_types: &[crate::projections::upload_revocations::EVENT],
            handler: Arc::new(crate::projections::upload_revocations::UploadRevocationsProjection),
            index_name: crate::projections::upload_revocations::INDEX,
            record_type_name: "wabidb::projections::upload_revocations::RevokedUploadRecord",
        },
        ProjectionRegistration {
            event_types: &[crate::projections::auth_revocations::EVENT],
            handler: Arc::new(crate::projections::auth_revocations::AuthRevocationsProjection),
            index_name: crate::projections::auth_revocations::INDEX,
            record_type_name: "wabidb::projections::auth_revocations::Value",
        },
        ProjectionRegistration {
            event_types: &[crate::projections::recovery_codes::EVENT],
            handler: Arc::new(crate::projections::recovery_codes::RecoveryCodesProjection),
            index_name: crate::projections::recovery_codes::INDEX,
            record_type_name: "wabidb::projections::recovery_codes::Value",
        },
        ProjectionRegistration {
            event_types: &[crate::projections::upload_assets::EVENT],
            handler: Arc::new(crate::projections::upload_assets::UploadAssetsProjection),
            index_name: crate::projections::upload_assets::INDEX,
            record_type_name: "wabidb::projections::upload_assets::UploadAssetRecord",
        },
        ProjectionRegistration {
            event_types: &[crate::projections::friends::EVENT],
            handler: Arc::new(crate::projections::friends::FriendsProjection),
            index_name: crate::projections::friends::INDEX,
            record_type_name: "wabidb::projections::friends::FriendRelationship",
        },
        ProjectionRegistration {
            event_types: &[crate::projections::workspace::EVENT, crate::projections::workspace::DELTA_EVENT],
            handler: Arc::new(crate::projections::workspace::WorkspaceProjection),
            index_name: crate::projections::workspace::INDEX,
            record_type_name: "wabidb::projections::workspace::WorkspaceRecord",
        },
        ProjectionRegistration {
            event_types: &[crate::projections::game_profiles::EVENT],
            handler: Arc::new(crate::projections::game_profiles::GameProfilesProjection),
            index_name: crate::projections::game_profiles::INDEX,
            record_type_name: "wabidb::projections::game_profiles::GameProfileRecord",
        },
        ProjectionRegistration {
            event_types: &["badge_assigned", "badge_removed"],
            handler: Arc::new(BadgesProjection),
            index_name: "user_badges",
            record_type_name: "wabidb::projections::badges::UserBadgeRecord",
        },
        ProjectionRegistration {
            event_types: &[
                "member_joined",
                "member_left",
                "channel_renamed",
            ],
            handler: Arc::new(NoopProjection),
            index_name: "",
            record_type_name: "",
        },
    ];
    // Task 3.2 tests need a handler that fails on a chosen payload.
    #[cfg(test)]
    let entries = {
        let mut entries = entries;
        entries.push(ProjectionRegistration {
            event_types: &[crate::projections::test_poison::EVENT_TYPE],
            handler: Arc::new(crate::projections::test_poison::PoisonProjection),
            index_name: crate::projections::test_poison::INDEX,
            record_type_name: "",
        });
        entries
    };
    let mut entries = entries;
    for module in modules {
        entries.push(ProjectionRegistration {
            event_types: module.event_types,
            handler: Arc::new(crate::domain_modules::DomainHandler::new(module.clone())),
            index_name: "",
            record_type_name: "",
        });
    }
    TypeRegistry::new(entries).map_err(|error| match error {
        // A module naming a taken event type is the host's mistake, not a
        // broken engine.
        WabiError::InternalInvariantViolated { invariant } if !modules.is_empty() => {
            WabiError::Validation { command: "register_domain_module".into(), reason: invariant }
        }
        other => other,
    })
}

#[cfg(test)]
mod message_admission_tests;

#[cfg(test)]
mod node_identity_tests;

#[cfg(test)]
mod workspace_admission_tests;

#[cfg(test)]
mod stream_dir_tests;

#[cfg(test)]
mod quarantine_tests;
#[cfg(test)]
mod key_check_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::format::record::RecordKind;
    use crate::sequencer::types::{CommandCommit, EventToWrite};
    use tempfile::tempdir;

    fn replica_test_config(path: &std::path::Path) -> WabiDbConfig {
        let mut config =
            WabiDbConfig::new(path.to_path_buf(), BootstrapSource::Provided([0xAB; 32]));
        config.allow_init = true;
        config
    }

    async fn reopen_after_drop(config: WabiDbConfig, node_id: Option<&str>) -> WabiDbEngine {
        // Disk workers retain the advisory lock until admitted writes drain.
        // Retry only that teardown delay, leaving other startup errors visible.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let result = match node_id {
                Some(node_id) => {
                    WabiDbEngine::open_with_node_id(config.clone(), node_id.into()).await
                }
                None => WabiDbEngine::open(config.clone()).await,
            };
            match result {
                Ok(engine) => return engine,
                Err(WabiError::AlreadyRunning) if tokio::time::Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err(error) => panic!("could not reopen fixture after writer teardown: {error:?}"),
            }
        }
    }

    #[tokio::test]
    async fn open_backfills_album_id_index_from_legacy_snapshot() {
        use crate::projections::albums::{encode_record, AlbumProjection, AlbumRecord, ID_INDEX};

        let dir = tempdir().unwrap();
        let engine = WabiDbEngine::open(replica_test_config(dir.path()))
            .await
            .unwrap();
        let stream = "albums:user:1";
        engine.get_or_create_stream_key(stream).await.unwrap();
        let mut album = AlbumRecord {
            album_id: String::new(),
            scope_type: "user".into(),
            scope_id: "1".into(),
            name: "Legacy album".into(),
            description: String::new(),
            owner_user_id: 1,
            cover_url: String::new(),
            created_at_micros: 1,
            updated_at_micros: 1,
            is_deleted: false,
        };
        let (response_tx, _response_rx) = tokio::sync::oneshot::channel();
        let outcome = engine
            .run_command(CommandCommit {
                room_owner_precondition: None,
                caller_user_id: 1,
                caller_device_id: "album-migration-test".into(),
                command_name: "create_album".into(),
                idempotency_key: None,
                events: vec![EventToWrite {
                    stream_id: stream.into(),
                    event_type: "album_created".into(),
                    stream_kind: 6,
                    record_kind: RecordKind::Event,
                    plaintext: encode_record(&album),
                }],
                essential: true,
                response_tx,
            })
            .await
            .unwrap();
        album.album_id = format!("alb_{:x}", outcome.commit_seq);
        assert_eq!(
            AlbumProjection::get_album_by_id(&engine.projection_state(), &album.album_id)
                .unwrap(),
            Some(album.clone())
        );
        drop(engine);

        // Remove only the derived lookup to reproduce an older snapshot.
        let stopped = crate::tests::wait_for_stopped_engine(dir.path()).await;
        let (legacy, watermark) = ProjectionState::load_snapshot(dir.path()).unwrap().unwrap();
        assert_eq!(watermark, outcome.commit_seq);
        legacy.remove(ID_INDEX, album.album_id.as_bytes());
        legacy.save_snapshot(dir.path()).unwrap();
        drop(stopped);

        let restarted = reopen_after_drop(replica_test_config(dir.path()), None).await;
        let state = restarted.projection_state();
        assert_eq!(state.applied_commit_seq(), watermark);
        assert_eq!(state.index_len(ID_INDEX), 1);
        assert_eq!(
            AlbumProjection::get_album_by_id(&state, &album.album_id).unwrap(),
            Some(album)
        );
        let (persisted, persisted_watermark) =
            ProjectionState::load_snapshot(dir.path()).unwrap().unwrap();
        assert_eq!(persisted_watermark, watermark);
        assert_eq!(persisted.index_len(ID_INDEX), 1);
    }

    #[tokio::test]
    async fn call_creation_preflight_preserves_parent_for_queued_creates_and_replay() {
        use crate::domain::CallSession;
        use crate::projections::call_sessions::{decode_value, INDEX_NAME};
        use crate::sequencer::types::RoomOwnerPrecondition;

        let dir = tempdir().unwrap();
        let engine = WabiDbEngine::open_with_node_id(replica_test_config(dir.path()), "site-a".into())
            .await
            .unwrap();
        let stream = "call_session:queued-call";
        engine.get_or_create_stream_key(stream).await.unwrap();
        let make = |room: &str| {
            let (response_tx, response_rx) = tokio::sync::oneshot::channel();
            (
                CommandCommit {
                    room_owner_precondition: Some(RoomOwnerPrecondition {
                        channel_id: room.into(),
                        owner_node_id: "site-a".into(),
                        expected_epoch: None,
                    }),
                    caller_user_id: 1,
                    caller_device_id: "call-parent-test".into(),
                    command_name: "create_call_session".into(),
                    idempotency_key: None,
                    events: vec![EventToWrite {
                        stream_id: stream.into(),
                        event_type: "call_session_created".into(),
                        stream_kind: 6,
                        record_kind: RecordKind::Event,
                        plaintext: serde_json::to_vec(&CallSession::new(
                            "queued-call",
                            room,
                            "audio-call",
                            1,
                            10,
                            "webrtc",
                        ))
                        .unwrap(),
                    }],
                    essential: true,
                    response_tx,
                },
                response_rx,
            )
        };
        let sender = engine.sequencer().unwrap().sender().clone();
        let (first, first_rx) = make("ch_first");
        let (rebind, rebind_rx) = make("ch_different");
        // Both commands are ready before the current-thread runtime yields.
        sender.try_send(first).unwrap();
        sender.try_send(rebind).unwrap();
        let accepted = first_rx.await.unwrap().unwrap();
        assert!(
            matches!(rebind_rx.await.unwrap(), Err(WabiError::Validation { command, .. })
            if command == "room_owner_precondition")
        );
        assert_eq!(engine.barrier().current(), accepted.commit_seq);
        let entries =
            crate::commit_index::batcher::read_all_entries(&dir.path().join("global/commit-index"))
                .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(
            decode_value(
                &engine
                    .projection_state()
                    .get(INDEX_NAME, b"queued-call")
                    .unwrap()
            )
            .unwrap()
            .channel_id,
            "ch_first"
        );
        drop(sender);
        drop(engine);
        let stopped = crate::tests::wait_for_stopped_engine(dir.path()).await;
        std::fs::remove_file(dir.path().join("projections/snapshot.json")).unwrap();
        drop(stopped);
        let reopened = reopen_after_drop(replica_test_config(dir.path()), Some("site-a")).await;
        assert_eq!(reopened.barrier().current(), accepted.commit_seq);
        assert_eq!(
            decode_value(
                &reopened
                    .projection_state()
                    .get(INDEX_NAME, b"queued-call")
                    .unwrap()
            )
            .unwrap()
            .channel_id,
            "ch_first"
        );
    }

    #[tokio::test]
    async fn room_placement_event_is_projected_and_restored_after_restart() {
        use crate::projections::room_placement::{
            decode, stream_id, RoomPlacementRecord, EVENT, INDEX,
        };

        let dir = tempdir().unwrap();
        let engine = WabiDbEngine::open(replica_test_config(dir.path()))
            .await
            .unwrap();
        let channel_id = "ch_placement_restart";
        let stream = stream_id(channel_id);
        engine.get_or_create_stream_key(&stream).await.unwrap();
        let placement = RoomPlacementRecord {
            schema_version: 1,
            channel_id: channel_id.into(),
            epoch: 1,
            owner_node_id: "site-a".into(),
            replica_node_ids: vec!["site-b".into()],
        };
        let (response_tx, _response_rx) = tokio::sync::oneshot::channel();
        engine
            .run_command(CommandCommit {
                room_owner_precondition: None,
                caller_user_id: 1,
                caller_device_id: "placement-test".into(),
                command_name: "record_room_placement".into(),
                idempotency_key: None,
                events: vec![EventToWrite {
                    stream_id: stream,
                    event_type: EVENT.into(),
                    stream_kind: 6,
                    record_kind: RecordKind::Event,
                    plaintext: serde_json::to_vec(&placement).unwrap(),
                }],
                essential: true,
                response_tx,
            })
            .await
            .unwrap();
        assert_eq!(
            decode(
                &engine
                    .projection_state()
                    .get(INDEX, channel_id.as_bytes())
                    .unwrap()
            )
            .unwrap(),
            placement
        );
        drop(engine);

        // Exercise event replay even if shutdown created a projection snapshot.
        let stopped = crate::tests::wait_for_stopped_engine(dir.path()).await;
        let snapshot = dir.path().join("projections/snapshot.json");
        if snapshot.exists() {
            std::fs::remove_file(snapshot).unwrap();
        }
        drop(stopped);

        let restarted = reopen_after_drop(replica_test_config(dir.path()), None).await;
        assert_eq!(
            decode(
                &restarted
                    .projection_state()
                    .get(INDEX, channel_id.as_bytes())
                    .unwrap()
            )
            .unwrap(),
            placement
        );
    }

    #[tokio::test]
    async fn room_placement_preflight_rejects_queued_duplicate_and_stale_write() {
        use crate::projections::room_placement::{
            decode, stream_id, RoomPlacementRecord, EVENT, INDEX,
        };
        use crate::sequencer::types::RoomOwnerPrecondition;

        let dir = tempdir().unwrap();
        let engine = WabiDbEngine::open_with_node_id(replica_test_config(dir.path()), "site-a".into())
            .await
            .unwrap();
        let channel_id = "ch_queued_placement";
        let stream = stream_id(channel_id);
        engine.get_or_create_stream_key(&stream).await.unwrap();
        engine
            .get_or_create_stream_key("room-write-probe")
            .await
            .unwrap();
        let sender = engine.sequencer.as_ref().unwrap().sender().clone();
        let make_command = |epoch| {
            let (response_tx, response_rx) = tokio::sync::oneshot::channel();
            let placement = RoomPlacementRecord {
                schema_version: 1,
                channel_id: channel_id.into(),
                epoch,
                owner_node_id: "site-a".into(),
                replica_node_ids: vec![],
            };
            (
                CommandCommit {
                    room_owner_precondition: None,
                    caller_user_id: 1,
                    caller_device_id: "placement-preflight-test".into(),
                    command_name: "record_room_placement".into(),
                    idempotency_key: None,
                    events: vec![EventToWrite {
                        stream_id: stream.clone(),
                        event_type: EVENT.into(),
                        stream_kind: 6,
                        record_kind: RecordKind::Event,
                        plaintext: serde_json::to_vec(&placement).unwrap(),
                    }],
                    essential: true,
                    response_tx,
                },
                response_rx,
            )
        };
        let (first, first_rx) = make_command(1);
        let (duplicate, duplicate_rx) = make_command(1);
        let (stale_tx, stale_rx) = tokio::sync::oneshot::channel();
        let stale_room_write = CommandCommit {
            room_owner_precondition: Some(RoomOwnerPrecondition {
                channel_id: channel_id.into(),
                owner_node_id: "site-a".into(),
                expected_epoch: None,
            }),
            caller_user_id: 1,
            caller_device_id: "placement-preflight-test".into(),
            command_name: "stale_room_write".into(),
            idempotency_key: None,
            events: vec![EventToWrite {
                stream_id: "room-write-probe".into(),
                event_type: "room_write_probe".into(),
                stream_kind: 6,
                record_kind: RecordKind::Event,
                plaintext: vec![],
            }],
            essential: true,
            response_tx: stale_tx,
        };
        sender.send(first).await.unwrap();
        sender.send(duplicate).await.unwrap();
        sender.send(stale_room_write).await.unwrap();
        first_rx.await.unwrap().unwrap();
        assert!(duplicate_rx.await.unwrap().is_err());
        assert!(stale_rx.await.unwrap().is_err());
        let entries =
            crate::commit_index::batcher::read_all_entries(&dir.path().join("global/commit-index"))
                .unwrap();
        assert_eq!(entries.len(), 1, "rejected placement must not be durable");
        assert_eq!(
            decode(
                &engine
                    .projection_state()
                    .get(INDEX, channel_id.as_bytes())
                    .unwrap()
            )
            .unwrap()
            .epoch,
            1
        );

        let (second, second_rx) = make_command(2);
        sender.send(second).await.unwrap();
        second_rx.await.unwrap().unwrap();
        assert_eq!(
            decode(
                &engine
                    .projection_state()
                    .get(INDEX, channel_id.as_bytes())
                    .unwrap()
            )
            .unwrap()
            .epoch,
            2
        );
    }

    #[tokio::test]
    async fn local_command_rejects_unsafe_stream_before_writing_any_event() {
        let dir = tempdir().unwrap();
        let engine = WabiDbEngine::open(replica_test_config(dir.path()))
            .await
            .unwrap();
        let safe_id = "reactions:msg_1:👍🏽:removed";
        for unsafe_id in ["../outside".to_owned(), "a".repeat(256)] {
            for id in [safe_id, unsafe_id.as_str()] {
                engine.get_or_create_stream_key(id).await.unwrap();
            }
            let (response_tx, _) = tokio::sync::oneshot::channel();
            let command = CommandCommit {
                room_owner_precondition: None,
                caller_user_id: 1,
                caller_device_id: "stream-validation-device".into(),
                command_name: "stream_validation_probe".into(),
                idempotency_key: None,
                events: [safe_id, unsafe_id.as_str()]
                    .into_iter()
                    .map(|id| EventToWrite {
                        stream_id: id.into(),
                        event_type: "stream_validation_probe_event".into(),
                        stream_kind: 6,
                        record_kind: RecordKind::Event,
                        plaintext: b"probe".to_vec(),
                    })
                    .collect(),
                essential: true,
                response_tx,
            };
            assert!(matches!(
                engine.run_command(command).await,
                Err(WabiError::Validation { .. })
            ));
            assert!(
                !dir.path().join("streams").exists(),
                "an invalid later event must not leave earlier segment bytes"
            );
            assert!(crate::commit_index::batcher::read_all_entries(
                &dir.path().join("global/commit-index")
            )
            .unwrap()
            .is_empty());
            assert!(engine.is_healthy());
        }
    }

    #[tokio::test]
    async fn fenced_replica_validates_and_applies_ordered_segment_extensions() {
        let source_dir = tempdir().unwrap();
        let replica_dir = tempdir().unwrap();
        let source = WabiDbEngine::open(replica_test_config(source_dir.path()))
            .await
            .unwrap();
        let stream_id = "reactions:msg_1:👍🏽:removed";
        source.get_or_create_stream_key(stream_id).await.unwrap();
        let commit = |payload: &[u8]| {
            let (response_tx, _response_rx) = tokio::sync::oneshot::channel();
            CommandCommit {
                room_owner_precondition: None,
                caller_user_id: 1,
                caller_device_id: "regional-device".into(),
                command_name: "regional_probe".into(),
                idempotency_key: None,
                events: vec![EventToWrite {
                    stream_id: stream_id.into(),
                    event_type: "regional_probe_event".into(),
                    stream_kind: 1,
                    record_kind: RecordKind::Event,
                    plaintext: payload.to_vec(),
                }],
                essential: true,
                response_tx,
            }
        };
        source.run_command(commit(b"first")).await.unwrap();
        let index_dir = source_dir.path().join("global/commit-index");
        let first_entry = crate::commit_index::batcher::read_all_entries(&index_dir)
            .unwrap()
            .remove(0);
        let segment_path = source_dir
            .path()
            .join("streams/channel")
            .join(crate::sequencer::stream_dir_name(stream_id))
            .join("events/00000001.wseg");
        let first_segment = tokio::fs::read(&segment_path).await.unwrap();

        source.run_command(commit(b"second")).await.unwrap();
        let entries = crate::commit_index::batcher::read_all_entries(&index_dir).unwrap();
        let second_entry = entries[1].clone();
        let extended_segment = tokio::fs::read(&segment_path).await.unwrap();
        assert!(extended_segment.starts_with(&first_segment));

        tokio::fs::write(replica_dir.path().join(WRITER_FENCE_MARKER), b"fenced\n")
            .await
            .unwrap();
        let replica = WabiDbEngine::open(replica_test_config(replica_dir.path()))
            .await
            .unwrap();
        assert!(replica.local_writer_fenced().await);
        assert!(replica.durable_writer_fenced());
        for invalid_id in ["../outside".to_owned(), "a".repeat(256)] {
            assert!(replica
                .ingest_replicated_commit(
                    first_entry.clone(),
                    vec![(invalid_id.clone(), 1, 1, first_segment.clone())],
                )
                .await
                .is_err());
            assert!(!replica.key_registry.lock().await.has_stream(&invalid_id));
        }
        let mut mismatched = first_entry.clone();
        mismatched.event_refs[0].stream_id_hash = [0x5a; 16];
        assert!(replica
            .ingest_replicated_commit(
                mismatched,
                vec![(stream_id.into(), 1, 1, first_segment.clone())],
            )
            .await
            .is_err());
        assert!(!replica_dir.path().join("streams").exists());
        assert!(!replica.key_registry.lock().await.has_stream(stream_id));
        let first = (stream_id.into(), 1, 1, first_segment.clone());
        replica
            .ingest_replicated_commit(first_entry.clone(), vec![first])
            .await
            .unwrap();
        for folder in ["", "streams", "streams/channel"] {
            assert!(
                crate::storage::fsync::call_log::count(&replica_dir.path().join(folder)) > 0,
                "the name of a new folder in ./{folder} was not fsynced"
            );
        }
        assert_eq!(replica.barrier().current(), first_entry.commit_seq);
        assert_eq!(
            replica
                .projection_state()
                .get("events", b"regional_probe_event"),
            Some(b"first".to_vec())
        );

        let mut corrupt = extended_segment.clone();
        corrupt[second_entry.event_refs[0].offset as usize
            + crate::format::record::HEADER_LEN as usize] ^= 1;
        assert!(replica
            .ingest_replicated_commit(
                second_entry.clone(),
                vec![(stream_id.into(), 1, 1, corrupt)]
            )
            .await
            .is_err());
        let replica_segment = replica_dir
            .path()
            .join("streams/channel")
            .join(crate::sequencer::stream_dir_name(stream_id))
            .join("events/00000001.wseg");
        assert_eq!(
            tokio::fs::read(&replica_segment).await.unwrap(),
            first_segment
        );

        let second = (stream_id.into(), 1, 1, extended_segment.clone());
        replica
            .ingest_replicated_commit(second_entry.clone(), vec![second.clone()])
            .await
            .unwrap();
        replica
            .ingest_replicated_commit(second_entry.clone(), vec![second])
            .await
            .unwrap();
        assert_eq!(
            tokio::fs::read(&replica_segment).await.unwrap(),
            extended_segment
        );
        assert_eq!(replica.barrier().current(), second_entry.commit_seq);
        assert_eq!(
            replica
                .projection_state()
                .get("events", b"regional_probe_event"),
            Some(b"second".to_vec())
        );
        assert_eq!(
            crate::commit_index::batcher::read_all_entries(
                &replica_dir.path().join("global/commit-index")
            )
            .unwrap()
            .len(),
            2
        );

        assert!(source
            .ingest_replicated_commit(second_entry.clone(), vec![])
            .await
            .is_err());
        *source.write_fence.write().await = true;
        assert!(!source.durable_writer_fenced());
        assert!(source
            .ingest_replicated_commit(second_entry, vec![])
            .await
            .is_err());
        drop(replica);
        let restarted = reopen_after_drop(replica_test_config(replica_dir.path()), None).await;
        assert!(restarted.local_writer_fenced().await);
        assert_eq!(
            restarted
                .projection_state()
                .get("events", b"regional_probe_event"),
            Some(b"second".to_vec())
        );
    }

    #[tokio::test]
    async fn open_with_provided_key() {
        let dir = tempdir().unwrap();
        let config = WabiDbConfig {
            data_dir: dir.path().to_path_buf(),
            bootstrap_source: BootstrapSource::Provided([0xABu8; 32]),
            bootstrap_salt: None,
            allow_init: true,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        };
        let engine = WabiDbEngine::open(config).await.unwrap();
        assert_eq!(engine.bootstrap_key(), &[0xABu8; 32]);
        assert_eq!(engine.data_dir(), dir.path());
        assert!(engine.sequencer.is_some());
        assert!(engine.is_writer_running());
        assert!(engine.is_healthy());
        assert!(engine._process_lock.is_some());
    }

    /// If the commit-index batcher task exits (flush error, abort), every
    /// later write fails at `batcher.submit` even though the sequencer loop is
    /// still running. Health must reflect that, and the write error must say
    /// the engine halted rather than surface a generic channel error.
    #[tokio::test]
    async fn batcher_exit_makes_engine_unhealthy_and_writes_report_halt() {
        let dir = tempdir().unwrap();
        let engine = WabiDbEngine::open(replica_test_config(dir.path()))
            .await
            .unwrap();
        let stream = "albums:user:1";
        engine.get_or_create_stream_key(stream).await.unwrap();
        assert!(engine.is_healthy());

        // Stop the batcher task, as an error return from `flush_batch` would.
        let batcher = engine._batcher_handle.as_ref().expect("batcher task");
        batcher.abort();
        for _ in 0..200 {
            if batcher.is_finished() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(batcher.is_finished(), "batcher task should have exited");

        assert!(
            !engine.is_healthy(),
            "engine must report unhealthy once the batcher has exited"
        );
        assert!(!engine.is_writer_running());

        let (response_tx, _response_rx) = tokio::sync::oneshot::channel();
        let error = engine
            .run_command(CommandCommit {
                room_owner_precondition: None,
                caller_user_id: 1,
                caller_device_id: "batcher-exit-test".into(),
                command_name: "create_album".into(),
                idempotency_key: None,
                events: vec![EventToWrite {
                    stream_id: stream.into(),
                    event_type: "album_created".into(),
                    stream_kind: 6,
                    record_kind: RecordKind::Event,
                    plaintext: vec![],
                }],
                essential: true,
                response_tx,
            })
            .await
            .expect_err("a write after batcher exit must fail");
        let message = error.to_string();
        assert!(
            message.contains("engine halted"),
            "error should say the engine halted, got: {message}"
        );
        assert!(
            !matches!(error, WabiError::Io(_)),
            "must not be a generic I/O error: {error:?}"
        );
    }

    #[test]
    fn projection_only_test_engine_does_not_claim_a_live_writer() {
        let engine = WabiDbEngine::new_for_tests();
        assert!(engine.projection_state().is_healthy());
        assert!(!engine.is_writer_running());
        assert!(!engine.is_healthy());
    }

    #[tokio::test]
    async fn open_with_missing_dir_requires_allow_init() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("nope");
        let config = WabiDbConfig {
            data_dir: missing,
            bootstrap_source: BootstrapSource::Provided([0u8; 32]),
            bootstrap_salt: None,
            allow_init: false,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        };
        let err = WabiDbEngine::open(config).await.unwrap_err();
        assert!(matches!(err, WabiError::Corrupt { .. }), "got {err:?}");
    }

    #[tokio::test]
    async fn open_with_allow_init_creates_dir() {
        let dir = tempdir().unwrap();
        let new_dir = dir.path().join("new");
        let config = WabiDbConfig {
            data_dir: new_dir.clone(),
            bootstrap_source: BootstrapSource::Provided([0u8; 32]),
            bootstrap_salt: None,
            allow_init: true,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        };
        let engine = WabiDbEngine::open(config).await.unwrap();
        assert!(new_dir.exists());
        assert_eq!(engine.data_dir(), new_dir);
    }

    #[tokio::test]
    async fn open_with_keychain_errors() {
        let dir = tempdir().unwrap();
        let config = WabiDbConfig {
            data_dir: dir.path().to_path_buf(),
            bootstrap_source: BootstrapSource::Keychain,
            bootstrap_salt: None,
            allow_init: true,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        };
        let err = WabiDbEngine::open(config).await.unwrap_err();
        assert!(matches!(err, WabiError::KeychainUnavailable), "got {err:?}");
    }

    #[tokio::test]
    async fn open_creates_lock_file() {
        let dir = tempdir().unwrap();
        let config = WabiDbConfig {
            data_dir: dir.path().to_path_buf(),
            bootstrap_source: BootstrapSource::Provided([0u8; 32]),
            bootstrap_salt: None,
            allow_init: true,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        };
        let engine = WabiDbEngine::open(config).await.unwrap();
        let lock_path = dir.path().join(".lock");
        assert!(lock_path.exists(), "lock file should exist");
        let pid_str = std::fs::read_to_string(&lock_path).unwrap();
        let pid: u32 = pid_str.trim().parse().unwrap();
        assert_eq!(pid, std::process::id());
        // The inode stays in place after release so a second opener cannot
        // race an unlink and acquire a different lock file.
        drop(engine);
        assert!(
            lock_path.exists(),
            "the advisory lock inode must remain after drop"
        );
        reopen_after_drop(
            WabiDbConfig::new(
                dir.path().to_path_buf(),
                BootstrapSource::Provided([0u8; 32]),
            ),
            None,
        )
        .await;
    }

    #[tokio::test]
    async fn open_creates_storage_manifest() {
        let dir = tempdir().unwrap();
        let config = WabiDbConfig {
            data_dir: dir.path().to_path_buf(),
            bootstrap_source: BootstrapSource::Provided([0u8; 32]),
            bootstrap_salt: None,
            allow_init: true,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        };
        let _engine = WabiDbEngine::open(config).await.unwrap();
        let manifest_path = dir.path().join("storage-manifest.json");
        assert!(manifest_path.exists(), "manifest file should exist");
        let text = std::fs::read_to_string(&manifest_path).unwrap();
        assert!(text.contains("\"schema_version\": 1"));
        assert!(text.contains("\"engine_version\": \"0.1.0\""));
    }

    #[tokio::test]
    async fn lock_file_prevents_second_engine() {
        let dir = tempdir().unwrap();
        let config = WabiDbConfig {
            data_dir: dir.path().to_path_buf(),
            bootstrap_source: BootstrapSource::Provided([0u8; 32]),
            bootstrap_salt: None,
            allow_init: true,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        };
        let _engine = WabiDbEngine::open(config.clone()).await.unwrap();

        // Second open on the same dir should fail with AlreadyRunning
        let err = WabiDbEngine::open(config).await.unwrap_err();
        assert!(
            matches!(err, WabiError::AlreadyRunning),
            "expected AlreadyRunning, got {err:?}"
        );
    }

    #[tokio::test]
    async fn open_creates_commit_index_dir() {
        let dir = tempdir().unwrap();
        let config = WabiDbConfig {
            data_dir: dir.path().to_path_buf(),
            bootstrap_source: BootstrapSource::Provided([0u8; 32]),
            bootstrap_salt: None,
            allow_init: true,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: None,
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        };
        let _engine = WabiDbEngine::open(config).await.unwrap();
        let cidx_dir = dir.path().join("global").join("commit-index");
        assert!(cidx_dir.exists(), "commit index dir should exist");
    }

    #[tokio::test]
    async fn unlocked_pid_file_does_not_block_container_restart() {
        // Container restart scenario: the previous run (same PID in a fresh
        // PID namespace) crashed leaving its .lock behind. The new boot must
        // reuse that inode once the OS releases the prior owner's lock.
        let dir = tempdir().unwrap();
        let lock_path = dir.path().join(".lock");

        // A matching diagnostic PID never confers ownership.
        std::fs::write(&lock_path, std::process::id().to_string()).unwrap();

        let config = WabiDbConfig {
            data_dir: dir.path().to_path_buf(),
            bootstrap_source: BootstrapSource::Provided([0u8; 32]),
            bootstrap_salt: None,
            allow_init: true,
            replication_config: None,
            sync_transport: None,
            // This old compatibility input no longer changes lock ownership.
            test_boot_wallclock_override: Some(std::time::SystemTime::now()),
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        };
        // Its PID and timestamp are diagnostic only. With no OS lock owner,
        // a prior process's file is reusable without removal.
        let engine = WabiDbEngine::open(config).await.unwrap();
        assert_eq!(engine.data_dir(), dir.path());
    }

    #[tokio::test]
    async fn advisory_lock_cannot_be_stolen_by_pid_or_wallclock_override() {
        let dir = tempdir().unwrap();
        let lock_path = dir.path().join(".lock");
        let _held = locks::try_acquire_process_lock(&lock_path).unwrap().unwrap();

        let config = WabiDbConfig {
            data_dir: dir.path().to_path_buf(),
            bootstrap_source: BootstrapSource::Provided([0u8; 32]),
            bootstrap_salt: None,
            allow_init: true,
            replication_config: None,
            sync_transport: None,
            test_boot_wallclock_override: Some(SystemTime::now() + Duration::from_secs(3600)),
            accept_unmatched_root_key: false,
            numbers_in_use: Vec::new(),
        };
        let err = WabiDbEngine::open(config).await.unwrap_err();
        assert!(
            matches!(err, WabiError::AlreadyRunning),
            "the OS lock owner must keep its lock; got {err:?}"
        );
    }
}
