//! Upload ownership registry for files served under the generic `/uploads/` URL space.
//!
//! The registry records upload ownership and revocations. Upload URLs remain
//! capability URLs, but the serve path consults revocations. Losing this file
//! can expose a previously revoked upload, so corrupt state must fail closed.
//!
//! Storage layout on disk:
//!   `<data_dir>/upload_registry.json`

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::io::AsyncWriteExt;
use tokio::sync::RwLock;
use wabidb::{
    engine::WabiDbEngine,
    projections::{upload_assets as asset_projection, upload_revocations as revocation_projection},
    command::{CommandCommit, EventToWrite, RoomOwnerPrecondition},
};

/// Classification of an uploaded file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UploadKind {
    Attachment,
    Avatar,
    Profile,
    Branding,
    Whiteboard,
    Other,
}

impl UploadKind {
    #[allow(dead_code)]
    pub fn as_str(&self) -> &'static str {
        match self {
            UploadKind::Attachment => "attachment",
            UploadKind::Avatar => "avatar",
            UploadKind::Profile => "profile",
            UploadKind::Branding => "branding",
            UploadKind::Whiteboard => "whiteboard",
            UploadKind::Other => "other",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadMeta {
    /// Final filename as served at `/uploads/{filename}` (e.g. `{uuid}.jpg`).
    pub filename: String,
    /// Original client-provided filename.
    pub original_name: String,
    pub channel_id: Option<String>,
    pub uploader_id: Option<i64>,
    pub kind: UploadKind,
    pub size: u64,
    pub created_at: DateTime<Utc>,
    /// When the file was last written to, as it was when its bytes were known to
    /// be the published ones. A start reads a file again only if that is another
    /// moment now. A note of the registry; whoever asks for an entry gets none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unchanged_since: Option<DateTime<Utc>>,
}

impl UploadMeta {
    fn without_note(&self) -> Self {
        Self { unchanged_since: None, ..self.clone() }
    }
}

/// Why nobody gets a file that is not closed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Lost {
    /// Nothing is there.
    Missing,
    /// Other bytes than the uploaded ones.
    Changed,
    /// The disk, or the system, does not give them out.
    Unreadable,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct UploadRegistryData {
    files: HashMap<String, UploadMeta>,
    /// Revoked filenames. A revoked file returns 410 from serve paths.
    #[serde(default)]
    revoked: HashSet<String>,
    /// What the server did not find when it last looked. Nobody gets such a file.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    lost: BTreeMap<String, Lost>,
    /// Closed files whose bytes were not there when they were to be erased. When they come
    /// back, as with a disk that was away, they go.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    erase_when_back: BTreeSet<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyUploadBackfillReport {
    pub registry_entries: usize,
    pub already_canonical: usize,
    pub revoked: usize,
    pub missing: usize,
    pub eligible: usize,
    pub committed: usize,
    pub deferred: usize,
}

/// JSON-persisted registry of uploaded-file ownership and revocations.
///
/// `get`/`list`/`by_channel`/`total_bytes_for_channel` are read-side operators
/// for future admin tooling; `record` is the only write-path consumer today.
#[derive(Clone, Debug)]
pub struct UploadRegistry {
    data_path: PathBuf,
    inner: Arc<RwLock<UploadRegistryData>>,
    /// Held while somebody looks for the lost files ([`UploadRegistry::look_again`]).
    looking: Arc<tokio::sync::Mutex<()>>,
}

impl UploadRegistry {
    /// Refuse a restored Authority with a nonempty uploads tree but no revocation history.
    /// Empty fresh installations can create the registry on their first upload.
    pub fn new_for_authority(
        data_dir: impl Into<PathBuf>,
        uploads_dir: impl AsRef<Path>,
    ) -> io::Result<Self> {
        let registry = Self::new_persistent(data_dir)?;
        match std::fs::symlink_metadata(&registry.data_path) {
            Ok(_) => return Ok(registry),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        match std::fs::read_dir(uploads_dir.as_ref()) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry?;
                    // An earlier startup may have made its empty staging
                    // directory before this guard ran. Only that exact empty
                    // real directory is harmless; staged bytes still block.
                    if entry.file_name() == ".tmp" {
                        let metadata = std::fs::symlink_metadata(entry.path())?;
                        if metadata.is_dir()
                            && !metadata.file_type().is_symlink()
                            && std::fs::read_dir(entry.path())?.next().transpose()?.is_none()
                        {
                            continue;
                        }
                    }
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "uploads directory is not empty but upload_registry.json is missing; restore the matching registry before starting the Authority",
                    ));
                }
                Ok(registry)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(registry),
            Err(error) => Err(error),
        }
    }

    pub fn new_persistent(data_dir: impl Into<PathBuf>) -> io::Result<Self> {
        let data_path: PathBuf = data_dir.into().join("upload_registry.json");
        let data = match std::fs::symlink_metadata(&data_path) {
            Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
                serde_json::from_slice::<UploadRegistryData>(&std::fs::read(&data_path)?)
                    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?
            }
            Ok(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "upload registry must be a regular file",
                ));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => UploadRegistryData::default(),
            Err(error) => return Err(error),
        };
        Ok(Self {
            data_path,
            inner: Arc::new(RwLock::new(data)),
            looking: Arc::default(),
        })
    }

    /// Make the private folder for bytes that are still arriving. The registry is
    /// saved before the first of them: a server stopped in its first upload would
    /// otherwise find files without a registry and refuse to start.
    pub async fn prepare_staging(&self, uploads_dir: &Path) -> io::Result<PathBuf> {
        {
            let guard = self.inner.write().await;
            match tokio::fs::symlink_metadata(&self.data_path).await {
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => self.persist_locked(&guard).await?,
                Err(error) => return Err(error),
            }
        }
        let staging_dir = uploads_dir.join(".tmp");
        tokio::fs::create_dir_all(&staging_dir).await?;
        Ok(staging_dir)
    }

    /// Record ownership of an uploaded file.
    ///
    /// The caller must not report a successful upload when this write fails.
    pub async fn record(
        &self,
        filename: &str,
        original_name: &str,
        channel_id: Option<String>,
        uploader_id: Option<i64>,
        kind: UploadKind,
        size: u64,
    ) -> io::Result<()> {
        let mut guard = self.inner.write().await;
        if let Some(existing) = guard.files.get(filename) {
            if existing.original_name != original_name
                || existing.channel_id != channel_id
                || existing.uploader_id != uploader_id
                || existing.kind != kind
                || existing.size != size
            {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "upload filename already has different metadata",
                ));
            }
            // Retry after an event commit or failed rename must keep the
            // original timestamp so the canonical record stays identical.
            return self.persist_locked(&guard).await;
        }
        let meta = UploadMeta {
            filename: filename.to_string(),
            original_name: original_name.to_string(),
            channel_id,
            uploader_id,
            kind,
            size,
            created_at: Utc::now(),
            unchanged_since: None,
        };
        guard.files.insert(filename.to_string(), meta);
        self.persist_locked(&guard).await
    }

    /// Keep a new upload outside the public file route until its ownership
    /// record is durable. A failed save leaves no file at the public path.
    pub async fn publish_bytes(
        &self,
        uploads_dir: &Path,
        engine: &WabiDbEngine,
        filename: &str,
        original_name: &str,
        channel_id: Option<String>,
        room_owner_precondition: Option<RoomOwnerPrecondition>,
        uploader_id: Option<i64>,
        kind: UploadKind,
        bytes: &[u8],
    ) -> io::Result<()> {
        validate_room_guard(channel_id.as_deref(), room_owner_precondition.as_ref(), false)?;
        let mut components = Path::new(filename).components();
        if !matches!(components.next(), Some(std::path::Component::Normal(_)))
            || components.next().is_some()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "upload filename must be one path component",
            ));
        }
        crate::upload_limits::require_room(uploads_dir, bytes.len() as u64).await?;
        let staging_dir = self.prepare_staging(uploads_dir).await?;
        let staging_path = registry_staging_path(&staging_dir, filename);
        let result = async {
            let written = match tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&staging_path)
                .await
            {
                Ok(mut file) => {
                    file.write_all(bytes).await?;
                    file.sync_all().await?;
                    file.metadata().await?
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    let metadata = tokio::fs::symlink_metadata(&staging_path).await?;
                    if !metadata.is_file()
                        || metadata.file_type().is_symlink()
                        || metadata.len() != bytes.len() as u64
                        || sha256_file(&staging_path).await? != hex::encode(Sha256::digest(bytes))
                    {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "existing staged upload bytes differ",
                        ));
                    }
                    metadata
                }
                Err(error) => return Err(error),
            };
            sync_upload_directory(&staging_dir).await?;
            self.record(
                filename,
                original_name,
                channel_id,
                uploader_id,
                kind,
                bytes.len() as u64,
            )
            .await?;
            self.prepare_published(
                filename,
                &hex::encode(Sha256::digest(bytes)),
                engine,
                room_owner_precondition,
            )
            .await?;
            tokio::fs::rename(&staging_path, uploads_dir.join(filename)).await?;
            sync_upload_directory(uploads_dir).await?;
            self.note_published(filename, &written).await;
            Ok(())
        }
        .await;
        // Even an ambiguous commit error may have durably published the
        // expectation. Keep the private bytes for verified startup recovery.
        result
    }

    /// Look up ownership metadata for a filename.
    #[allow(dead_code)]
    pub async fn get(&self, filename: &str) -> Option<UploadMeta> {
        let guard = self.inner.read().await;
        guard.files.get(filename).map(UploadMeta::without_note)
    }

    /// List all recorded files.
    #[allow(dead_code)]
    pub async fn list(&self) -> Vec<UploadMeta> {
        let guard = self.inner.read().await;
        let mut all: Vec<UploadMeta> = guard.files.values().map(UploadMeta::without_note).collect();
        all.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        all
    }

    /// List all recorded files belonging to a channel.
    #[allow(dead_code)]
    pub async fn by_channel(&self, channel_id: &str) -> Vec<UploadMeta> {
        let guard = self.inner.read().await;
        guard
            .files
            .values()
            .filter(|m| m.channel_id.as_deref() == Some(channel_id))
            .map(UploadMeta::without_note)
            .collect()
    }

    /// Total bytes recorded on disk for a channel.
    #[allow(dead_code)]
    pub async fn total_bytes_for_channel(&self, channel_id: &str) -> u64 {
        self.by_channel(channel_id)
            .await
            .iter()
            .map(|m| m.size)
            .sum()
    }

    /// Build legacy JSON-only fixtures for migration checks.
    #[cfg(test)]
    async fn revoke(&self, filename: &str) -> io::Result<bool> {
        let mut guard = self.inner.write().await;
        let newly_inserted = guard.revoked.insert(filename.to_string());
        // Keep the in-memory denial if the durable write fails. A repeated
        // request must retry persistence even when the name is already set.
        self.persist_locked(&guard).await?;
        Ok(newly_inserted)
    }

    /// Save the denial in the database before acknowledging it.
    /// The JSON registry remains a local compatibility copy. Keep an in-memory
    /// denial even if either durable write fails.
    pub async fn revoke_canonical(
        &self,
        filename: &str,
        engine: &WabiDbEngine,
        actor_user_id: u64,
    ) -> io::Result<bool> {
        let newly_inserted = !self.is_revoked(filename).await;
        self.revoke_all(&[filename.to_owned()], engine, actor_user_id).await?;
        Ok(newly_inserted)
    }

    /// Several denials. With an error some of them may be saved
    /// (`is_closed_for_good`); the denial in memory holds for all.
    pub async fn revoke_all(&self, filenames: &[String], engine: &WabiDbEngine, actor_user_id: u64) -> io::Result<()> {
        if !filenames.iter().all(|name| revocation_projection::valid_filename(name)) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid upload filename",
            ));
        }
        let mut guard = self.inner.write().await;
        guard.revoked.extend(filenames.iter().cloned());
        guard.lost.retain(|name, _| !filenames.contains(name));
        let mut unsaved = Vec::new();
        for name in filenames {
            if !revocation_is_saved(engine, name)? {
                unsaved.push(name.as_str());
            }
        }
        if !unsaved.is_empty() {
            commit_revocations(engine, &unsaved, actor_user_id).await?;
        }
        self.persist_locked(&guard).await
    }

    /// Whether the denial is saved in the database, not only held in memory.
    pub fn is_closed_for_good(&self, filename: &str, engine: &WabiDbEngine) -> io::Result<bool> {
        revocation_is_saved(engine, filename)
    }

    /// The files recorded as uploaded to one of `rooms` that still open.
    pub async fn open_files_of_rooms(&self, rooms: &[String]) -> Vec<String> {
        let guard = self.inner.read().await;
        let mut names: Vec<String> = guard.files.values()
            .filter(|file| file.channel_id.as_ref().is_some_and(|room| rooms.contains(room)) && !guard.revoked.contains(&file.filename))
            .map(|file| file.filename.clone())
            .collect();
        names.sort();
        names
    }

    /// Erase the bytes of a file that is closed for good. `Ok(false)`: nothing was
    /// there, and should they come back, they are erased then. `before` runs when
    /// there is something to erase, and an error of it keeps the bytes.
    ///
    /// Only the closing saved in the database counts, not the one in memory: a
    /// start that finds a file neither closed nor on the disk calls it lost.
    pub async fn erase_revoked_bytes(
        &self,
        uploads_dir: &Path,
        engine: &WabiDbEngine,
        filename: &str,
        before: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<bool> {
        if !revocation_projection::valid_filename(filename) || !revocation_is_saved(engine, filename)? {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "only a closed upload is erased"));
        }
        // Its upload is about to put the bytes in place.
        let staging_dir = uploads_dir.join(".tmp");
        for staged in [Some(registry_staging_path(&staging_dir, filename)), resumable_staging_path(&staging_dir, filename)].into_iter().flatten() {
            if tokio::fs::try_exists(&staged).await? {
                return Err(io::Error::new(io::ErrorKind::WouldBlock, "the upload has not ended"));
            }
        }
        let path = uploads_dir.join(filename);
        match tokio::fs::symlink_metadata(&path).await {
            Ok(found) if found.is_file() => {}
            Ok(_) => return Err(io::Error::new(io::ErrorKind::InvalidData, "the upload is not a regular file")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                self.erase_when_back(filename).await?;
                return Ok(false);
            }
            Err(error) => return Err(error),
        }
        before()?;
        match tokio::fs::remove_file(&path).await {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
        }
        sync_upload_directory(uploads_dir).await?;
        Ok(true)
    }

    /// The bytes of this closed file should go, and are not there. With a disk that was away,
    /// or from a backup, they can come back.
    pub async fn erase_when_back(&self, filename: &str) -> io::Result<()> {
        let mut guard = self.inner.write().await;
        if guard.erase_when_back.insert(filename.to_owned()) {
            self.persist_locked(&guard).await?;
        }
        Ok(())
    }

    /// On Authority startup, import older JSON-only denials once and merge
    /// committed denials back into the local registry. Never replace a newer
    /// canonical denial with a stale sidecar's empty set.
    pub async fn reconcile_revocations(&self, engine: &WabiDbEngine) -> io::Result<()> {
        let mut guard = self.inner.write().await;
        let mut canonical = HashSet::new();
        let mut error = None;
        engine
            .projection_state()
            .for_each(
                revocation_projection::INDEX,
                |key, value| match revocation_projection::decode(value) {
                    Ok(record) if key == record.filename.as_bytes() => {
                        canonical.insert(record.filename);
                    }
                    _ => {
                        error = Some(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "invalid canonical upload revocation",
                        ))
                    }
                },
            )
            .map_err(io::Error::other)?;
        if let Some(error) = error {
            return Err(error);
        }
        let mut legacy_only: Vec<_> = guard.revoked.difference(&canonical).cloned().collect();
        legacy_only.sort();
        for filename in legacy_only {
            if !revocation_projection::valid_filename(&filename) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid legacy upload revocation",
                ));
            }
            commit_revocations(engine, &[&filename], 0).await?;
            canonical.insert(filename);
        }
        let before = guard.revoked.len();
        guard.revoked.extend(canonical);
        if guard.revoked.len() != before {
            self.persist_locked(&guard).await?;
        }
        Ok(())
    }

    /// Rebuild metadata that is in the database and not in the registry file, and look
    /// for the bytes of every file. One without them, or with other ones, is lost: nobody
    /// gets it, and everything else goes on. A file is read when it is new here, or was
    /// written to since the last time.
    ///
    /// Refused when most of those that were there the last time are lost at once: then this is
    /// another folder, half of a backup, or a disk that is away. `accepted`: somebody said
    /// that exactly so many are gone for good.
    pub async fn reconcile_published_assets(
        &self,
        uploads_dir: &Path,
        engine: &WabiDbEngine,
        accepted: Option<usize>,
    ) -> io::Result<usize> {
        let mut records = Vec::new();
        let mut invalid = false;
        engine
            .projection_state()
            .for_each(
                asset_projection::INDEX,
                |key, value| match asset_projection::decode(value) {
                    Ok(record) if key == record.filename.as_bytes() => records.push(record),
                    _ => invalid = true,
                },
            )
            .map_err(io::Error::other)?;
        if invalid {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid canonical upload publication record",
            ));
        }
        let mut registry = self.inner.clone().write_owned().await;
        let (uploads_dir, data_path) = (uploads_dir.to_path_buf(), self.data_path.clone());
        // Reading takes a second for every gigabyte or two, far longer on a hard
        // disk. It has a thread of its own.
        tokio::task::spawn_blocking(move || {
            let save = |registry: &UploadRegistryData| {
                let bytes = serde_json::to_vec_pretty(registry).map_err(io::Error::other)?;
                write_registry_atomically(&data_path, &bytes)
            };
            let Checked { restored, read, open, lost } = check_published(&mut registry, records, &uploads_dir, save)?;
            let (known, new): (Vec<_>, Vec<_>) = lost.iter().partition(|(name, _)| registry.lost.contains_key(*name));
            if too_many_are_lost(new.len(), open - known.len()) && accepted != Some(new.len()) {
                let told = most_are_lost(&new, open - known.len(), &uploads_dir);
                return Err(io::Error::new(io::ErrorKind::InvalidData, told));
            }
            if !lost.is_empty() {
                let told = lost_files(&lost.iter().collect::<Vec<_>>(), &uploads_dir);
                tracing::error!("{told}");
                eprintln!("Wabi: {told}");
            }
            let lost: BTreeMap<_, _> = lost.into_iter().map(|(name, absent)| (name, absent.why)).collect();
            if restored + read > 0 || lost != registry.lost {
                registry.lost = lost;
                save(&registry)?;
            }
            Ok(restored)
        })
        .await
        .map_err(io::Error::other)?
    }

    /// The file is at the public path now, and its bytes are the published ones: the
    /// next start need not read them. `written`: what the disk said about it when
    /// they were written, or before they were read, so that a change since then
    /// shows. The note is saved with the next change of the registry; without it the
    /// file is read once more.
    pub async fn note_published(&self, filename: &str, written: &std::fs::Metadata) {
        let mut guard = self.inner.write().await;
        guard.lost.remove(filename);
        if let Some(meta) = guard.files.get_mut(filename) {
            meta.unchanged_since = written_at(written);
        }
    }

    /// Explicit stopped-Authority migration for older files whose metadata
    /// exists only in upload_registry.json. Never infer ownership from an
    /// unregistered file or publish a revoked/missing entry.
    pub async fn backfill_legacy_assets(
        &self,
        uploads_dir: &Path,
        engine: &WabiDbEngine,
        limit: usize,
        commit: bool,
    ) -> io::Result<LegacyUploadBackfillReport> {
        if limit == 0 || limit > 1_000 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "legacy upload backfill limit must be between 1 and 1000",
            ));
        }
        let guard = self.inner.read().await;
        let mut entries: Vec<_> = guard
            .files
            .iter()
            .map(|(filename, meta)| (filename.clone(), meta.clone()))
            .collect();
        entries.sort_by(|(left, _), (right, _)| left.cmp(right));
        let mut revoked = guard.revoked.clone();
        drop(guard);
        if revoked
            .iter()
            .any(|filename| !revocation_projection::valid_filename(filename))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid legacy upload revocation",
            ));
        }
        let mut invalid = false;
        engine
            .projection_state()
            .for_each(
                revocation_projection::INDEX,
                |key, value| match revocation_projection::decode(value) {
                    Ok(record) if key == record.filename.as_bytes() => {
                        revoked.insert(record.filename);
                    }
                    _ => invalid = true,
                },
            )
            .map_err(io::Error::other)?;
        if invalid {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid canonical upload revocation",
            ));
        }
        let mut report = LegacyUploadBackfillReport {
            registry_entries: entries.len(),
            ..Default::default()
        };
        let mut selected = Vec::new();
        for (filename, meta) in entries {
            if !revocation_projection::valid_filename(&filename) || meta.filename != filename {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid legacy upload filename or registry key",
                ));
            }
            if revoked.contains(&filename) {
                report.revoked += 1;
                continue;
            }
            if let Some(existing) = engine
                .projection_state()
                .get(asset_projection::INDEX, filename.as_bytes())
                .map_err(io::Error::other)?
            {
                let record = asset_projection::decode(&existing).map_err(io::Error::other)?;
                if record.filename != filename
                    || publication_record(&meta, &record.sha256) != record
                {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "legacy upload registry conflicts with canonical publication",
                    ));
                }
                report.already_canonical += 1;
                continue;
            }
            let path = uploads_dir.join(&filename);
            let metadata = match tokio::fs::symlink_metadata(&path).await {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    report.missing += 1;
                    continue;
                }
                Err(error) => return Err(error),
            };
            if !metadata.is_file()
                || metadata.file_type().is_symlink()
                || metadata.len() != meta.size
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "legacy upload bytes are not a regular file of the recorded size",
                ));
            }
            if report.eligible == limit {
                report.deferred += 1;
                continue;
            }
            let sha256 = sha256_file(&path).await?;
            let record = publication_record(&meta, &sha256);
            let payload = serde_json::to_vec(&record).map_err(io::Error::other)?;
            asset_projection::decode(&payload).map_err(io::Error::other)?;
            report.eligible += 1;
            selected.push((filename, sha256));
        }
        if commit {
            for (filename, sha256) in selected {
                // This operator-only migration requires the Authority to be
                // stopped; it cannot infer a room's live owner from legacy JSON.
                self.prepare_published_inner(&filename, &sha256, engine, None, true)
                    .await?;
                report.committed += 1;
            }
        }
        Ok(report)
    }

    /// True if this filename has been revoked.
    pub async fn is_revoked(&self, filename: &str) -> bool {
        let guard = self.inner.read().await;
        guard.revoked.contains(filename)
    }

    /// What was uploaded under this name was not there when the server last looked. There may
    /// be other bytes, and nobody gets those.
    pub async fn is_lost(&self, filename: &str) -> bool {
        self.why_lost(filename).await.is_some()
    }

    pub async fn why_lost(&self, filename: &str) -> Option<Lost> {
        self.inner.read().await.lost.get(filename).copied()
    }

    /// The names of all lost files.
    pub async fn all_lost(&self) -> Vec<String> {
        self.inner.read().await.lost.keys().cloned().collect()
    }

    /// A live backup could not read these. Nobody gets them, until a look finds them whole.
    pub async fn note_unreadable(&self, filenames: &[&str]) -> io::Result<()> {
        let mut guard = self.inner.write().await;
        let UploadRegistryData { files, revoked, lost, .. } = &mut *guard;
        let mut noted = false;
        for name in filenames {
            let Some(meta) = files.get_mut(*name).filter(|_| !revoked.contains(*name) && !lost.contains_key(*name)) else { continue };
            meta.unchanged_since = None;
            lost.insert((*name).to_owned(), Lost::Unreadable);
            noted = true;
        }
        if noted { self.persist_locked(&guard).await } else { Ok(()) }
    }

    /// Look once more for what was not there. This only reads, which can take a while, and
    /// [`note_seen`](Self::note_seen) changes what has to be changed. `None`: nothing is missing.
    pub async fn look_again(&self, uploads_dir: &Path, engine: &WabiDbEngine) -> io::Result<Option<Seen>> {
        let one_at_a_time = Arc::clone(&self.looking).lock_owned().await;
        let (lost, closed) = {
            let guard = self.inner.read().await;
            (guard.lost.keys().cloned().collect::<Vec<_>>(), guard.erase_when_back.clone())
        };
        if lost.is_empty() && closed.is_empty() {
            return Ok(None);
        }
        let mut records = Vec::with_capacity(lost.len());
        for name in lost {
            let stored = engine.projection_state().get(asset_projection::INDEX, name.as_bytes()).map_err(io::Error::other)?;
            if let Some(stored) = stored {
                records.push(asset_projection::decode(&stored).map_err(io::Error::other)?);
            }
        }
        let folder = uploads_dir.to_path_buf();
        let look = move || {
            let files = records.into_iter().map(|record| {
                let found = find_bytes(&folder, &record, None);
                (record.filename, found)
            });
            let files = files.collect();
            let closed = closed.into_iter().filter(|name| std::fs::symlink_metadata(folder.join(name)).is_ok()).collect();
            Seen { files, closed, _one_at_a_time: one_at_a_time }
        };
        tokio::task::spawn_blocking(look).await.map(Some).map_err(io::Error::other)
    }

    /// A file that was put back opens again, and one that was to be erased goes now.
    pub async fn note_seen(&self, seen: Seen, uploads_dir: &Path, engine: &WabiDbEngine) -> io::Result<()> {
        let mut erased = Vec::new();
        for name in &seen.closed {
            // An error, as of a file that is held open: the next look finds it again.
            match self.erase_revoked_bytes(uploads_dir, engine, name, || Ok(())).await {
                Ok(_) => erased.push(name),
                Err(error) => tracing::warn!(%error, file = %name, "a closed file is back and could not be erased yet"),
            }
        }
        let mut guard = self.inner.write().await;
        let mut changed = !erased.is_empty();
        guard.erase_when_back.retain(|name| !erased.contains(&name));
        let mut back = 0;
        for (name, found) in seen.files {
            // Somebody may have closed it in the meantime.
            let Some(known) = guard.lost.get(&name).copied() else { continue };
            match found {
                Ok(found) => {
                    guard.lost.remove(&name);
                    if let Some(meta) = guard.files.get_mut(&name) {
                        meta.unchanged_since = found.written;
                    }
                    back += 1;
                }
                Err(absent) if absent.why != known => drop(guard.lost.insert(name, absent.why)),
                Err(_) => continue,
            }
            changed = true;
        }
        if back > 0 {
            tracing::info!("{back} uploaded file(s) are back; {} are still missing", guard.lost.len());
        }
        if !erased.is_empty() {
            tracing::info!("{} deleted file(s) came back and were erased", erased.len());
        }
        if changed { self.persist_locked(&guard).await } else { Ok(()) }
    }

    /// Where the bytes of the lost files may still wait for the end of their upload. A start
    /// takes them from there, and may not have been able to.
    pub async fn staged_of_lost(&self, staging_dir: &Path) -> HashSet<PathBuf> {
        let lost = self.all_lost().await;
        lost.iter()
            .flat_map(|name| [Some(registry_staging_path(staging_dir, name)), resumable_staging_path(staging_dir, name)])
            .flatten()
            .collect()
    }

    /// Commit the expected bytes while the file is still private. A receiver
    /// must verify this digest and the actual file before considering it ready.
    pub async fn prepare_published(
        &self,
        filename: &str,
        sha256: &str,
        engine: &WabiDbEngine,
        room_owner_precondition: Option<RoomOwnerPrecondition>,
    ) -> io::Result<()> {
        self.prepare_published_inner(
            filename,
            sha256,
            engine,
            room_owner_precondition,
            false,
        )
        .await
    }

    async fn prepare_published_inner(
        &self,
        filename: &str,
        sha256: &str,
        engine: &WabiDbEngine,
        room_owner_precondition: Option<RoomOwnerPrecondition>,
        allow_unfenced_room: bool,
    ) -> io::Result<()> {
        let guard = self.inner.write().await;
        let meta = guard
            .files
            .get(filename)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "upload metadata is missing"))?;
        validate_room_guard(
            meta.channel_id.as_deref(),
            room_owner_precondition.as_ref(),
            allow_unfenced_room,
        )?;
        let record = publication_record(meta, sha256);
        let payload = serde_json::to_vec(&record).map_err(io::Error::other)?;
        asset_projection::decode(&payload).map_err(io::Error::other)?;
        if let Some(existing) = engine
            .projection_state()
            .get(asset_projection::INDEX, filename.as_bytes())
                .map_err(io::Error::other)?
        {
            if asset_projection::decode(&existing).map_err(io::Error::other)? != record {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "upload identity or digest changed",
                ));
            }
            return Ok(());
        }
        engine
            .run_command(CommandCommit {
                room_owner_precondition,
                caller_user_id: meta
                    .uploader_id
                    .and_then(|id| u64::try_from(id).ok())
                    .unwrap_or(0),
                command_name: asset_projection::EVENT.into(),
                idempotency_key: None,
                essential: true,
                events: vec![EventToWrite {
                    stream_id: asset_projection::STREAM.into(),
                    event_type: asset_projection::EVENT.into(),
                    payload,
                }],
            })
            .await
            .map_err(io::Error::other)?;
        Ok(())
    }

    async fn persist_locked(&self, data: &UploadRegistryData) -> io::Result<()> {
        let bytes = serde_json::to_vec_pretty(data).map_err(io::Error::other)?;
        let path = self.data_path.clone();
        tokio::task::spawn_blocking(move || write_registry_atomically(&path, &bytes))
            .await
            .map_err(io::Error::other)?
    }
}

