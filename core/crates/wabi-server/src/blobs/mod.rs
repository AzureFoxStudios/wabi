//! Content-addressed blob registry for Wabi files.
//!
//! Phase 3: blobs are stored by SHA-256 hash. The primary owns the registry metadata.
//! Helper nodes with `BlobCache` capability can claim blob cache/store jobs and
//! mirror blobs locally. Clients ask the primary for a download route; the primary
//! returns signed helper URLs or falls back to itself.
//!
//! Storage layout on disk:
//!   `<data_dir>/blobs/<hash_prefix_2>/<full_hash>`
//!   `<data_dir>/blobs/.receiving/` holds files that are still arriving; it is
//!   emptied at start.
//!
//! Metadata is persisted as JSON alongside the blob (`.meta` suffix).

use std::sync::atomic::Ordering;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::PathBuf, sync::Arc};
use tokio::io::AsyncWriteExt;
use tokio::sync::RwLock;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct BlobMeta {
    pub hash: String,
    pub original_name: String,
    pub mime_type: String,
    pub size: u64,
    pub uploaded_at: DateTime<Utc>,
    pub uploaded_by: Option<String>,
    pub channel_id: Option<String>,
    pub message_id: Option<String>,
    /// Which nodes are known to hold this blob (node_id list).
    pub storage_locations: Vec<String>,
    /// Whether this blob has been deleted (soft-delete).
    pub deleted: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct BlobRegistryData {
    blobs: HashMap<String, BlobMeta>,
    /// By hash, then by uploader: the labels a bot gave bytes that people had
    /// already shared where it may not look. It gets those back, so it cannot
    /// tell that they did.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    own_copies: HashMap<String, HashMap<String, BlobMeta>>,
}

#[derive(Clone, Debug)]
pub struct BlobRegistry {
    base_dir: PathBuf,
    data_path: PathBuf,
    /// The file could not be read at the start: nothing is stored then, because
    /// who uploaded it, and for which room, would be forgotten at a restart.
    damaged: bool,
    unsaved: std::sync::Arc<std::sync::atomic::AtomicBool>,
    inner: Arc<RwLock<BlobRegistryData>>,
}

/// A file on its way in: see `BlobRegistry::receive`.
pub struct IncomingBlob {
    temporary: tempfile::NamedTempFile,
    writer: tokio::fs::File,
    hasher: Sha256,
    size: u64,
    folder: PathBuf,
    /// So many more bytes may come before the free room is asked for again.
    room: u64,
}

/// How much is written between two looks at the free room.
const BETWEEN_LOOKS: u64 = 8 * 1024 * 1024;

impl IncomingBlob {
    /// So much has come.
    pub fn size(&self) -> u64 {
        self.size
    }

    pub async fn write(&mut self, part: &[u8]) -> Result<(), BlobRegistryError> {
        let coming = part.len() as u64;
        if coming > self.room {
            crate::upload_limits::require_room(&self.folder, coming).await?;
            self.room = BETWEEN_LOOKS.max(coming);
        }
        self.room -= coming;
        self.hasher.update(part);
        self.size += part.len() as u64;
        self.writer.write_all(part).await?;
        Ok(())
    }
}

impl From<std::io::Error> for BlobRegistryError {
    fn from(error: std::io::Error) -> Self {
        match error.kind() {
            std::io::ErrorKind::StorageFull => Self::Full,
            _ => Self::Io(error.to_string()),
        }
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[allow(dead_code)]
pub enum BlobRegistryError {
    #[error("blob not found")]
    NotFound,
    #[error("io error: {0}")]
    Io(String),
    #[error("the disk is nearly full")]
    Full,
    #[error("hash mismatch")]
    HashMismatch,
    #[error("already exists")]
    AlreadyExists,
    #[error("the list of stored files cannot be read")]
    ListDamaged,
}

#[allow(dead_code)]
impl BlobRegistry {
    pub fn new_persistent(data_dir: impl Into<PathBuf>) -> Self {
        let base_dir: PathBuf = data_dir.into();
        let data_path = base_dir.join("blob_registry.json");
        let (data, damaged): (BlobRegistryData, _) = crate::sidecar_store::read_list(
            &data_path, "The files listed in it are not found meanwhile, and no new one is taken by /api/blobs; files in chats are not affected.");
        Self {
            base_dir,
            data_path,
            damaged: damaged.is_some(),
            unsaved: Default::default(),
            inner: Arc::new(RwLock::new(data)),
        }
    }

    pub fn is_damaged(&self) -> bool {
        self.damaged
    }

    /// Whether the newest changes are only in memory, because the disk refused
    /// them. Whoever is told that something was done is told this too.
    pub fn is_unsaved(&self) -> bool {
        self.unsaved.load(Ordering::Acquire)
    }

    /// Try again to save what the disk refused before.
    pub async fn save_again(&self) {
        if self.is_unsaved() {
            let guard = self.inner.write().await;
            self.persist_locked(&guard).await;
        }
    }

    /// Store bytes and return the computed SHA-256 hex hash.
    /// If `expected_hash` is provided, verifies the computed hash matches.
    /// Returns existing meta if already stored and not deleted.
    pub async fn store_blob(
        &self,
        data: &[u8],
        original_name: String,
        mime_type: String,
        uploaded_by: Option<String>,
        channel_id: Option<String>,
        message_id: Option<String>,
        expected_hash: Option<&str>,
    ) -> Result<BlobMeta, BlobRegistryError> {
        if self.damaged {
            return Err(BlobRegistryError::ListDamaged);
        }
        if expected_hash.is_some_and(|expected| expected != Self::hash_bytes(data)) {
            return Err(BlobRegistryError::HashMismatch);
        }
        let mut incoming = self.receive().await?;
        incoming.write(data).await?;
        self.store_received(incoming, original_name, mime_type, uploaded_by, channel_id, message_id)
            .await
    }

    /// Begin a file that arrives in parts. Its bytes go to disk as they come;
    /// nothing is listed before `store_received`, and dropping it removes them.
    pub async fn receive(&self) -> Result<IncomingBlob, BlobRegistryError> {
        if self.damaged {
            return Err(BlobRegistryError::ListDamaged);
        }
        let directory = self.receiving_dir();
        tokio::fs::create_dir_all(&directory).await?;
        let mut builder = tempfile::Builder::new();
        // A temporary file is readable by its owner only unless told otherwise,
        // and this one becomes the stored file: a backup may run as another user.
        #[cfg(unix)]
        builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o666));
        let temporary = builder.prefix("part-").tempfile_in(&directory)?;
        let writer = tokio::fs::File::from_std(temporary.as_file().try_clone()?);
        Ok(IncomingBlob { temporary, writer, hasher: Sha256::new(), size: 0, folder: directory, room: 0 })
    }

    /// Put a received file in its place under the hash of its bytes. Returns
    /// the existing meta if these bytes are already stored and not deleted.
    pub async fn store_received(
        &self,
        mut incoming: IncomingBlob,
        original_name: String,
        mime_type: String,
        uploaded_by: Option<String>,
        channel_id: Option<String>,
        message_id: Option<String>,
    ) -> Result<BlobMeta, BlobRegistryError> {
        incoming.writer.flush().await?;
        let IncomingBlob { temporary, writer, hasher, size, .. } = incoming;
        drop(writer);
        let hash = hex::encode(hasher.finalize());
        {
            let guard = self.inner.read().await;
            if let Some(existing) = guard.blobs.get(&hash).filter(|existing| !existing.deleted) {
                return Ok(existing.clone());
            }
        }

        let blob_path = self.blob_path(&hash);
        if let Some(directory) = blob_path.parent() {
            tokio::fs::create_dir_all(directory).await?;
        }
        temporary.persist(&blob_path).map_err(|error| error.error)?;

        let meta = BlobMeta {
            hash: hash.clone(),
            original_name,
            mime_type,
            size,
            uploaded_at: Utc::now(),
            uploaded_by,
            channel_id,
            message_id,
            storage_locations: vec!["primary".to_string()],
            deleted: false,
        };

        let mut guard = self.inner.write().await;
        guard.blobs.insert(hash, meta.clone());
        self.persist_locked(&guard).await;
        Ok(meta)
    }

    fn receiving_dir(&self) -> PathBuf {
        self.base_dir.join("blobs").join(".receiving")
    }

    /// Remove what files left behind that were still arriving when the server
    /// was killed. Only for the one process that owns this data directory.
    pub async fn forget_unfinished(&self) {
        if let Err(error) = tokio::fs::remove_dir_all(self.receiving_dir()).await {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(%error, "unfinished files in the blob store could not be removed");
            }
        }
    }

    /// Get blob metadata by hash.
    pub async fn get_meta(&self, hash: &str) -> Option<BlobMeta> {
        let guard = self.inner.read().await;
        guard.blobs.get(hash).cloned().filter(|m| !m.deleted)
    }

    /// Remember the labels a second uploader gave stored bytes.
    pub async fn keep_own_copy(&self, uploader: &str, labels: BlobMeta) {
        let mut guard = self.inner.write().await;
        guard.own_copies.entry(labels.hash.clone()).or_default().insert(uploader.to_owned(), labels);
        self.persist_locked(&guard).await;
    }

    /// What `keep_own_copy` remembered, while the bytes are still here.
    pub async fn own_copy(&self, hash: &str, uploader: &str) -> Option<BlobMeta> {
        let guard = self.inner.read().await;
        guard.blobs.get(hash).filter(|meta| !meta.deleted)?;
        guard.own_copies.get(hash)?.get(uploader).cloned()
    }

    /// Absolute path to the blob file on disk, if it exists.
    pub fn blob_path(&self, hash: &str) -> PathBuf {
        let prefix = &hash[..2.min(hash.len())];
        self.base_dir.join("blobs").join(prefix).join(hash)
    }

    /// Verify that the blob file exists on disk and matches registered meta.
    pub async fn verify_localblob(&self, hash: &str) -> bool {
        let meta = match self.get_meta(hash).await {
            Some(m) => m,
            None => return false,
        };
        let path = self.blob_path(hash);
        match tokio::fs::metadata(&path).await {
            Ok(md) => md.len() == meta.size,
            Err(_) => false,
        }
    }

    /// List all non-deleted blobs.
    pub async fn list_blobs(&self) -> Vec<BlobMeta> {
        let guard = self.inner.read().await;
        guard
            .blobs
            .values()
            .filter(|m| !m.deleted)
            .cloned()
            .collect()
    }

    /// What the files of these accounts take up, each counted by `counts`. Their bytes stay when one is deleted.
    pub async fn bytes_of(&self, whose: impl Fn(i64) -> bool, counts: impl Fn(u64) -> u64) -> u64 {
        let guard = self.inner.read().await;
        guard.blobs.values()
            .filter(|meta| meta.uploaded_by.as_deref().and_then(|by| by.parse::<i64>().ok()).is_some_and(&whose))
            .fold(0, |sum, meta| sum.saturating_add(counts(meta.size)))
    }

    /// Soft-delete a blob.
    pub async fn delete_blob(&self, hash: &str) -> Result<BlobMeta, BlobRegistryError> {
        let mut guard = self.inner.write().await;
        let meta = guard
            .blobs
            .get_mut(hash)
            .ok_or(BlobRegistryError::NotFound)?;
        meta.deleted = true;
        let cloned = meta.clone();
        guard.own_copies.remove(hash);
        self.persist_locked(&guard).await;
        Ok(cloned)
    }

    /// Register that a helper node now holds a copy of this blob.
    pub async fn add_storage_location(
        &self,
        hash: &str,
        node_id: &str,
    ) -> Result<(), BlobRegistryError> {
        let mut guard = self.inner.write().await;
        let meta = guard
            .blobs
            .get_mut(hash)
            .ok_or(BlobRegistryError::NotFound)?;
        if !meta.storage_locations.contains(&node_id.to_string()) {
            meta.storage_locations.push(node_id.to_string());
        }
        self.persist_locked(&guard).await;
        Ok(())
    }

    /// Remove a node from the storage locations (e.g. when revoked/offline).
    pub async fn remove_storage_location(&self, hash: &str, node_id: &str) {
        let mut guard = self.inner.write().await;
        if let Some(meta) = guard.blobs.get_mut(hash) {
            meta.storage_locations.retain(|l| l != node_id);
            self.persist_locked(&guard).await;
        }
    }

    /// Compute a SHA-256 hash from bytes.
    pub fn hash_bytes(data: &[u8]) -> String {
        hex::encode(Sha256::digest(data))
    }

    async fn persist_locked(&self, data: &BlobRegistryData) {
        if let Some(parent) = self.data_path.parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }
        let saved = match serde_json::to_string_pretty(data) {
            Ok(content) => crate::sidecar_store::write_whole_async(&self.data_path, content.into_bytes()).await,
            Err(error) => Err(error.into()),
        };
        if let Err(error) = &saved {
            tracing::error!(%error, file = %self.data_path.display(), "a list could not be saved. It holds in memory and is saved again once a minute until that works; a restart before that loses the newest changes");
        }
        self.unsaved.store(saved.is_err(), Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[tokio::test]
    async fn roundtrip_store_and_get() {
        let tmp = std::env::temp_dir().join(format!("wabi-blob-test-{}", Uuid::new_v4()));
        let reg = BlobRegistry::new_persistent(&tmp);

        let data = b"hello wabi blob";
        let meta = reg
            .store_blob(
                data.as_slice(),
                "hello.txt".into(),
                "text/plain".into(),
                Some("u1".into()),
                Some("ch1".into()),
                Some("m1".into()),
                None,
            )
            .await
            .unwrap();

        assert_eq!(meta.size, 15);
        assert_eq!(meta.mime_type, "text/plain");
        assert_eq!(meta.original_name, "hello.txt");
        assert!(meta.storage_locations.contains(&"primary".to_string()));
        assert!(!meta.deleted);

        // Re-storing same bytes returns existing meta (dedupe)
        let meta2 = reg
            .store_blob(
                data.as_slice(),
                "other.txt".into(),
                "text/plain".into(),
                None,
                None,
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(meta2.hash, meta.hash);

        let fetched = reg.get_meta(&meta.hash).await.unwrap();
        assert_eq!(fetched.size, 15);

        // Verify on disk
        let path = reg.blob_path(&meta.hash);
        assert!(tokio::fs::metadata(&path).await.is_ok());

        // Verify local integrity
        assert!(reg.verify_localblob(&meta.hash).await);

        // Add helper storage location
        reg.add_storage_location(&meta.hash, "helper-1")
            .await
            .unwrap();
        let fetched2 = reg.get_meta(&meta.hash).await.unwrap();
        assert!(fetched2.storage_locations.contains(&"helper-1".to_string()));

        // Soft delete
        let deleted = reg.delete_blob(&meta.hash).await.unwrap();
        assert!(deleted.deleted);
        assert!(reg.get_meta(&meta.hash).await.is_none());

        // Cleanup
        let _ = tokio::fs::remove_dir_all(&tmp).await;
    }

    #[tokio::test]
    async fn hash_mismatch_rejected() {
        let tmp = std::env::temp_dir().join(format!("wabi-blob-test-{}", Uuid::new_v4()));
        let reg = BlobRegistry::new_persistent(&tmp);
        let data = b"mismatch test";
        let bad_hash = "0000000000000000000000000000000000000000000000000000000000000000";
        let result = reg
            .store_blob(
                data.as_slice(),
                "f.txt".into(),
                "text/plain".into(),
                None,
                None,
                None,
                Some(bad_hash),
            )
            .await;
        assert_eq!(result, Err(BlobRegistryError::HashMismatch));
        let _ = tokio::fs::remove_dir_all(&tmp).await;
    }
}
