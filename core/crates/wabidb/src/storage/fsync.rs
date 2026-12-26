//! Cross-platform directory fsync utility.
//!
//! On POSIX systems, renaming a file into a directory does not guarantee that
//! the directory's entry for that file is durable. The directory's inode and
//! its block of directory entries must be explicitly fsync'd, otherwise a
//! power loss between the rename and the fsync can leave the directory without
//! the new entry (even though the file itself is on disk).
//!
//! Missing directory fsyncs is the #1 cause of custom database corruption on
//! power loss. Every atomic-rename operation in WabiDB (blob write, commit index
//! segment seal, snapshot file rotation) MUST fsync the parent directory after
//! the rename completes.
//!
//! ## Platform behavior
//!
//! - **Linux / macOS (POSIX):** opens the directory and calls `fsync(2)`. Some
//!   filesystems (`tmpfs`, `overlayfs`, `aufs`) may return success without
//!   actually flushing; the engine treats that as success but the calling code
//!   should know. The current implementation does not special-case these.
//! - **Windows:** `FlushFileBuffers` on a directory handle opened with
//!   `FILE_FLAG_BACKUP_SEMANTICS` and write access (`sync_all` maps to
//!   `FlushFileBuffers`, which refuses read-only handles).
//!
//! ## Usage
//!
//! ```no_run
//! # fn main() -> Result<(), wabidb::error::WabiError> {
//! // After renaming a file into a directory, run this in an async context:
//! //   use wabidb::storage::fsync::fsync_dir;
//! //   fsync_dir("/var/lib/wabidb/blobs/ab").await?;
//! // Ok::<(), wabidb::error::WabiError>(())
//! # Ok(())
//! # }
//! ```
//!
//! (The `fsync_dir` and `fsync_dir_sync` functions are `async`/`sync`; see
//! the unit tests for invocation examples.)

use crate::error::{Result, WabiError};
use std::path::{Path, PathBuf};
use tokio::fs::File;

/// Asynchronously fsync a directory.
///
/// Opens the directory, calls `sync_all()` (which on POSIX maps to `fsync(2)`
/// and on Windows maps to `FlushFileBuffers`), and returns. Errors are
/// propagated as `WabiError::Io`.
///
/// Use this after every atomic rename that adds a file to a directory, to
/// guarantee that the directory entry is durable.
/// Test-only record of `fsync_dir` calls per directory, so tests can assert
/// that a durability-critical directory fsync actually happened.
#[cfg(test)]
pub(crate) mod call_log {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};

    fn table() -> &'static Mutex<HashMap<PathBuf, usize>> {
        static TABLE: OnceLock<Mutex<HashMap<PathBuf, usize>>> = OnceLock::new();
        TABLE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub fn record(path: &Path) {
        *table()
            .lock()
            .unwrap()
            .entry(path.to_path_buf())
            .or_insert(0) += 1;
    }

    pub fn count(path: &Path) -> usize {
        table().lock().unwrap().get(path).copied().unwrap_or(0)
    }
}

pub async fn fsync_dir<P: AsRef<Path>>(path: P) -> Result<()> {
    let path = path.as_ref();
    #[cfg(test)]
    call_log::record(path);

    // On POSIX, opening a directory requires no special flags.
    // On Windows, we need FILE_FLAG_BACKUP_SEMANTICS to open a directory handle.
    #[cfg(unix)]
    let file = File::open(path).await?;

    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        let mut opts = tokio::fs::OpenOptions::new();
        // FILE_FLAG_BACKUP_SEMANTICS = 0x02000000 — required to open a directory.
        // FlushFileBuffers needs a handle with write access; a read-only
        // directory handle makes sync_all fail with "Access is denied".
        opts.custom_flags(0x02000000);
        opts.read(true).write(true).open(path).await?
    };

    file.sync_all().await.map_err(|e| {
        WabiError::Corrupt {
            location: format!("directory fsync: {}", path.display()),
            detail: format!("sync_all failed: {e}"),
        }
    })?;
    Ok(())
}