fn validate_room_guard(
    channel_id: Option<&str>,
    precondition: Option<&RoomOwnerPrecondition>,
    allow_unfenced_room: bool,
) -> io::Result<()> {
    match (channel_id, precondition) {
        (None, None) => Ok(()),
        (Some(_), None) if allow_unfenced_room => Ok(()),
        (Some(channel_id), Some(precondition))
            if !channel_id.is_empty() && precondition.channel_id == channel_id =>
        {
            Ok(())
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "room upload needs a matching owner precondition",
        )),
    }
}

fn publication_record(meta: &UploadMeta, sha256: &str) -> asset_projection::UploadAssetRecord {
    asset_projection::UploadAssetRecord {
        schema_version: 1,
        filename: meta.filename.clone(),
        original_name: meta.original_name.clone(),
        channel_id: meta.channel_id.clone(),
        uploader_id: meta.uploader_id,
        kind: meta.kind.as_str().into(),
        size: meta.size,
        sha256: sha256.to_string(),
        created_at_micros: meta.created_at.timestamp_micros(),
    }
}

fn registry_staging_path(staging_dir: &Path, filename: &str) -> PathBuf {
    staging_dir.join(format!(
        "registry-{}",
        hex::encode(Sha256::digest(filename.as_bytes()))
    ))
}

