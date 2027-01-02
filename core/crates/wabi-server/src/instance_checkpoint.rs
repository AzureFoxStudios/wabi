//! A live backup: the server stands still for a moment, the database and the
//! files beside it are copied as they are at that moment, and everything goes
//! into one encrypted file.
//!
//! No proof that a copy is complete for things outside the data and uploads
//! folders, and no permission to run it: a restored copy stays inactive.
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::task::JoinHandle;
use wabidb::{
    engine::{ChangesHeld, TemporaryCopy},
    error::{Result, WabiError},
};

use crate::{instance_operations::Quiescent, state::AppState};

/// The application and its database stand still until this value goes.
pub struct StandingStill {
    guards: Guards,
    state: Arc<AppState>,
}

struct Guards {
    /// Set before anything goes on: what is read later does not belong to what was
    /// read before.
    went_on: Arc<AtomicBool>,
    _changes: ChangesHeld,
    _operations: Quiescent,
}

impl Drop for Guards {
    fn drop(&mut self) {
        self.went_on.store(true, Ordering::SeqCst);
    }
}

impl StandingStill {
    /// Must run outside ordinary request/callback admission. Application work
    /// drains first, and nothing new begins until this value goes: a file that
    /// belongs to a change in the database is on the disk then. The database
    /// takes no changes meanwhile either, also not from work that goes past the
    /// admission, so the files that are copied later belong to its last change.
    pub async fn begin(state: Arc<AppState>) -> anyhow::Result<Self> {
        if !matches!(
            state.config.server_role,
            crate::config::ServerRole::Authority
        ) {
            anyhow::bail!("checkpoint boundary requires an Authority instance");
        }
        // Nobody should stand still for a copy that is refused then.
        if !state.wdb.engine().can_make_a_temporary_copy() {
            anyhow::bail!("an earlier copy of the database is still being made or read; try again when it is done");
        }
        let operations = state.instance_operations.quiesce().await?;
        let changes = state.wdb.engine_handle().hold_changes().await;
        let guards = Guards { went_on: Arc::default(), _changes: changes, _operations: operations };
        Ok(Self { guards, state })
    }

    /// [`begin`](Self::begin), but everybody goes on when what was running does not
    /// end in time.
    pub async fn begin_within(state: Arc<AppState>, limit: Duration) -> anyhow::Result<Self> {
        within(limit, "drain", Self::begin(state)).await
    }

    /// Copy the database and look at every page of the copy.
    pub async fn copy_database(self) -> anyhow::Result<InstanceCheckpointBoundary> {
        let engine = self.state.wdb.engine_handle();
        if !engine.is_healthy() {
            anyhow::bail!("the database does not take changes, so what is on the disk is not sure enough for a backup");
        }
        let database = engine.temporary_copy().await?;
        Ok(InstanceCheckpointBoundary { database, guards: self.guards, state: self.state })
    }

    /// [`copy_database`](Self::copy_database) with a time limit. A copy that takes
    /// longer ends by itself later and is deleted; everybody goes on at once.
    pub async fn copy_database_within(self, limit: Duration) -> anyhow::Result<InstanceCheckpointBoundary> {
        within(limit, "database copy", self.copy_database()).await
    }
}