/// Create `dir`, a folder somewhere inside `root`, so that a power cut cannot
/// take away its name or the name of any folder between the two.
///
/// Fsync of a folder saves the names in it, but nothing promises to save the
/// folder's own name. So each level's name is saved, by an fsync of the folder
/// above it, before the next level is created. A crash can then leave at most
/// one level unsaved, the deepest one there is, and the next call saves it.
///
/// `root` must exist; its own name is up to whoever created it.
pub async fn create_dir_durable(root: &Path, dir: &Path) -> Result<()> {
    let below = dir
        .strip_prefix(root)
        .map_err(|_| WabiError::InternalInvariantViolated {
            invariant: format!("{} is not inside {}", dir.display(), root.display()),
        })?;
    let mut folder = root.to_path_buf();
    // The folder that holds the name of the level before this one.
    let mut unsaved: Option<PathBuf> = None;
    for name in below.components() {
        let parent = folder.clone();
        folder.push(name);
        if !tokio::fs::try_exists(&folder).await? {
            if let Some(unsaved) = unsaved.take() {
                fsync_dir(unsaved).await?;
            }
            // `create_dir_all` accepts a folder that someone else just made.
            tokio::fs::create_dir_all(&folder).await?;
        }
        unsaved = Some(parent);
    }
    if let Some(unsaved) = unsaved {
        fsync_dir(unsaved).await?;
    }
    Ok(())
}

/// Synchronously fsync a directory. Use this when called from sync code paths
/// (e.g. during segment recovery on engine startup).
pub fn fsync_dir_sync<P: AsRef<Path>>(path: P) -> Result<()> {
    let path = path.as_ref();

    #[cfg(unix)]
    let file = std::fs::File::open(path)?;

    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        let mut opts = std::fs::OpenOptions::new();
        // See fsync_dir: FlushFileBuffers requires write access on the handle.
        opts.custom_flags(0x02000000);
        opts.read(true).write(true).open(path)?
    };

    file.sync_all().map_err(|e| {
        WabiError::Corrupt {
            location: format!("directory fsync: {}", path.display()),
            detail: format!("sync_all failed: {e}"),
        }
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[tokio::test]
    async fn fsync_existing_dir_succeeds() {
        let dir = tempdir().unwrap();
        let result: std::result::Result<(), WabiError> = fsync_dir(dir.path()).await;
        result.unwrap();
    }

    #[test]
    fn fsync_sync_existing_dir_succeeds() {
        let dir = tempdir().unwrap();
        fsync_dir_sync(dir.path()).unwrap();
    }

    #[tokio::test]
    async fn fsync_missing_dir_errors() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("nonexistent");
        let result: std::result::Result<(), WabiError> = fsync_dir(&missing).await;
        assert!(result.is_err(), "expected error for missing directory");
    }

    #[test]
    fn fsync_sync_missing_dir_errors() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("nonexistent");
        let result = fsync_dir_sync(&missing);
        assert!(result.is_err(), "expected error for missing directory");
    }

    #[tokio::test]
    async fn create_dir_durable_saves_every_new_name_and_the_deepest_old_one() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let saved = |folder: &str| call_log::count(&root.join(folder));

        create_dir_durable(root, &root.join("a/b/c")).await.unwrap();
        assert!(root.join("a/b/c").is_dir());
        assert_eq!([saved(""), saved("a"), saved("a/b")], [1, 1, 1]);

        // All there already: only the deepest name could still be unsaved.
        create_dir_durable(root, &root.join("a/b/c")).await.unwrap();
        assert_eq!([saved(""), saved("a"), saved("a/b")], [1, 1, 2]);

        // `b` may be unsaved, so its name is saved before `d` goes into it.
        create_dir_durable(root, &root.join("a/b/d")).await.unwrap();
        assert_eq!([saved(""), saved("a"), saved("a/b")], [1, 2, 3]);

        assert!(create_dir_durable(&root.join("a"), root).await.is_err());
    }

    #[tokio::test]
    async fn fsync_after_rename_makes_entry_durable() {
        // This test verifies the *invariant* the utility exists to provide:
        // after fsync_dir, a file that was renamed into the directory is
        // observable as a directory entry. This just verifies that the
        // happy-path sequence doesn't error; `tests::fake_disk` checks what
        // survives a (simulated) power cut.
        let dir = tempdir().unwrap();
        let sub = dir.path().join("sub");
        fs::create_dir(&sub).unwrap();

        // Create a file, write to it, rename into sub/, then fsync sub/.
        let src = dir.path().join("src.tmp");
        fs::write(&src, b"hello").unwrap();
        let dst = sub.join("dst.bin");
        fs::rename(&src, &dst).unwrap();

        let result: std::result::Result<(), WabiError> = fsync_dir(&sub).await;
        result.unwrap();

        // The file is observable in the directory.
        assert!(dst.exists());
        assert_eq!(fs::read(&dst).unwrap(), b"hello");
    }
}