fn resumable_staging_path(staging_dir: &Path, filename: &str) -> Option<PathBuf> {
    let id = filename.get(..36)?;
    if filename.get(36..37) != Some(".") || uuid::Uuid::parse_str(id).ok()?.to_string() != id {
        return None;
    }
    Some(staging_dir.join(id))
}

/// Reading all files can take minutes: when they come from an older version, or from
/// a backup. What was found out is saved this often, so that a start which is cut
/// off goes on from there.
const SAVE_EVERY: std::time::Duration = std::time::Duration::from_secs(if cfg!(test) { 0 } else { 10 });

/// So many files may be lost at once, and the server starts without them. When it is more,
/// and more than half of those that were there, somebody has to say that this is meant.
const MAY_BE_LOST: usize = 20;

/// `new`: how many are lost now and were there the last time. `there`: how many that was.
/// Losing all of them says the same on a small server; one or two files say nothing.
fn too_many_are_lost(new: usize, there: usize) -> bool {
    (new > MAY_BE_LOST && new * 2 > there) || (new > 2 && new == there)
}

/// For one start, by an operator whose uploads are gone for good: how many that are. The
/// refused start names the number, so a setting that is forgotten lets nothing else pass.
pub const ACCEPT_LOST_UPLOADS: &str = "WABI_ACCEPT_LOST_UPLOADS";

