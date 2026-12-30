//! A live backup: the server stands still for a moment, the database and the
//! files beside it are copied as they are at that moment, and everything goes
//! into one encrypted file.
//!
//! No proof that a copy is complete for things outside the data and uploads
//! folders, and no permission to run it: a restored copy stays inactive.
use std::{sync::Arc, time::Duration};
use tokio::task::JoinHandle;
use wabidb::engine::{ChangesHeld, TemporaryCopy};

use crate::{instance_operations::Quiescent, state::AppState};

pub struct InstanceCheckpointBoundary {
    database: TemporaryCopy,
    fingerprint: String,
    _changes: ChangesHeld,
    _operations: Quiescent,
    state: Arc<AppState>,
}

impl InstanceCheckpointBoundary {
    /// Set an async deadline for admission drain and the copy of the database.
    /// On timeout pending preparation and its guards are dropped. Synchronous
    /// validation cannot be preempted; a late result is refused too. This is
    /// not a deadline for a started blocking copy of the files.
    pub async fn prepare_with_timeout(
        state: Arc<AppState>,
        timeout: Duration,
    ) -> anyhow::Result<Self> {
        if timeout.is_zero() {
            anyhow::bail!("checkpoint drain timeout must be positive");
        }
        let deadline = tokio::time::Instant::now()
            .checked_add(timeout)
            .ok_or_else(|| anyhow::anyhow!("checkpoint drain timeout is out of range"))?;
        let boundary = tokio::time::timeout_at(deadline, Self::prepare(state))
            .await
            .map_err(|_| anyhow::anyhow!("checkpoint drain deadline elapsed"))??;
        if tokio::time::Instant::now() >= deadline {
            anyhow::bail!("checkpoint drain deadline elapsed");
        }
        Ok(boundary)
    }

    /// Must run outside ordinary request/callback admission. Application work
    /// drains first, and nothing new begins until this value goes: a file that
    /// belongs to a change in the database is on the disk then. The database
    /// takes no changes meanwhile either, also not from work that goes past the
    /// admission, so the files that are copied later belong to its last change.
    pub async fn prepare(state: Arc<AppState>) -> anyhow::Result<Self> {
        if !matches!(
            state.config.server_role,
            crate::config::ServerRole::Authority
        ) {
            anyhow::bail!("checkpoint boundary requires an Authority instance");
        }
        let operations = state.instance_operations.quiesce().await?;
        let engine = state.wdb.engine_handle();
        let changes = engine.hold_changes().await;
        if !engine.is_healthy() {
            anyhow::bail!("the database does not take changes, so what is on the disk is not sure enough for a backup");
        }
        let database = engine.temporary_copy().await?;
        // Of the copy, which is what goes into the backup, and with a look at
        // every page of it.
        let (database, fingerprint) = tokio::task::spawn_blocking(move || {
            let fingerprint = wabidb::inspect::fingerprint(database.path())?.blake3;
            Ok::<_, wabidb::error::WabiError>((database, fingerprint))
        })
        .await??;
        Ok(Self { database, fingerprint, _changes: changes, _operations: operations, state })
    }

    /// The number of the last change in the backup.
    pub fn applied_seq(&self) -> u64 {
        self.database.newest_change()
    }

    /// A number for everything the database in the backup holds.
    pub fn content_fingerprint(&self) -> &str {
        &self.fingerprint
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
    ) -> JoinHandle<wabidb::error::Result<crate::instance_archive::LiveArchiveReceipt>> {
        self.with_files(move |state, database, seq, fingerprint| {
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
                    seq,
                    fingerprint,
                    state.wdb.engine().root_key_name(),
                    state.config.node_id.clone(),
                    serde_json::to_value(&state.config)?,
                );
                crate::instance_archive::export_frozen(
                    crate::instance_archive::FrozenExport {
                        data: std::path::Path::new(&state.config.data_dir),
                        uploads: std::path::Path::new(&state.config.uploads_dir),
                        database,
                        jwt_secret: &state.config.jwt_secret,
                        root_key: state.wdb.engine().bootstrap_key(),
                        metadata,
                    },
                    &recipient,
                    &output,
                    limits,
                )
            })();
            result.map_err(|error| wabidb::error::WabiError::Validation {
                command: "live_checkpoint_export".into(),
                reason: error.to_string(),
            })
        })
    }

    /// Own all guards inside blocking I/O. Cancelling the caller or aborting a
    /// started blocking JoinHandle cannot resume writers early. `copy` gets the
    /// copy of the database, the number of its last change and its fingerprint.
    /// It must perform synchronous file work, never call admitted handlers or
    /// database writes. Its caller still owns the complete path inventory,
    /// encryption, cleanup and restore acceptance contract.
    pub fn with_files<T, F>(self, copy: F) -> JoinHandle<wabidb::error::Result<T>>
    where
        T: Send + 'static,
        F: FnOnce(&AppState, &std::path::Path, u64, &str) -> wabidb::error::Result<T> + Send + 'static,
    {
        tokio::task::spawn_blocking(move || {
            copy(&self.state, self.database.path(), self.applied_seq(), self.content_fingerprint())
        })
    }
}