async fn within<T>(
    limit: Duration,
    what: &str,
    work: impl std::future::Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<T> {
    if limit.is_zero() {
        anyhow::bail!("checkpoint {what} timeout must be positive");
    }
    tokio::time::timeout(limit, work)
        .await
        .map_err(|_| anyhow::anyhow!("checkpoint {what} deadline elapsed"))?
}

pub struct InstanceCheckpointBoundary {
    database: TemporaryCopy,
    guards: Guards,
    state: Arc<AppState>,
}

/// How much longer than its own limit a copy of the files is waited for. It looks at
/// the time itself, but not while a disk does not answer.
const DISK_DOES_NOT_ANSWER: Duration = Duration::from_secs(2);

impl InstanceCheckpointBoundary {
    /// Let everything stand still ([`StandingStill`]) and copy the database, both
    /// without a time limit.
    pub async fn prepare(state: Arc<AppState>) -> anyhow::Result<Self> {
        StandingStill::begin(state).await?.copy_database().await
    }

    /// The number of the last change in the backup.
    pub fn applied_seq(&self) -> u64 {
        self.database.newest_change()
    }

    /// A number for everything the database in the backup holds.
    pub fn content_fingerprint(&self) -> &str {
        self.database.content_fingerprint()
    }

    /// Read only, while the application stands still. The number of the last
    /// change is not the highest number any copy of this server ever gave.
    pub(crate) fn source_identity(
        &self,
    ) -> crate::instance_archive::source_context::FrozenSourceIdentity {
        crate::instance_archive::source_context::FrozenSourceIdentity::capture(
            &self.state,
            self.applied_seq(),
            self.content_fingerprint(),
        )
    }

    /// Stream an encrypted backup of the data and uploads folders. The only
    /// thing that is written unencrypted on the way is the copy of the database,
    /// beside the database itself; it is deleted at the end.
    /// Caller must be outside normal admission and provide resource limits.
    /// Restores remain inactive; this never certifies external state or HA.
    pub fn export_encrypted(
        self,
        recipient: String,
        output: std::path::PathBuf,
        limits: crate::instance_archive::LiveExportLimits,
    ) -> JoinHandle<Result<crate::instance_archive::LiveArchiveReceipt>> {
        let at_most = limits.copy_timeout.saturating_add(DISK_DOES_NOT_ANSWER);
        self.with_files(at_most, move |frozen| {
            let state = frozen.state;
            let result = (|| -> anyhow::Result<_> {
                let data = std::fs::canonicalize(&state.config.data_dir)?;
                let uploads = std::fs::canonicalize(&state.config.uploads_dir)?;
                // File-backed blacklist policy must be in one of the captured
                // roots even when no policy file has been written yet.
                let blacklist = std::path::Path::new(&state.config.blacklist_file);
                let parent = blacklist
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .unwrap_or(std::path::Path::new("."));
                let blacklist = std::fs::canonicalize(parent)?.join(
                    blacklist
                        .file_name()
                        .ok_or_else(|| anyhow::anyhow!("blacklist path needs a file name"))?,
                );
                if !blacklist.starts_with(&data) && !blacklist.starts_with(&uploads) {
                    anyhow::bail!(
                        "external blacklist policy needs a coordinated inventory participant"
                    );
                }
                if state.config.lore.enabled
                    || state
                        .addon_switches
                        .try_read()
                        .map_err(|_| anyhow::anyhow!("addon state is not drained"))?
                        .resolve("lore", Some("WABI_LORE_ENABLED"), false)
                {
                    anyhow::bail!("enabled Lore needs an external-store checkpoint participant");
                }
                #[cfg(feature = "wabi-lore")]
                if state
                    .lore_service
                    .try_read()
                    .map_err(|_| anyhow::anyhow!("Lore state is not drained"))?
                    .is_some()
                {
                    anyhow::bail!(
                        "active Lore service needs an external-store checkpoint participant"
                    );
                }
                // The logging appender/pruner is not an admitted canonical
                // writer. Never silently copy a changing log subtree as state.
                let log_dir = std::env::var("WABI_LOG_DIR").unwrap_or_else(|_| "./logs".into());
                if let Ok(logs) = std::fs::canonicalize(log_dir) {
                    if logs.starts_with(&data) || logs.starts_with(&uploads) {
                        anyhow::bail!(
                            "logs inside a state root need an explicit inventory classification"
                        );
                    }
                }
                let metadata = crate::instance_archive::LiveCheckpointMetadata::of_a_new_backup(
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)?
                        .as_millis()
                        .try_into()?,
                    frozen.applied_seq(),
                    frozen.content_fingerprint(),
                    state.wdb.engine().root_key_name(),
                    state.config.node_id.clone(),
                    serde_json::to_value(&state.config)?,
                );
                crate::instance_archive::export_frozen(
                    crate::instance_archive::FrozenExport {
                        data: std::path::Path::new(&state.config.data_dir),
                        uploads: std::path::Path::new(&state.config.uploads_dir),
                        database: frozen.database(),
                        jwt_secret: &state.config.jwt_secret,
                        root_key: state.wdb.engine().bootstrap_key(),
                        metadata,
                        went_on: frozen.went_on,
                        gone: &|| {
                            let uploads = std::path::Path::new(&state.config.uploads_dir);
                            let look = state.upload_registry.gone_since_the_last_look(uploads, state.wdb.engine());
                            Ok(tokio::runtime::Handle::current().block_on(look)?)
                        },
                    },
                    &recipient,
                    &output,
                    limits,
                )
            })();
            result.map_err(|error| refused(error.to_string()))
        })
    }

    /// Run `copy` on a thread for slow work. Everything stands still until it is
    /// done, also when nobody waits for the answer any more, but not longer than
    /// `at_most`: a disk that does not answer must not hold up the server for ever.
    /// Then `copy` goes on to its end, and [`Frozen::check`] says that it was in
    /// vain.
    ///
    /// It must perform synchronous file work, never call admitted handlers or
    /// database writes. Its caller still owns the complete path inventory,
    /// encryption, cleanup and restore acceptance contract.
    pub fn with_files<T, F>(self, at_most: Duration, copy: F) -> JoinHandle<Result<T>>
    where
        T: Send + 'static,
        F: FnOnce(Frozen<'_>) -> Result<T> + Send + 'static,
    {
        let Self { database, guards, state } = self;
        let went_on = Arc::clone(&guards.went_on);
        tokio::spawn(async move {
            let _still = guards;
            let work = tokio::task::spawn_blocking(move || {
                copy(Frozen { state: &state, database: &database, went_on: &went_on })
            });
            match tokio::time::timeout(at_most, work).await {
                Ok(Ok(done)) => done,
                Ok(Err(stopped)) => match stopped.try_into_panic() {
                    Ok(panic) => std::panic::resume_unwind(panic),
                    Err(stopped) => Err(stopped.into()),
                },
                Err(_) => Err(refused("a disk did not answer in time. The server goes on without this backup".into())),
            }
        })
    }
}

fn refused(reason: String) -> WabiError {
    WabiError::Validation { command: "live_checkpoint_export".into(), reason }
}

/// What a copy of the files works with while everything stands still.
pub struct Frozen<'a> {
    pub state: &'a AppState,
    database: &'a TemporaryCopy,
    went_on: &'a Arc<AtomicBool>,
}

impl Frozen<'_> {
    /// The copy of the database.
    pub fn database(&self) -> &Path {
        self.database.path()
    }

    /// The number of the last change in it.
    pub fn applied_seq(&self) -> u64 {
        self.database.newest_change()
    }

    /// A number for everything it holds.
    pub fn content_fingerprint(&self) -> &str {
        self.database.content_fingerprint()
    }

    /// To be asked after the last look at a file, and before the copy counts as
    /// one. An error: the server went on meanwhile, so the files and the database
    /// need not belong together.
    pub fn check(&self) -> Result<()> {
        if self.went_on.load(Ordering::SeqCst) {
            return Err(refused("the server went on before everything was copied".into()));
        }
        Ok(())
    }
}