pub fn accepted_losses() -> Option<usize> {
    std::env::var(ACCEPT_LOST_UPLOADS).ok()?.trim().parse().ok()
}

/// What a start found out about the published files.
struct Checked {
    /// Entries that the registry did not have.
    restored: usize,
    /// Files that had to be read.
    read: usize,
    /// Files that anybody may still open.
    open: usize,
    /// Those of them whose bytes are not there, and why.
    lost: BTreeMap<String, Absent>,
}

/// Compares every published file with its record.
fn check_published(
    registry: &mut UploadRegistryData,
    records: Vec<asset_projection::UploadAssetRecord>,
    uploads_dir: &Path,
    save: impl Fn(&UploadRegistryData) -> io::Result<()>,
) -> io::Result<Checked> {
    let refuse = |why: &str| Err(io::Error::new(io::ErrorKind::InvalidData, why));
    let mut checked = Checked { restored: 0, read: 0, open: 0, lost: BTreeMap::new() };
    let (mut saved_at, mut saved) = (std::time::Instant::now(), 0);
    for record in records {
        if checked.read > saved && saved_at.elapsed() >= SAVE_EVERY {
            save(registry)?;
            (saved_at, saved) = (std::time::Instant::now(), checked.read);
        }
        let kind = match record.kind.as_str() {
            "attachment" => UploadKind::Attachment,
            "avatar" => UploadKind::Avatar,
            "profile" => UploadKind::Profile,
            "branding" => UploadKind::Branding,
            "whiteboard" => UploadKind::Whiteboard,
            "other" => UploadKind::Other,
            _ => return refuse("invalid upload kind"),
        };
        let created_at = DateTime::<Utc>::from_timestamp_micros(record.created_at_micros)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid upload time"))?;
        let existing = registry.files.get(&record.filename);
        if existing.is_some_and(|existing| {
            existing.filename != record.filename
                || existing.original_name != record.original_name
                || existing.channel_id != record.channel_id
                || existing.uploader_id != record.uploader_id
                || existing.kind != kind
                || existing.size != record.size
                || existing.created_at.timestamp_micros() != record.created_at_micros
        }) {
            return refuse("upload registry conflicts with canonical publication record");
        }
        let mut unchanged_since = existing.and_then(|existing| existing.unchanged_since);
        if !registry.revoked.contains(&record.filename) {
            checked.open += 1;
            match find_or_recover(uploads_dir, &record, unchanged_since) {
                Ok(found) => {
                    unchanged_since = found.written;
                    checked.read += usize::from(found.was_read);
                }
                Err(absent) => {
                    checked.lost.insert(record.filename.clone(), absent);
                    // Whoever brings it back may bring its old date along, with other bytes.
                    unchanged_since = None;
                }
            }
        }
        match registry.files.get_mut(&record.filename) {
            Some(existing) => existing.unchanged_since = unchanged_since,
            None => {
                let meta = UploadMeta {
                    filename: record.filename.clone(),
                    original_name: record.original_name,
                    channel_id: record.channel_id,
                    uploader_id: record.uploader_id,
                    kind,
                    size: record.size,
                    created_at,
                    unchanged_since,
                };
                registry.files.insert(record.filename, meta);
                checked.restored += 1;
            }
        }
    }
    Ok(checked)
}

/// What a look for the lost files found ([`UploadRegistry::look_again`]).
pub struct Seen {
    files: Vec<(String, Result<Found, Absent>)>,
    /// Those that were to be erased, and are there again.
    closed: Vec<String>,
    _one_at_a_time: tokio::sync::OwnedMutexGuard<()>,
}

struct Found {
    /// When they were last written to.
    written: Option<DateTime<Utc>>,
    was_read: bool,
}

/// The published bytes are not there.
struct Absent {
    why: Lost,
    /// In the words of the system.
    said: String,
}

impl From<io::Error> for Absent {
    fn from(error: io::Error) -> Self {
        let why = if error.kind() == io::ErrorKind::NotFound { Lost::Missing } else { Lost::Unreadable };
        Self { why, said: error.to_string() }
    }
}

impl std::fmt::Display for Absent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.why {
            Lost::Missing => f.write_str("missing"),
            Lost::Changed => f.write_str("other bytes than the uploaded ones"),
            Lost::Unreadable => write!(f, "cannot be read: {}", self.said),
        }
    }
}

/// The published bytes of a file. `unchanged_since`: what the registry noted when it knew
/// them to be right.
fn find_bytes(
    uploads_dir: &Path,
    record: &asset_projection::UploadAssetRecord,
    unchanged_since: Option<DateTime<Utc>>,
) -> Result<Found, Absent> {
    let changed = || Err(Absent { why: Lost::Changed, said: String::new() });
    let path = uploads_dir.join(&record.filename);
    // Asked before the bytes are read: whoever writes to the file after this is noticed at
    // the next start.
    let metadata = std::fs::symlink_metadata(&path)?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() != record.size {
        return changed();
    }
    let written = written_at(&metadata);
    let was_read = written.is_none() || written != unchanged_since;
    if was_read && sha256_of(&path)? != record.sha256 {
        return changed();
    }
    Ok(Found { written, was_read })
}

/// The same for a start, when nobody writes yet: a server that was stopped may have left the
/// bytes where they arrive.
fn find_or_recover(
    uploads_dir: &Path,
    record: &asset_projection::UploadAssetRecord,
    unchanged_since: Option<DateTime<Utc>>,
) -> Result<Found, Absent> {
    match find_bytes(uploads_dir, record, unchanged_since) {
        Err(Absent { why: Lost::Missing, .. }) if recover_staged_upload(uploads_dir, record)? => {
            find_bytes(uploads_dir, record, None)
        }
        found => found,
    }
}

/// The first few names, each with its reason.
fn named(lost: &[(&String, &Absent)]) -> String {
    const NAMED: usize = 5;
    let mut names: Vec<_> = lost.iter().take(NAMED).map(|(name, absent)| format!("{name} ({absent})")).collect();
    if lost.len() > NAMED {
        names.push(format!("and {} more", lost.len() - NAMED));
    }
    names.join(", ")
}

/// What the operator reads about the lost files.
fn lost_files(lost: &[(&String, &Absent)], uploads_dir: &Path) -> String {
    format!(
        "uploaded files that are not there: {}. Nobody gets them, and everything else works. An antivirus or a \
         clean-up may have taken them out of {}. Admin › Storage lists them. Put them back under the same name: they \
         open again within the hour, or when somebody looks at that page",
        named(lost),
        uploads_dir.display(),
    )
}

fn most_are_lost(new: &[(&String, &Absent)], there: usize, uploads_dir: &Path) -> String {
    let unreadable = new.iter().filter(|(_, absent)| absent.why == Lost::Unreadable).count();
    let looks_like = if unreadable * 2 > new.len() {
        "The server may not read them, or the disk has errors"
    } else {
        "This looks like another folder, half of a backup or a disk that is not there"
    };
    format!(
        "{lost} of {there} uploaded files are not in {folder}, or are not the ones that were uploaded: {names}. \
         {looks_like}, so the server does not start; nothing was changed. Put the files back there, or name the right \
         folder in WABI_UPLOADS_DIR. If they are gone for good, start once with {ACCEPT_LOST_UPLOADS}={lost}",
        lost = new.len(),
        folder = uploads_dir.display(),
        names = named(new),
    )
}

/// `None` where a file system does not say it, or says nonsense.
fn written_at(metadata: &std::fs::Metadata) -> Option<DateTime<Utc>> {
    let since_1970 = metadata.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    DateTime::from_timestamp(i64::try_from(since_1970.as_secs()).ok()?, since_1970.subsec_nanos())
}

/// Put the bytes of a published file in place that are still where they arrived. `false`:
/// the right ones are not there.
fn recover_staged_upload(
    uploads_dir: &Path,
    record: &asset_projection::UploadAssetRecord,
) -> io::Result<bool> {
    let staging_dir = uploads_dir.join(".tmp");
    let staging_meta = match std::fs::symlink_metadata(&staging_dir) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        found => found?,
    };
    if !staging_meta.is_dir() || staging_meta.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "upload staging directory is not a regular directory",
        ));
    }
    let candidates = [
        Some(registry_staging_path(&staging_dir, &record.filename)),
        resumable_staging_path(&staging_dir, &record.filename),
    ];
    for candidate in candidates.into_iter().flatten() {
        let metadata = match std::fs::symlink_metadata(&candidate) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        if !metadata.is_file()
            || metadata.file_type().is_symlink()
            || metadata.len() != record.size
            || sha256_of(&candidate)? != record.sha256
        {
            return Ok(false);
        }
        // Read-only handles cannot be flushed on Windows (Access is denied);
        // the staged bytes were synced when written, as sync_directory is also
        // Unix-only.
        #[cfg(unix)]
        std::fs::File::open(&candidate)?.sync_all()?;
        sync_directory(&staging_dir)?;
        std::fs::rename(&candidate, uploads_dir.join(&record.filename))?;
        sync_directory(uploads_dir)?;
        sync_directory(&staging_dir)?;
        return Ok(true);
    }
    Ok(false)
}

pub async fn sha256_file(path: &Path) -> io::Result<String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || sha256_of(&path)).await.map_err(io::Error::other)?
}

/// Reads the whole file; not for a thread that answers requests.
fn sha256_of(path: &Path) -> io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => return Ok(hex::encode(digest.finalize())),
            Ok(count) => digest.update(&buffer[..count]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
}

fn revocation_is_saved(engine: &WabiDbEngine, filename: &str) -> io::Result<bool> {
    let row = engine.projection_state().get(revocation_projection::INDEX, filename.as_bytes());
    row.map(|row| row.is_some()).map_err(io::Error::other)
}

/// One command for each file: a command writes at most one event to a stream.
/// Sent together, so the disk is waited for once for many of them.
async fn commit_revocations(engine: &WabiDbEngine, filenames: &[&str], actor_user_id: u64) -> io::Result<()> {
    let results = futures::future::join_all(filenames.iter().map(|filename| async move {
        let payload = serde_json::to_vec(&revocation_projection::RevokedUploadRecord {
            schema_version: 1,
            filename: filename.to_string(),
        })
        .map_err(io::Error::other)?;
        revocation_projection::decode(&payload).map_err(io::Error::other)?;
        engine
            .run_command(CommandCommit {
                room_owner_precondition: None,
                caller_user_id: actor_user_id,
                command_name: revocation_projection::EVENT.into(),
                idempotency_key: None,
                essential: true,
                events: vec![EventToWrite {
                    stream_id: revocation_projection::STREAM.into(),
                    event_type: revocation_projection::EVENT.into(),
                    payload,
                }],
            })
            .await
            .map_err(io::Error::other)
    }))
    .await;
    results.into_iter().try_for_each(|result| result.map(|_| ()))
}

/// Sync a published upload's directory entry on Unix before acknowledging it.
/// The file bytes and registry were synced earlier in the publication path.
pub async fn sync_upload_directory(path: &Path) -> io::Result<()> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || sync_directory(&path)).await.map_err(io::Error::other)?
}

fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    std::fs::File::open(path)?.sync_all()?;
    let _ = path;
    Ok(())
}

fn write_registry_atomically(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("registry has no parent"))?;
    std::fs::create_dir_all(parent)?;
    let temporary = parent.join(format!(".upload-registry-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        #[cfg(unix)]
        std::fs::File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;
    use wabidb::engine::WabiDbConfig;

    async fn test_engine(path: &Path) -> WabiDbEngine {
        let mut config =
            WabiDbConfig::new(path.to_path_buf(), [7_u8; 32]);
        config.allow_init = true;
        WabiDbEngine::open(config).await.unwrap()
    }

    #[tokio::test]
    async fn roundtrip_record_reload_list() {
        let tmp = std::env::temp_dir().join(format!("wabi-upload-reg-test-{}", Uuid::new_v4()));
        let reg = UploadRegistry::new_persistent(&tmp).unwrap();

        let files = [
            (
                "attach-1.jpg",
                "photo.jpg",
                Some("ch_1"),
                Some(42),
                UploadKind::Attachment,
                4096,
            ),
            (
                "avatar-1.png",
                "pic.png",
                Some("ch_2"),
                Some(7),
                UploadKind::Avatar,
                2048,
            ),
            (
                "profile-1.jpg",
                "avatar.jpg",
                None,
                Some(42),
                UploadKind::Profile,
                512,
            ),
            (
                "brand-1.png",
                "logo.png",
                Some("ch_3"),
                Some(9),
                UploadKind::Branding,
                8192,
            ),
            (
                "wb-1.png",
                "drawing.png",
                Some("ch_2"),
                Some(7),
                UploadKind::Whiteboard,
                1024,
            ),
        ];

        for (filename, original, channel, uploader, kind, size) in files {
            reg.record(
                filename,
                original,
                channel.map(str::to_string),
                uploader,
                kind,
                size,
            )
            .await
            .unwrap();
        }

        // In-memory lookups — each recorded file returns its own kind
        for (filename, original, channel, uploader, kind, size) in files {
            let meta = reg.get(filename).await.unwrap();
            assert_eq!(meta.kind, kind);
            assert_eq!(meta.original_name, original);
            assert_eq!(meta.channel_id.as_deref(), channel);
            assert_eq!(meta.uploader_id, uploader);
            assert_eq!(meta.size, size);
        }

        let ch1 = reg.by_channel("ch_1").await;
        assert_eq!(ch1.len(), 1);
        assert_eq!(reg.total_bytes_for_channel("ch_1").await, 4096);
        assert_eq!(reg.total_bytes_for_channel("ch_2").await, 3072);

        // Reload from disk — all five kinds survive a restart
        let reg2 = UploadRegistry::new_persistent(&tmp).unwrap();
        assert_eq!(reg2.list().await.len(), 5);
        for (filename, _, _, _, kind, _) in files {
            assert_eq!(reg2.get(filename).await.unwrap().kind, kind);
        }

        // Corruption cannot erase previously revoked names on startup.
        std::fs::write(tmp.join("upload_registry.json"), "{ not json").unwrap();
        assert!(UploadRegistry::new_persistent(&tmp).is_err());

        let _ = tokio::fs::remove_dir_all(&tmp).await;
    }

    #[tokio::test]
    async fn revoke_and_is_revoked_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("wabi-upload-reg-revoke-{}", Uuid::new_v4()));
        let reg = UploadRegistry::new_persistent(&tmp).unwrap();
        reg.record(
            "file-1.png",
            "pic.png",
            Some("ch_1".to_string()),
            Some(42),
            UploadKind::Attachment,
            1024,
        )
        .await
        .unwrap();

        assert!(!reg.is_revoked("file-1.png").await);
        assert!(reg.revoke("file-1.png").await.unwrap()); // newly revoked
        assert!(!reg.revoke("file-1.png").await.unwrap()); // already revoked
        assert!(reg.is_revoked("file-1.png").await);

        // Reload from disk — revocation persists.
        let reg2 = UploadRegistry::new_persistent(&tmp).unwrap();
        assert!(reg2.is_revoked("file-1.png").await);

        let _ = tokio::fs::remove_dir_all(&tmp).await;
    }

    #[tokio::test]
    async fn failed_revocation_save_is_not_reported_as_success_and_can_retry() {
        let tmp = tempfile::tempdir().unwrap();
        let reg = UploadRegistry::new_persistent(tmp.path()).unwrap();
        let registry_path = tmp.path().join("upload_registry.json");
        std::fs::create_dir(&registry_path).unwrap();
        assert!(reg.revoke("private.png").await.is_err());
        assert!(reg.is_revoked("private.png").await);

        std::fs::remove_dir(&registry_path).unwrap();
        assert!(!reg.revoke("private.png").await.unwrap());
        let reloaded = UploadRegistry::new_persistent(tmp.path()).unwrap();
        assert!(reloaded.is_revoked("private.png").await);
    }

    #[test]
    fn existing_uploads_without_registry_refuse_authority_startup() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let uploads = temp.path().join("uploads");
        std::fs::create_dir(&data).unwrap();
        std::fs::create_dir(&uploads).unwrap();
        assert!(UploadRegistry::new_for_authority(&data, &uploads).is_ok());

        let staging = uploads.join(".tmp");
        std::fs::create_dir(&staging).unwrap();
        assert!(UploadRegistry::new_for_authority(&data, &uploads).is_ok());
        std::fs::write(staging.join("unfinished.part"), b"private").unwrap();
        assert!(UploadRegistry::new_for_authority(&data, &uploads).is_err());
        std::fs::remove_file(staging.join("unfinished.part")).unwrap();
        assert!(UploadRegistry::new_for_authority(&data, &uploads).is_ok());

        std::fs::write(uploads.join("old-private-file.bin"), b"private").unwrap();
        assert!(UploadRegistry::new_for_authority(&data, &uploads).is_err());

        std::fs::write(
            data.join("upload_registry.json"),
            br#"{"files":{},"revoked":[]}"#,
        )
        .unwrap();
        assert!(UploadRegistry::new_for_authority(&data, &uploads).is_ok());
    }

    #[tokio::test]
    async fn failed_registry_save_never_publishes_new_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let uploads = temp.path().join("uploads");
        std::fs::create_dir(&data).unwrap();
        std::fs::create_dir(data.join("upload_registry.json")).unwrap();
        let registry = UploadRegistry {
            data_path: data.join("upload_registry.json"),
            inner: Arc::new(RwLock::new(UploadRegistryData::default())),
        };
        let engine = test_engine(&temp.path().join("wabidb")).await;
        assert!(registry
            .publish_bytes(
                &uploads,
                &engine,
                "new-file.bin",
                "new-file.bin",
                None,
                None,
                Some(1),
                UploadKind::Attachment,
                b"private",
            )
            .await
            .is_err());
        assert!(!uploads.join("new-file.bin").exists());
    }

    #[tokio::test]
    async fn published_bytes_have_a_durable_registry_entry() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let uploads = temp.path().join("uploads");
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        let engine = test_engine(&data.join("wabidb")).await;
        registry
            .publish_bytes(
                &uploads,
                &engine,
                "new-file.bin",
                "new-file.bin",
                None,
                None,
                Some(1),
                UploadKind::Attachment,
                b"private",
            )
            .await
            .unwrap();
        assert_eq!(
            std::fs::read(uploads.join("new-file.bin")).unwrap(),
            b"private"
        );
        assert!(UploadRegistry::new_persistent(&data)
            .unwrap()
            .get("new-file.bin")
            .await
            .is_some());
        let projected = engine
            .projection_state()
            .get(asset_projection::INDEX, b"new-file.bin").unwrap()
            .expect("upload expectation committed before publication");
        let projected = asset_projection::decode(&projected).unwrap();
        assert_eq!(projected.sha256, hex::encode(Sha256::digest(b"private")));
    }

    #[tokio::test]
    async fn retry_keeps_upload_identity_and_rejects_filename_reuse() {
        let temp = tempfile::tempdir().unwrap();
        let registry = UploadRegistry::new_persistent(temp.path()).unwrap();
        registry
            .record(
                "retry.bin",
                "one.bin",
                None,
                Some(1),
                UploadKind::Attachment,
                3,
            )
            .await
            .unwrap();
        let original = registry.get("retry.bin").await.unwrap();
        registry
            .record(
                "retry.bin",
                "one.bin",
                None,
                Some(1),
                UploadKind::Attachment,
                3,
            )
            .await
            .unwrap();
        assert_eq!(
            registry.get("retry.bin").await.unwrap().created_at,
            original.created_at
        );
        assert!(registry
            .record(
                "retry.bin",
                "two.bin",
                None,
                Some(1),
                UploadKind::Attachment,
                3
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn stale_registry_restores_only_a_verified_published_file() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let uploads = temp.path().join("uploads");
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        let engine = test_engine(&data.join("wabidb")).await;
        registry
            .publish_bytes(
                &uploads,
                &engine,
                "restored.bin",
                "photo.bin",
                Some("channel-1".into()),
                Some(RoomOwnerPrecondition {
                    channel_id: "channel-1".into(),
                    owner_node_id: "node-1".into(),
                    expected_epoch: None,
                }),
                Some(7),
                UploadKind::Attachment,
                b"right",
            )
            .await
            .unwrap();
        let registry_path = data.join("upload_registry.json");
        std::fs::write(&registry_path, br#"{"files":{},"revoked":[]}"#).unwrap();
        let stale = UploadRegistry::new_persistent(&data).unwrap();
        assert_eq!(
            stale
                .reconcile_published_assets(&uploads, &engine, None)
                .await
                .unwrap(),
            1
        );
        let repaired = UploadRegistry::new_persistent(&data).unwrap();
        assert_eq!(
            repaired.get("restored.bin").await.unwrap().original_name,
            "photo.bin"
        );

        // Other bytes, and none: whose file it was is known again, and nobody gets it.
        std::fs::write(&registry_path, br#"{"files":{},"revoked":[]}"#).unwrap();
        let file = uploads.join("restored.bin");
        for spoil in [|file: &Path| std::fs::write(file, b"wrong").unwrap(), |file: &Path| std::fs::remove_file(file).unwrap()] {
            spoil(&file);
            let stale = UploadRegistry::new_persistent(&data).unwrap();
            stale.reconcile_published_assets(&uploads, &engine, None).await.unwrap();
            assert_eq!(stale.get("restored.bin").await.unwrap().uploader_id, Some(7));
            assert!(stale.is_lost("restored.bin").await && !stale.is_revoked("restored.bin").await);
            let why = if file.exists() { Lost::Changed } else { Lost::Missing };
            assert_eq!(UploadRegistry::new_persistent(&data).unwrap().why_lost("restored.bin").await, Some(why));
        }
        std::fs::write(&file, b"right").unwrap();
        let whole = UploadRegistry::new_persistent(&data).unwrap();
        whole.reconcile_published_assets(&uploads, &engine, None).await.unwrap();
        assert!(!whole.is_lost("restored.bin").await);
        assert!(!std::fs::read_to_string(&registry_path).unwrap().contains("lost"));
    }

    /// Then it is another folder, half of a backup or a disk that is away. Somebody who lost them
    /// for good says so once, and how many that are.
    #[tokio::test]
    async fn a_start_without_most_of_the_files_is_refused_until_somebody_says_it_is_meant() {
        let temp = tempfile::tempdir().unwrap();
        let (data, uploads) = (temp.path().join("data"), temp.path().join("uploads"));
        let engine = test_engine(&data.join("wabidb")).await;
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        let names: Vec<_> = (0..MAY_BE_LOST * 2 + 2).map(|n| format!("{n:02}.bin")).collect();
        for name in &names {
            registry.publish_bytes(&uploads, &engine, name, name, None, None, Some(7), UploadKind::Avatar, b"right").await.unwrap();
        }
        let start = |accept| {
            let registry = UploadRegistry::new_persistent(&data).unwrap();
            let (uploads, engine) = (&uploads, &engine);
            async move { registry.reconcile_published_assets(uploads, engine, accept).await.map(|_| registry) }
        };
        let (half, one_more) = names.split_at(MAY_BE_LOST + 1);
        half.iter().for_each(|name| std::fs::remove_file(uploads.join(name)).unwrap());
        let before = std::fs::read(data.join("upload_registry.json")).unwrap();
        assert!(start(None).await.unwrap().is_lost(&half[0]).await, "half of them is not most of them");
        std::fs::write(data.join("upload_registry.json"), &before).unwrap();
        std::fs::remove_file(uploads.join(&one_more[0])).unwrap();

        let told = start(None).await.unwrap_err().to_string();
        let named = format!("{} (missing)", half[0]);
        for part in [&*uploads.to_string_lossy(), "22 of 42", &named, "17 more", "WABI_UPLOADS_DIR", "WABI_ACCEPT_LOST_UPLOADS=22"] {
            assert!(told.contains(part), "{part}: {told}");
        }
        assert_eq!(std::fs::read(data.join("upload_registry.json")).unwrap(), before);
        assert!(start(Some(21)).await.is_err(), "another number was said for another loss");
        assert!(start(Some(22)).await.unwrap().is_lost(&one_more[0]).await);
        let after = start(None).await.unwrap();
        assert!(after.is_lost(&one_more[0]).await && !after.is_lost(&one_more[1]).await, "said once");
        // Whoever deletes one that is lost is done with it.
        after.revoke_canonical(&half[0], &engine, 1).await.unwrap();
        assert!(!after.is_lost(&half[0]).await && after.is_revoked(&half[0]).await);

        // It counts what was there the last time. Half of them, and then the other half, is not
        // less than all.
        one_more.iter().for_each(|name| drop(std::fs::remove_file(uploads.join(name))));
        let told = start(None).await.unwrap_err().to_string();
        assert!(told.contains("20 of 20"), "{told}");
    }

    /// Nobody loses exactly all files of a small server. The disk is not there yet.
    #[test]
    fn how_many_files_may_be_lost_at_once() {
        for (new, there, refused) in [
            (0, 0, false), (1, 1, false), (2, 2, false), (3, 3, true), (2, 3, false), (19, 20, false), (20, 20, true),
            (20, 21, false), (21, 42, false), (22, 42, true), (499, 1000, false), (499, 501, true),
        ] {
            assert_eq!(too_many_are_lost(new, there), refused, "{new} of {there}");
        }
    }

    /// The server does not have to be started again for it, and somebody can have deleted it
    /// while it was away.
    #[tokio::test]
    async fn a_file_that_is_put_back_opens_again_or_goes() {
        let temp = tempfile::tempdir().unwrap();
        let (data, uploads) = (temp.path().join("data"), temp.path().join("uploads"));
        let engine = test_engine(&data.join("wabidb")).await;
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        for name in ["a.bin", "b.bin", "c.bin", "d.bin"] {
            registry.publish_bytes(&uploads, &engine, name, name, None, None, Some(7), UploadKind::Avatar, b"right").await.unwrap();
        }
        let look = || async {
            let seen = registry.look_again(&uploads, &engine).await.unwrap();
            if let Some(seen) = seen { registry.note_seen(seen, &uploads, &engine).await.unwrap() }
        };
        for name in ["a.bin", "b.bin", "c.bin"] { std::fs::rename(uploads.join(name), temp.path().join(name)).unwrap() }
        // `d.bin` is there all the time, so this is not all of them.
        registry.reconcile_published_assets(&uploads, &engine, None).await.unwrap();
        look().await;
        assert_eq!(registry.all_lost().await, ["a.bin", "b.bin", "c.bin"]);

        let put_back = |name: &str| std::fs::rename(temp.path().join(name), uploads.join(name)).unwrap();
        put_back("a.bin");
        std::fs::write(uploads.join("b.bin"), b"wrong").unwrap();
        registry.revoke_canonical("c.bin", &engine, 1).await.unwrap();
        let erase = || registry.erase_revoked_bytes(&uploads, &engine, "c.bin", || Ok(()));
        assert!(!erase().await.unwrap(), "nothing is there");
        look().await;
        assert!(!registry.is_lost("a.bin").await && registry.why_lost("b.bin").await == Some(Lost::Changed));
        // Deleted while it was away: it is gone when it comes back, also after a restart.
        put_back("c.bin");
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        let seen = registry.look_again(&uploads, &engine).await.unwrap().unwrap();
        registry.note_seen(seen, &uploads, &engine).await.unwrap();
        assert!(!uploads.join("c.bin").exists() && uploads.join("a.bin").exists());
        assert!(!std::fs::read_to_string(data.join("upload_registry.json")).unwrap().contains("erase_when_back"));

        // A live backup found one that cannot be read. It is fine when somebody looks.
        registry.note_unreadable(&["a.bin", "c.bin", "nobody.bin"]).await.unwrap();
        assert_eq!(registry.all_lost().await, ["a.bin", "b.bin"]);
        put_back("b.bin");
        let seen = registry.look_again(&uploads, &engine).await.unwrap().unwrap();
        registry.note_seen(seen, &uploads, &engine).await.unwrap();
        assert!(registry.look_again(&uploads, &engine).await.unwrap().is_none(), "nothing is missing any more");
    }

    /// A server with a terabyte of films starts as fast as one with a picture.
    #[tokio::test]
    async fn a_start_reads_only_files_that_are_new_or_were_written_to() {
        let temp = tempfile::tempdir().unwrap();
        let (data, uploads) = (temp.path().join("data"), temp.path().join("uploads"));
        let engine = test_engine(&data.join("wabidb")).await;
        let start = || async {
            let registry = UploadRegistry::new_persistent(&data).unwrap();
            let restored = registry.reconcile_published_assets(&uploads, &engine, None).await.unwrap();
            (restored, registry.is_lost("one.bin").await)
        };
        let register = data.join("upload_registry.json");
        let noted = || std::fs::read_to_string(&register).unwrap().matches("unchangedSince").count();
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        for name in ["one.bin", "two.bin"] {
            let kind = UploadKind::Avatar;
            registry.publish_bytes(&uploads, &engine, name, name, None, None, Some(7), kind, b"right").await.unwrap();
        }
        assert_eq!(noted(), 1, "the note about the last file waits for the next change");
        assert!(!serde_json::to_string(&registry.list().await).unwrap().contains("unchangedSince"));
        assert_eq!(start().await, (0, false));
        assert_eq!(noted(), 2);

        // The same size and moment: nothing is read. So this is not noticed.
        let file = uploads.join("one.bin");
        let written = std::fs::metadata(&file).unwrap().modified().unwrap();
        let write = |bytes: &[u8], at| {
            std::fs::write(&file, bytes).unwrap();
            std::fs::File::options().write(true).open(&file).unwrap().set_modified(at).unwrap();
        };
        write(b"wrong", written);
        let before = std::fs::read(&register).unwrap();
        assert_eq!(start().await, (0, false));
        assert_eq!(std::fs::read(&register).unwrap(), before, "nothing is new, so nothing is saved");
        // Anything else is, however the file came there.
        for at in [written + std::time::Duration::from_nanos(1000), written - std::time::Duration::from_secs(9)] {
            write(b"wrong", at);
            assert_eq!(start().await, (0, true));
        }
        write(b"longer", written);
        assert_eq!(start().await, (0, true));
        // And one that was gone and comes back with its old date, as an undelete brings it.
        std::fs::remove_file(&file).unwrap();
        assert_eq!(start().await, (0, true));
        write(b"wrong", written);
        assert_eq!(start().await, (0, true));
        // The right bytes again, as from a backup: read once.
        write(b"right", written + std::time::Duration::from_secs(9));
        assert_eq!(start().await, (0, false));
        let after = std::fs::read(&register).unwrap();
        assert_ne!(after, before);
        assert_eq!(start().await, (0, false));
        assert_eq!(std::fs::read(&register).unwrap(), after);

        // A register of a version without these notes: every file is read.
        let mut old: serde_json::Value = serde_json::from_slice(&after).unwrap();
        for file in old["files"].as_object_mut().unwrap().values_mut() {
            file.as_object_mut().unwrap().remove("unchangedSince").unwrap();
        }
        write(b"wrong", written);
        std::fs::write(&register, old.to_string()).unwrap();
        assert_eq!(start().await, (0, true));
        write(b"right", written);
        assert_eq!(start().await, (0, false));
        assert_eq!(noted(), 2);

        // A start that ends in the middle has not read for nothing.
        old["files"]["two.bin"]["size"] = 9.into();
        std::fs::write(&register, old.to_string()).unwrap();
        assert!(UploadRegistry::new_persistent(&data).unwrap().reconcile_published_assets(&uploads, &engine, None).await.is_err());
        assert_eq!(noted(), 1);
    }

    #[tokio::test]
    async fn legacy_backfill_previews_and_commits_only_registered_nonrevoked_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let uploads = temp.path().join("uploads");
        std::fs::create_dir_all(&uploads).unwrap();
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        let engine = test_engine(&data.join("wabidb")).await;
        for (filename, bytes) in [
            ("a.bin", b"first".as_slice()),
            ("b.bin", b"second".as_slice()),
            ("c.bin", b"secret".as_slice()),
            ("d.bin", b"absent".as_slice()),
        ] {
            registry
                .record(
                    filename,
                    filename,
                    None,
                    Some(7),
                    UploadKind::Attachment,
                    bytes.len() as u64,
                )
                .await
                .unwrap();
            if filename != "d.bin" {
                std::fs::write(uploads.join(filename), bytes).unwrap();
            }
        }
        registry.revoke("c.bin").await.unwrap();
        let preview = registry
            .backfill_legacy_assets(&uploads, &engine, 1, false)
            .await
            .unwrap();
        assert_eq!(preview.registry_entries, 4);
        assert_eq!(preview.eligible, 1);
        assert_eq!(preview.deferred, 1);
        assert_eq!(preview.revoked, 1);
        assert_eq!(preview.missing, 1);
        assert_eq!(preview.committed, 0);
        assert!(engine
            .projection_state()
            .get(asset_projection::INDEX, b"a.bin").unwrap()
            .is_none());

        let first = registry
            .backfill_legacy_assets(&uploads, &engine, 1, true)
            .await
            .unwrap();
        assert_eq!(first.committed, 1);
        assert!(engine
            .projection_state()
            .get(asset_projection::INDEX, b"a.bin").unwrap()
            .is_some());
        let second = registry
            .backfill_legacy_assets(&uploads, &engine, 1, true)
            .await
            .unwrap();
        assert_eq!(second.already_canonical, 1);
        assert_eq!(second.committed, 1);
        assert!(engine
            .projection_state()
            .get(asset_projection::INDEX, b"b.bin").unwrap()
            .is_some());
        assert!(engine
            .projection_state()
            .get(asset_projection::INDEX, b"c.bin").unwrap()
            .is_none());
        assert!(engine
            .projection_state()
            .get(asset_projection::INDEX, b"d.bin").unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn legacy_backfill_honors_canonical_revocation_even_with_stale_registry() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let uploads = temp.path().join("uploads");
        std::fs::create_dir_all(&uploads).unwrap();
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        let engine = test_engine(&data.join("wabidb")).await;
        registry
            .record(
                "denied.bin",
                "denied.bin",
                None,
                Some(7),
                UploadKind::Other,
                4,
            )
            .await
            .unwrap();
        std::fs::write(uploads.join("denied.bin"), b"data").unwrap();
        registry
            .revoke_canonical("denied.bin", &engine, 7)
            .await
            .unwrap();
        std::fs::write(
            data.join("upload_registry.json"),
            br#"{"files":{},"revoked":[]}"#,
        )
        .unwrap();
        let stale = UploadRegistry::new_persistent(&data).unwrap();
        stale
            .record(
                "denied.bin",
                "denied.bin",
                None,
                Some(7),
                UploadKind::Other,
                4,
            )
            .await
            .unwrap();
        let report = stale
            .backfill_legacy_assets(&uploads, &engine, 100, true)
            .await
            .unwrap();
        assert_eq!(report.revoked, 1);
        assert_eq!(report.committed, 0);
        assert!(engine
            .projection_state()
            .get(asset_projection::INDEX, b"denied.bin").unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn legacy_backfill_preflights_size_mismatch_before_any_commit() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let uploads = temp.path().join("uploads");
        std::fs::create_dir_all(&uploads).unwrap();
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        let engine = test_engine(&data.join("wabidb")).await;
        for filename in ["a.bin", "b.bin"] {
            registry
                .record(filename, filename, None, Some(7), UploadKind::Attachment, 4)
                .await
                .unwrap();
        }
        std::fs::write(uploads.join("a.bin"), b"good").unwrap();
        std::fs::write(uploads.join("b.bin"), b"wrong-size").unwrap();
        assert!(registry
            .backfill_legacy_assets(&uploads, &engine, 100, true)
            .await
            .is_err());
        assert!(engine
            .projection_state()
            .get(asset_projection::INDEX, b"a.bin").unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn legacy_and_new_revocations_recover_from_canonical_events() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        registry.revoke("legacy.png").await.unwrap();
        let engine = test_engine(&data.join("wabidb")).await;
        registry.reconcile_revocations(&engine).await.unwrap();
        assert!(engine
            .projection_state()
            .get(revocation_projection::INDEX, b"legacy.png").unwrap()
            .is_some());

        assert!(registry
            .revoke_canonical("new.png", &engine, 42)
            .await
            .unwrap());
        let after_first = engine.applied_commit_seq();
        assert!(!registry
            .revoke_canonical("new.png", &engine, 42)
            .await
            .unwrap());
        assert_eq!(engine.applied_commit_seq(), after_first);

        std::fs::write(
            data.join("upload_registry.json"),
            br#"{"files":{},"revoked":[]}"#,
        )
        .unwrap();
        let recovered = UploadRegistry::new_persistent(&data).unwrap();
        recovered.reconcile_revocations(&engine).await.unwrap();
        assert!(recovered.is_revoked("legacy.png").await);
        assert!(recovered.is_revoked("new.png").await);
        let reloaded = UploadRegistry::new_persistent(&data).unwrap();
        assert!(reloaded.is_revoked("legacy.png").await);
        assert!(reloaded.is_revoked("new.png").await);
    }

    #[tokio::test]
    async fn committed_revocation_survives_failed_json_save() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        let registry_path = data.join("upload_registry.json");
        std::fs::create_dir(&registry_path).unwrap();
        let engine = test_engine(&data.join("wabidb")).await;
        assert!(registry
            .revoke_canonical("private.png", &engine, 42)
            .await
            .is_err());
        assert!(registry.is_revoked("private.png").await);
        assert!(engine
            .projection_state()
            .get(revocation_projection::INDEX, b"private.png").unwrap()
            .is_some());

        std::fs::remove_dir(&registry_path).unwrap();
        let recovered = UploadRegistry::new_persistent(&data).unwrap();
        recovered.reconcile_revocations(&engine).await.unwrap();
        assert!(recovered.is_revoked("private.png").await);
    }

    /// What erasing must never do: take the bytes of a file that is not closed in
    /// the database, or that is on its way in. The next start would not go on.
    #[tokio::test]
    async fn only_a_file_closed_for_good_is_erased() {
        let temp = tempfile::tempdir().unwrap();
        let (data, uploads) = (temp.path().join("data"), temp.path().join("uploads"));
        std::fs::create_dir_all(uploads.join(".tmp")).unwrap();
        let registry = UploadRegistry::new_persistent(&data).unwrap();
        let engine = test_engine(&data.join("wabidb")).await;
        std::fs::write(uploads.join("a.png"), b"bytes").unwrap();
        let erase = |name: &'static str| registry.erase_revoked_bytes(&uploads, &engine, name, || Ok(()));

        assert_eq!(erase("a.png").await.unwrap_err().kind(), io::ErrorKind::InvalidInput, "open");
        registry.inner.write().await.revoked.insert("a.png".into());
        assert_eq!(erase("a.png").await.unwrap_err().kind(), io::ErrorKind::InvalidInput, "closed in memory only");
        for name in ["../a.png", "", "x/a.png"] {
            assert!(erase(name).await.is_err(), "{name}");
        }
        registry.revoke_all(&["a.png".into(), "b.png".into()], &engine, 7).await.unwrap();
        let staged = registry_staging_path(&uploads.join(".tmp"), "a.png");
        std::fs::write(&staged, b"bytes").unwrap();
        assert_eq!(erase("a.png").await.unwrap_err().kind(), io::ErrorKind::WouldBlock, "still arriving");
        std::fs::remove_file(&staged).unwrap();
        let refused = registry.erase_revoked_bytes(&uploads, &engine, "a.png", || Err(io::Error::other("no log"))).await;
        assert!(refused.is_err() && uploads.join("a.png").exists(), "no line in the log, no erase");
        assert!(erase("a.png").await.unwrap());
        assert!(!uploads.join("a.png").exists());
        assert!(!erase("a.png").await.unwrap(), "a second time there is nothing");
        std::fs::create_dir(uploads.join("b.png")).unwrap();
        assert!(erase("b.png").await.is_err(), "not a file");
    }
}
