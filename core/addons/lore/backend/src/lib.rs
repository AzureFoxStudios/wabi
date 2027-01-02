//! Wabi Lore addon — version-controlled storage via Epic Games Lore.
//!
//! Wraps the `lore` CLI (https://github.com/epicgames/lore) to provide VCS
//! semantics inside Wabi channels. Each channel's repo gets a working tree
//! under the configured data directory.
//!
//! ## Real Lore CLI commands used
//!
//! | Operation | Lore command |
//! |---|---|
//! | Create repo | `lore repository create lore://host/name` |
//! | Clone | `lore clone lore://host/name ./path` |
//! | Stage | `lore stage file1 file2` |
//! | Commit | `lore commit "message"` |
//! | Push | `lore push` |
//! | Sync | `lore sync` |
//! | History | `lore history` |
//! | Status | `lore status --scan` |
//! | Branch | `lore branch create/list/switch` |
//! | Diff | `lore diff file` |
//! | Lock | `lore lock file` |
//!
//! ## Integration with WabiDB
//!
//! Lore revisions are recorded as `Event::LoreCommit` events so channel
//! members see commits in their message stream.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio::sync::RwLock;
use tracing::{debug, info, warn};

mod change_set;
mod confined_fs;
mod git_remote;
pub mod git_backup;
mod unfinished;
mod waiting;
pub use change_set::{is_review_branch, ChangeSet, ChangeSetResult, RecordedSet, SetFile, REVIEW_PREFIX};
pub use unfinished::{sha256_of, ChangeKind, UnfinishedChange};
use confined_fs::{InternalFile, RepoDir};
pub use confined_fs::validate_path as validate_repo_path;

// Ignore filtering — .wabiignore at the Wabi layer (Lore has no .loreignore yet)
pub mod ignore;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/// Unique identifier for a Lore repository managed by this addon.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct LoreRepoId(pub uuid::Uuid);

impl LoreRepoId {
    pub fn new() -> Self {
        Self(uuid::Uuid::new_v4())
    }
}

impl Default for LoreRepoId {
    fn default() -> Self {
        Self::new()
    }
}

/// Class of a Lore repository attached to a channel.
///
/// - `Native` — a normal Lore repo owned by Wabi (created, imported, or linked).
///   Wabi may read and write it.
/// - `Mirror` — a read-only pointer to an external git repository. Wabi never
///   writes to a mirror; it lazily `git clone --depth 1`s the upstream into a
///   `.mirror-cache` dir under the channel's data dir and serves listings from
///   that cache. All write endpoints refuse with 501.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RepoClass {
    Native,
    Mirror { upstream_url: String },
}

impl Default for RepoClass {
    fn default() -> Self {
        RepoClass::Native
    }
}

/// A Lore repository attached to a Wabi channel.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoreRepo {
    pub id: LoreRepoId,
    pub channel_id: i64,
    pub lore_server_url: String,
    pub repo_name: String,
    pub working_tree: PathBuf,
    pub created_by: i64,
    pub created_at: chrono::DateTime<chrono::Utc>,
    /// Native vs Mirror (read-only external pointer). Defaults to Native for
    /// backward compat with previously-persisted repo metadata.
    #[serde(default)]
    pub class: RepoClass,
    /// When true, uploads are staged+committed on a per-upload review branch
    /// (`uploads/<user>-<ts>`) instead of the mainline branch, then switched
    /// back — pending review until approved/rejected via the review routes.
    #[serde(default)]
    pub auto_branch_on_upload: bool,
    /// Set when the repo's initial content came from `git clone` of this URL
    /// (files-only import; history stays at the source).
    #[serde(default)]
    pub imported_from: Option<String>,
}

impl LoreRepo {
    /// True when the repo is a read-only external mirror. Wabi must never
    /// write to a mirror working tree.
    pub fn read_only(&self) -> bool {
        matches!(self.class, RepoClass::Mirror { .. })
    }
}

/// Result of a file upload, including the review-flow fields added when the
/// repo has `auto_branch_on_upload` enabled.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoreUploadResult {
    pub revision: LoreRevision,
    pub file_info: LoreFileInfo,
    /// True when the upload was committed on a dedicated review branch and is
    /// awaiting approve/reject rather than being on the mainline.
    pub pending_review: bool,
    /// Name of the review branch the upload was committed to (None for direct
    /// commits when `auto_branch_on_upload` is disabled).
    pub review_branch: Option<String>,
    /// The file was there already with exactly these bytes: there is no new revision, and
    /// `revision` is the newest one.
    #[serde(default)]
    pub unchanged: bool,
}

/// Typed failures the API maps to specific statuses instead of a bare 500.
/// They travel inside `anyhow::Error`; use [`LoreError::find`] to recover one.
#[derive(Debug)]
pub enum LoreError {
    /// A program the addon shells out to (`lore`, `git`) could not be started.
    /// Maps to 503.
    DependencyMissing { program: String, detail: String },
    /// The Git source URL for an import failed validation. Maps to 400.
    InvalidImportUrl(String),
    /// A write targets a path the repo's `.wabiignore` excludes. Maps to 422.
    PathIgnored,
    /// The file has changes that wait to be published with others, and this change goes to
    /// another branch. Maps to 423.
    WaitsToBePublished,
    /// These files are not what the sender last saw. Nothing was changed. Maps to 409.
    Stale(Vec<String>),
    /// The program can't record this change; why, in words for the sender. Maps to 422.
    CannotRecord(String),
}

impl std::fmt::Display for LoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LoreError::DependencyMissing { program, detail } => {
                write!(f, "Lore addon dependency missing: {program} ({detail})")
            }
            LoreError::InvalidImportUrl(reason) => write!(f, "{reason}"),
            LoreError::PathIgnored => write!(f, "path is ignored by .wabiignore"),
            LoreError::WaitsToBePublished => write!(f, "this file has changes that are not published yet; publish them first"),
            LoreError::Stale(paths) => {
                write!(f, "changed on the server since your last read, so nothing was changed: {}", paths[..paths.len().min(20)].join(", "))?;
                if paths.len() > 20 { write!(f, " and {} more", paths.len() - 20)?; }
                Ok(())
            }
            LoreError::CannotRecord(why) => write!(f, "{why}; nothing was changed"),
        }
    }
}

impl std::error::Error for LoreError {}

impl LoreError {
    /// The typed error inside `error`, if there is one.
    pub fn find(error: &anyhow::Error) -> Option<&LoreError> {
        error.downcast_ref::<LoreError>()
    }
}

/// Turn a failure to start `program` into a typed error when the program is
/// absent; any other I/O error passes through unchanged.
pub(crate) fn spawn_error(program: &str, path: &std::path::Path, error: std::io::Error) -> anyhow::Error {
    if matches!(
        error.kind(),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
    ) {
        LoreError::DependencyMissing {
            program: program.to_string(),
            detail: format!("cannot run '{}': {error}", path.display()),
        }
        .into()
    } else {
        error.into()
    }
}

/// Structured error for [`LoreService::import_from_git`], so the API can map
/// distinct failure modes (existing repo → 409, clone failure → 502) to the
/// correct HTTP statuses.
#[derive(Debug)]
pub enum LoreImportError {
    /// A Lore repo is already registered for the channel.
    RepoExists,
    /// `git clone` failed; carries git's stderr for the 502 body.
    CloneFailed(String),
    /// The channel has no live registration but its working tree directory
    /// still holds files (e.g. after detach, or a tree skipped at boot).
    TreeExists,
    /// The caller may not adopt the registration found under the I/O gate;
    /// carries the refusal text for the 403 body.
    Forbidden(String),
    /// Any other error.
    Other(anyhow::Error),
}

impl std::fmt::Display for LoreImportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LoreImportError::RepoExists => {
                write!(f, "a Lore repo already exists for this channel")
            }
            LoreImportError::CloneFailed(stderr) => write!(f, "git clone failed: {stderr}"),
            LoreImportError::TreeExists => write!(
                f,
                "a non-empty working tree already exists for this channel; remove it or re-attach it before importing"
            ),
            LoreImportError::Forbidden(reason) => write!(f, "{reason}"),
            LoreImportError::Other(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for LoreImportError {}

impl From<anyhow::Error> for LoreImportError {
    fn from(e: anyhow::Error) -> Self {
        LoreImportError::Other(e)
    }
}

impl From<std::io::Error> for LoreImportError {
    fn from(e: std::io::Error) -> Self {
        LoreImportError::Other(e.into())
    }
}

/// A commit/revision within a Lore repository.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoreRevision {
    pub hash: String,
    pub revision_number: u64,
    pub message: String,
    pub author: Option<String>,
    pub timestamp: String,
    pub parent: Option<String>,
}

/// File metadata within a Lore repo.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoreFileInfo {
    pub path: String,
    pub size: u64,
    pub status: String, // "added", "modified", "deleted", "clean"
    /// Content etag (SHA-256, or `q-…` sampled for large files). Used for
    /// optimistic concurrency (If-Match) and client-side change detection.
    #[serde(default)]
    pub etag: Option<String>,
}

/// Branch information.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoreBranch {
    pub name: String,
    pub revision_hash: String,
    pub is_current: bool,
}

/// File lock information.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoreFileLock {
    pub path: String,
    pub locked_by: Option<String>,
    pub locked_at: Option<String>,
}

/// Operation mode for the Lore server connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LoreMode {
    /// `loreserver` managed as a child process
    Embedded,
    /// `loreserver` running separately (systemd, container, etc.)
    Sidecar,
    /// Remote Lore server URL
    Remote,
}

/// Minimal description of a persisted Lore repo. Used to rehydrate the
/// in-memory repo index after a restart.
pub struct LoreRepoSeed {
    pub channel_id: i64,
    pub repo_name: String,
    pub lore_server_url: String,
    pub created_by: i64,
    pub created_at_micros: i64,
}

/// Configuration for the Lore addon.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoreConfig {
    pub enabled: bool,
    pub mode: LoreMode,
    pub lore_server_url: String,
    pub lore_binary_path: PathBuf,
    /// Root directory for working trees: `<data_dir>/<channel_id>/`
    pub lore_data_dir: PathBuf,
    pub default_blob_max_size_mb: u32,
    pub recordings_channel_name: String,
}

impl Default for LoreConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: LoreMode::Embedded,
            lore_server_url: "lore://localhost:10000".into(),
            lore_binary_path: PathBuf::from("lore"),
            lore_data_dir: PathBuf::from("/var/wabi/lore"),
            default_blob_max_size_mb: 1024,
            recordings_channel_name: "Recordings".into(),
        }
    }
}

// ---------------------------------------------------------------------------
// Helper: run lore CLI command
// ---------------------------------------------------------------------------

async fn run_lore(
    binary: &PathBuf,
    working_dir: &PathBuf,
    args: &[&str],
    mode: LoreMode,
) -> anyhow::Result<std::process::Output> {
    // CLI code is trusted, but it must never consume imported links or
    // special files. All service callers hold io_gate while using the tree.
    if args.first() != Some(&"clone") {
        RepoDir::open(working_dir)?.validate_cli_tree()?;
    }
    let mut cmd = Command::new(binary);
    cmd.current_dir(working_dir)
        .env("HOME", "/var/wabi/lore");
    if matches!(mode, LoreMode::Embedded) {
        cmd.arg("--offline").arg("--local");
    }
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(120),
        cmd.kill_on_drop(true).args(args).output(),
    ).await.map_err(|_| anyhow::anyhow!("Lore command timed out"))?
        .map_err(|e| spawn_error("lore", binary, e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        anyhow::bail!(
            "Lore command failed: {}\nstdout: {}",
            stderr.trim(),
            stdout.trim()
        );
    }

    Ok(output)
}

// ---------------------------------------------------------------------------
// ETags (optimistic concurrency) + revision content cache
// ---------------------------------------------------------------------------

/// Files up to this size get a full-content SHA-256 etag; larger files get a
/// sampled etag (size + mtime + first/last 32 KiB) prefixed `q-` so clients
/// can tell the two apart. Both wabi-server and wabi-sync use this exact
/// algorithm — changing it is a wire-protocol break.
const ETAG_FULL_HASH_MAX_BYTES: u64 = 4 * 1024 * 1024;
const ETAG_SAMPLE_BYTES: u64 = 32 * 1024;

/// ETag for in-memory bytes (the just-uploaded body). Always a full hash —
/// callers already hold the bytes, so sampling saves nothing.
pub fn etag_for_bytes(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(bytes))
}

/// Compute the etag for a file on disk. Files above
/// [`ETAG_FULL_HASH_MAX_BYTES`] are sampled (size + mtime + head/tail bytes)
/// to keep manifest calls cheap on large binary assets.
pub async fn file_etag(path: &std::path::Path) -> anyhow::Result<String> {
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(std::path::Path::new("."));
    let name = path.file_name().and_then(|s| s.to_str()).ok_or_else(|| anyhow::anyhow!("invalid file name"))?;
    file_etag_open(RepoDir::open(parent)?.open_file(name)?).await
}

async fn file_etag_open(file: std::fs::File) -> anyhow::Result<String> {
    Ok(tokio::task::spawn_blocking(move || file_etag_blocking(file)).await??)
}

fn file_etag_blocking(mut file: std::fs::File) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Seek};
    let meta = file.metadata()?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; ETAG_SAMPLE_BYTES as usize];
    if meta.len() <= ETAG_FULL_HASH_MAX_BYTES {
        loop {
            match file.read(&mut buffer) {
                Ok(0) => return Ok(hex::encode(hasher.finalize())),
                Ok(count) => hasher.update(&buffer[..count]),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(error) => return Err(error),
            }
        }
    }
    hasher.update(meta.len().to_le_bytes());
    hasher.update(mtime_nanos(&meta).to_le_bytes());
    let head = file.read(&mut buffer)?;
    hasher.update(&buffer[..head]);
    file.seek(std::io::SeekFrom::End(-(ETAG_SAMPLE_BYTES.min(meta.len()) as i64)))?;
    let tail = file.read(&mut buffer)?;
    hasher.update(&buffer[..tail]);
    Ok(format!("q-{}", hex::encode(hasher.finalize())))
}

/// Since 1970; zero when the time is missing or older.
fn mtime_nanos(meta: &std::fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::SystemTime::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos())
}

/// The etag of every file as it was at a size and time, per repo, so that
/// `list_files` reads no file that did not change.
#[derive(Default)]
struct EtagCache(std::sync::Mutex<HashMap<i64, HashMap<String, (u64, u128, String)>>>);

impl EtagCache {
    fn get(&self, channel_id: i64, path: &str, size: u64, mtime: u128) -> Option<String> {
        let cache = self.0.lock().unwrap();
        let (seen_size, seen_mtime, etag) = cache.get(&channel_id)?.get(path)?;
        (*seen_size == size && *seen_mtime == mtime).then(|| etag.clone())
    }

    /// The etag of an open file, from the cache if size and time are the same.
    fn of(&self, channel_id: i64, path: &str, file: std::fs::File) -> Option<String> {
        let meta = file.metadata().ok()?;
        let (size, mtime) = (meta.len(), mtime_nanos(&meta));
        if let Some(etag) = self.get(channel_id, path, size, mtime) {
            return Some(etag);
        }
        let etag = file_etag_blocking(file).ok()?;
        self.0.lock().unwrap().entry(channel_id).or_default()
            .insert(path.to_string(), (size, mtime, etag.clone()));
        Some(etag)
    }

    fn forget_repo(&self, channel_id: i64) {
        self.0.lock().unwrap().remove(&channel_id);
    }

    fn forget_file(&self, channel_id: i64, path: &str) {
        if let Some(files) = self.0.lock().unwrap().get_mut(&channel_id) {
            files.remove(path);
        }
    }

    /// Files that are gone need no etag. `files` is the whole repo, in order.
    fn keep_only(&self, channel_id: i64, files: &[LoreFileInfo]) {
        if let Some(known) = self.0.lock().unwrap().get_mut(&channel_id) {
            if known.len() > files.len() {
                known.retain(|path, _| files.binary_search_by(|file| file.path.as_str().cmp(path)).is_ok());
            }
        }
    }
}

/// Size, status and etag of the files a tree walk found. Only a file without
/// a cached etag is opened; one that cannot be opened is left out.
fn describe_files(
    etags: &EtagCache,
    channel_id: i64,
    root: &RepoDir,
    found: Vec<confined_fs::TreeFile>,
    mut status: HashMap<String, String>,
) -> Vec<LoreFileInfo> {
    let mut files = Vec::with_capacity(found.len());
    for file in found {
        let (size, etag) = match etags.get(channel_id, &file.path, file.size, file.mtime_nanos) {
            Some(etag) => (file.size, Some(etag)),
            None => match root.open_file(&file.path) {
                Ok(opened) => {
                    // Size and etag of the same open file, also when somebody
                    // replaced it since the walk.
                    let size = opened.metadata().map_or(file.size, |meta| meta.len());
                    (size, etags.of(channel_id, &file.path, opened))
                }
                Err(_) => continue,
            },
        };
        let status = status.remove(&file.path).unwrap_or_else(|| "clean".to_string());
        files.push(LoreFileInfo { path: file.path, size, status, etag });
    }
    files
}

/// What identifies the bytes behind a cached download ETag. The path alone is
/// not enough for head reads (the file is replaced on upload), so the entry
/// is only reused while size, mtime and inode still match the open handle.
#[derive(Clone, PartialEq, Eq)]
struct DownloadEtagStamp {
    size: u64,
    mtime_nanos: u128,
    inode: u64,
}
type DownloadEtagCache = std::sync::Mutex<HashMap<(i64, String, String), (DownloadEtagStamp, String)>>;
/// Entries are tiny, but revisions are unbounded; start over past this size.
const DOWNLOAD_ETAG_CACHE_MAX: usize = 4096;

impl DownloadEtagStamp {
    fn of(file: &std::fs::File) -> std::io::Result<Self> {
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(std::io::Error::other("download source must be a regular file"));
        }
        // The inode is part of the stamp where the platform has one. Elsewhere
        // size and mtime are the whole check.
        #[cfg(unix)]
        let inode = std::os::unix::fs::MetadataExt::ino(&meta);
        #[cfg(not(unix))]
        let inode = 0;
        Ok(Self {
            size: meta.len(),
            mtime_nanos: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0),
            inode,
        })
    }
}

/// An open, confined content handle plus the facts a download response needs.
pub struct DownloadContent {
    file: Arc<std::fs::File>,
    stamp: DownloadEtagStamp,
    pub size: u64,
    /// Full SHA-256 of the whole content, hex (never the sampled `q-` form).
    pub etag: String,
}

/// Read at an explicit offset. On Windows `seek_read` moves the file cursor,
/// which does not matter here: every read supplies its own position.
#[cfg(unix)]
fn read_at(file: &std::fs::File, buffer: &mut [u8], pos: u64) -> std::io::Result<usize> {
    std::os::unix::fs::FileExt::read_at(file, buffer, pos)
}
#[cfg(windows)]
fn read_at(file: &std::fs::File, buffer: &mut [u8], pos: u64) -> std::io::Result<usize> {
    std::os::windows::fs::FileExt::seek_read(file, buffer, pos)
}

/// Bytes per read in [`DownloadContent::range_stream`]; the unchanged-file
/// check runs around each one, so keep it modest.
const DOWNLOAD_CHUNK_BYTES: usize = 64 * 1024;

impl DownloadContent {
    /// Stream `length` bytes starting at `start`, without holding `io_gate`.
    /// Before and after every chunk the open handle's size, mtime and inode
    /// are compared with the stamp taken under the gate; any difference ends
    /// the stream with an error (see [`LoreService::open_content_for_download`]).
    pub fn range_stream(
        &self,
        start: u64,
        length: u64,
    ) -> impl futures_util::Stream<Item = std::io::Result<Vec<u8>>> + Send + 'static {
        let state = (self.file.clone(), self.stamp.clone(), start, length);
        let pieces = futures_util::stream::unfold(Some(state), |state| async move {
            let (file, stamp, pos, remaining) = state?;
            if remaining == 0 {
                return None;
            }
            let want = remaining.min(DOWNLOAD_CHUNK_BYTES as u64) as usize;
            let worker = file.clone();
            let expected = stamp.clone();
            let read = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
                let changed = || std::io::Error::other("file changed while it was being downloaded");
                if DownloadEtagStamp::of(&worker)? != expected {
                    return Err(changed());
                }
                let mut buffer = vec![0u8; want];
                let count = read_at(&worker, &mut buffer, pos)?;
                if DownloadEtagStamp::of(&worker)? != expected {
                    return Err(changed());
                }
                if count == 0 {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                buffer.truncate(count);
                Ok(buffer)
            })
            .await
            .unwrap_or_else(|_| Err(std::io::Error::other("download read worker stopped")));
            match read {
                Ok(bytes) => {
                    let next = (file, stamp, pos + bytes.len() as u64, remaining - bytes.len() as u64);
                    Some((Ok(bytes), Some(next)))
                }
                Err(error) => Some((Err(error), None)),
            }
        });
        // Packing (gzip) asks once more after the last piece. `unfold` alone panics then, and the line breaks.
        futures_util::StreamExt::fuse(pieces)
    }
}

#[cfg(test)]
struct CopyTestHook {
    started: tokio::sync::oneshot::Sender<()>,
    resume: std::sync::mpsc::Receiver<()>,
}

/// Path of a cached file version:
/// `<lore_data_dir>/<channel_id>.revcache/<revision>/<repo_path>`.
/// Lives OUTSIDE the working tree so `lore status` never sees it.
fn rev_cache_path(
    lore_data_dir: &std::path::Path,
    channel_id: i64,
    revision: &str,
    repo_path: &std::path::Path,
) -> anyhow::Result<PathBuf> {
    // Both components are user-controlled and get joined under the lore data
    // dir. A revision must be a single safe segment; the path component is
    // already sanitized by the caller but we re-check defense-in-depth.
    if revision.is_empty()
        || revision.len() > 128
        || revision.contains('/')
        || revision.contains('\\')
        || revision == ".."
        || revision.contains('\0')
        || !revision.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        anyhow::bail!("invalid revision identifier '{revision}'");
    }
    let _ = sanitize_repo_path(repo_path.to_string_lossy().as_ref())?;
    Ok(lore_data_dir
        .join(format!("{}.revcache", channel_id))
        .join(revision)
        .join(repo_path))
}

/// Default number of revisions kept per repo in the revision cache: 0 = keep
/// every revision (nothing is ever pruned). Pruning is opt-in because the
/// cache is the only place old revisions are read from. Set
/// `WABI_LORE_REVCACHE_KEEP` or call [`LoreService::set_revcache_keep`].
const DEFAULT_REVCACHE_KEEP: usize = 0;

/// Commit order of cached revisions, one name per line, oldest first. It lives
/// beside the revision directories so pruning order never depends on clocks.
const REVCACHE_ORDER_FILE: &str = ".order";

fn revcache_dir_name(channel_id: i64) -> String {
    format!("{channel_id}.revcache")
}

fn read_revcache_order(cache: &RepoDir) -> Vec<String> {
    let Ok(bytes) = cache.read(REVCACHE_ORDER_FILE) else {
        return Vec::new();
    };
    String::from_utf8_lossy(&bytes).lines().map(str::to_owned).collect()
}

/// Record `revision` as the newest cached revision.
fn note_cached_revision(lore_data_dir: &std::path::Path, channel_id: i64, revision: &str) {
    if revision.is_empty() {
        return;
    }
    let result = (|| -> std::io::Result<()> {
        let cache = RepoDir::open(lore_data_dir)?
            .child(std::ffi::OsStr::new(&revcache_dir_name(channel_id)), false)?;
        let present: std::collections::HashSet<_> = cache
            .list_child_dirs()?
            .into_iter()
            .map(|(name, _)| name.to_string_lossy().into_owned())
            .collect();
        let mut order: Vec<String> = read_revcache_order(&cache)
            .into_iter()
            .filter(|r| r != revision && present.contains(r))
            .collect();
        order.push(revision.to_owned());
        cache.write_from(REVCACHE_ORDER_FILE, order.join("\n").as_bytes())
    })();
    if let Err(error) = result {
        warn!(%error, channel_id, "revcache: could not record revision order");
    }
}

/// Cached revisions for a channel, newest first. Revisions recorded in the
/// order file sort by that recorded order (no clock involved). Directories not
/// in it (cached before the order file existed) sort after all recorded ones,
/// by directory mtime — the only ordering available for them.
fn list_cached_revisions(lore_data_dir: &std::path::Path, channel_id: i64) -> Vec<std::ffi::OsString> {
    let Ok(cache) = RepoDir::open(lore_data_dir)
        .and_then(|r| r.child(std::ffi::OsStr::new(&revcache_dir_name(channel_id)), false))
    else {
        return Vec::new();
    };
    let dirs = cache.list_child_dirs().unwrap_or_default();
    let order = read_revcache_order(&cache);
    let mut recorded: Vec<std::ffi::OsString> = Vec::new();
    for name in &order {
        let name = std::ffi::OsString::from(name);
        if dirs.iter().any(|(d, _)| *d == name) && !recorded.contains(&name) {
            recorded.push(name);
        }
    }
    recorded.reverse();
    let mut legacy: Vec<_> = dirs.into_iter().filter(|(d, _)| !recorded.contains(d)).collect();
    legacy.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
    recorded.extend(legacy.into_iter().map(|(name, _)| name));
    recorded
}

/// Remove all but the newest `keep` cached revisions. `protect` (the revision
/// just written) is never removed. `keep == 0` disables pruning.
fn prune_revcache(lore_data_dir: &std::path::Path, channel_id: i64, keep: usize, protect: &str) {
    if keep == 0 {
        return;
    }
    let revs = list_cached_revisions(lore_data_dir, channel_id);
    if revs.len() <= keep {
        return;
    }
    let others: Vec<_> = revs.into_iter().filter(|r| r != protect).collect();
    let result = (|| -> std::io::Result<()> {
        let cache = RepoDir::open(lore_data_dir)?
            .child(std::ffi::OsStr::new(&revcache_dir_name(channel_id)), false)?;
        for stale in others.iter().skip(keep.saturating_sub(1)) {
            cache.remove_child_tree(stale)?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        warn!(%error, channel_id, "revcache: prune failed");
    }
}

/// True when both files have identical bytes (size check first).
fn same_file_content(a: &mut std::fs::File, b: &mut std::fs::File) -> std::io::Result<bool> {
    use std::io::Read;
    if a.metadata()?.len() != b.metadata()?.len() {
        return Ok(false);
    }
    let (mut x, mut y) = ([0u8; 64 * 1024], [0u8; 64 * 1024]);
    loop {
        let n = a.read(&mut x)?;
        if n == 0 {
            return Ok(true);
        }
        b.read_exact(&mut y[..n])?;
        if x[..n] != y[..n] {
            return Ok(false);
        }
    }
}

/// Best-effort copy of a just-committed file version into the revision
/// cache so `?revision=` downloads work without lore CLI support.
/// With `previous`, a file whose bytes are unchanged since that cached
/// revision is hard-linked instead of copied (copy if linking fails).
async fn cache_revision_content(
    lore_data_dir: &std::path::Path,
    channel_id: i64,
    revision: &str,
    repo_path: &str,
    working_tree: &std::path::Path,
    previous: Option<&str>,
) {
    if revision.is_empty() {
        return;
    }
    let result = (|| -> anyhow::Result<()> {
        rev_cache_path(lore_data_dir, channel_id, revision, std::path::Path::new(repo_path))?;
        let mut source = RepoDir::open(working_tree)?.open_file(repo_path)?;
        let cache_root = RepoDir::open(lore_data_dir)?
            .child(std::ffi::OsStr::new(&revcache_dir_name(channel_id)), true)?;
        let cache = cache_root.child(std::ffi::OsStr::new(revision), true)?;
        if let Some(previous) = previous.filter(|p| *p != revision) {
            let unchanged = (|| -> std::io::Result<bool> {
                let prev = cache_root.child(std::ffi::OsStr::new(previous), false)?;
                let mut old = prev.open_file(repo_path)?;
                if !same_file_content(&mut source, &mut old)? {
                    return Ok(false);
                }
                Ok(cache.link_from(&prev, repo_path).is_ok())
            })()
            .unwrap_or(false);
            if unchanged {
                return Ok(());
            }
            // Linking failed or content differs: rewind and copy.
            std::io::Seek::seek(&mut source, std::io::SeekFrom::Start(0))?;
        }
        cache.write_from(repo_path, source)?;
        Ok(())
    })();
    if let Err(error) = result {
        warn!(%error, repo_path, revision, "revcache: confined copy failed");
    }
}

/// TTL for the external-mirror fetch cache. After this long the cache is
/// considered stale and the next read re-runs `git clone --depth 1`.
const MIRROR_CACHE_TTL_SECS: u64 = 600;

/// Durable sidecar for repo attributes that WabiDB's `LoreRepoRecord` does not
/// carry (repo class, auto-branch review flag, import provenance). Stored as
/// `.wabi-repo.json` in the channel working tree so mirrors / review flow
/// survive a restart without touching WabiDB.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct RepoStateFile {
    #[serde(default)]
    class: RepoClass,
    #[serde(default)]
    auto_branch_on_upload: bool,
    #[serde(default)]
    imported_from: Option<String>,
}


// ---------------------------------------------------------------------------
// LoreService
// ---------------------------------------------------------------------------

/// Lore keeps a file so often: in the project's folder, in its own store of versions, and in the
/// folder of this version, where old ones are read (`revcache`).
pub const COPIES: u64 = 3;

/// Whether so many more bytes may go into this folder. An error says why not.
pub type RoomCheck = Arc<dyn Fn(PathBuf, u64) -> futures_util::future::BoxFuture<'static, std::io::Result<()>> + Send + Sync>;

/// Where a mirror's new copy lies until it is whole.
fn mirror_coming_name(channel_id: i64) -> String {
    format!(".wabi-mirror-{channel_id}")
}

/// Service for managing Lore repositories and files.
pub struct LoreService {
    config: LoreConfig,
    /// Mirrors whose source has something new. What is here stays until the new copy is whole.
    outdated_mirrors: std::sync::Mutex<std::collections::HashSet<i64>>,
    /// Asked before and while something comes from a Git server. Without one there is no limit.
    room_check: std::sync::OnceLock<RoomCheck>,
    repos: RwLock<HashMap<i64, LoreRepo>>,
    /// Ignore filters per channel (lazy-loaded, mtime-checked)
    ignore_filters: std::sync::RwLock<HashMap<i64, Arc<ignore::LazyRepoFilter>>>,
    /// (size, mtime) → etag memo so listings don't re-hash unchanged files
    etag_cache: Arc<EtagCache>,
    /// Serialize tree replacement, branch/CLI writes, and open/copy operations.
    /// Never held while HTTP upload bodies are being received.
    io_gate: Arc<tokio::sync::Mutex<()>>,
    /// Revisions kept per repo in the revision cache (0 = unlimited).
    revcache_keep: std::sync::atomic::AtomicUsize,
    /// Full SHA-256 of served content per (channel, path, revision), so a
    /// Range request does not hash the whole file again (see
    /// [`LoreService::open_content_for_download`]).
    download_etags: DownloadEtagCache,
    /// How many times a full-content hash was computed for a download.
    download_etag_hashes: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    copy_test_hook: std::sync::Mutex<Option<CopyTestHook>>,
}

impl LoreService {
    pub fn new(config: LoreConfig) -> Self {
        Self {
            config,
            room_check: std::sync::OnceLock::new(),
            outdated_mirrors: std::sync::Mutex::default(),
            repos: RwLock::new(HashMap::new()),
            ignore_filters: std::sync::RwLock::new(HashMap::new()),
            etag_cache: Arc::default(),
            io_gate: Arc::new(tokio::sync::Mutex::new(())),
            revcache_keep: std::sync::atomic::AtomicUsize::new(
                std::env::var("WABI_LORE_REVCACHE_KEEP")
                    .ok()
                    .and_then(|v| v.trim().parse().ok())
                    .unwrap_or(DEFAULT_REVCACHE_KEEP),
            ),
            download_etags: std::sync::Mutex::new(HashMap::new()),
            download_etag_hashes: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            copy_test_hook: std::sync::Mutex::new(None),
        }
    }

    /// The first one stays.
    pub fn set_room_check(&self, check: RoomCheck) { let _ = self.room_check.set(check); }

    async fn require_room(&self, folder: &std::path::Path, coming: u64) -> std::io::Result<()> {
        match self.room_check.get() {
            Some(check) => check(folder.to_path_buf(), coming).await,
            None => Ok(()),
        }
    }

    /// Set how many revisions per repo the revision cache keeps (0 = unlimited).
    pub fn set_revcache_keep(&self, keep: usize) {
        self.revcache_keep.store(keep, std::sync::atomic::Ordering::Relaxed);
    }

    fn revcache_keep(&self) -> usize {
        self.revcache_keep.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn recordings_channel_name(&self) -> &str {
        &self.config.recordings_channel_name
    }

    /// Configured per-file size cap in bytes (`default_blob_max_size_mb`).
    pub fn blob_max_size_bytes(&self) -> u64 {
        u64::from(self.config.default_blob_max_size_mb) * 1024 * 1024
    }

    /// The folder all projects lie in, with their stores of versions.
    pub fn data_dir(&self) -> &std::path::Path {
        &self.config.lore_data_dir
    }

    /// Working-tree path for a channel's repo, if registered.
    pub async fn repo_working_tree(&self, channel_id: i64) -> Option<PathBuf> {
        self.get_repo(channel_id).await.map(|r| r.working_tree)
    }

    /// True when create_repo for this channel would adopt files left on disk
    /// (a detached repo or a lost registration).
    pub fn kept_tree_exists(&self, channel_id: i64) -> bool {
        let working_tree = self.config.lore_data_dir.join(channel_id.to_string());
        working_tree.join(".lore").exists() || working_tree.join(".wabi-repo.json").exists()
    }

        /// Get or create the ignore filter for a channel's repo.
    fn get_ignore_filter(
        &self,
        channel_id: i64,
        working_tree: &std::path::Path,
    ) -> Arc<ignore::LazyRepoFilter> {
        use std::collections::hash_map::Entry;
        let mut filters = self.ignore_filters.write().unwrap();
        match filters.entry(channel_id) {
            Entry::Occupied(e) => e.get().clone(),
            Entry::Vacant(e) => {
                let filter = Arc::new(ignore::LazyRepoFilter::new(working_tree.to_path_buf()));
                e.insert(filter.clone());
                filter
            }
        }
    }

    /// Rebuild the in-memory repo index from durable WDB records.
    pub async fn load_existing_repos(&self, seeds: Vec<LoreRepoSeed>) {
        let _io = self.io_gate.lock().await;
        let mut repos = self.repos.write().await;
        for seed in seeds {
            let created_at = chrono::DateTime::from_timestamp_micros(seed.created_at_micros)
                .unwrap_or_else(chrono::Utc::now);
            let working_tree = self.config.lore_data_dir.join(seed.channel_id.to_string());
            // WDB can contain a historical registration after its working tree
            // was deleted or a pre-persistent deployment stored it elsewhere.
            // Do not rehydrate such ghosts: exposing them as live repos makes
            // every file/history call fail as a generic 500. The admin can
            // recreate or explicitly repair the channel instead.
            let root = match RepoDir::open(&working_tree) {
                Ok(root) if root.validate_cli_tree().is_ok() => root,
                _ => { warn!(channel_id = seed.channel_id, "Skipping unsafe Lore tree"); continue; }
            };
            let has_repo_state = root.open_internal(InternalFile::RepoState).is_ok();
            let has_lore_state = root.child(std::ffi::OsStr::new(".lore"), false).is_ok();
            if !has_lore_state && !has_repo_state {
                warn!(channel_id = seed.channel_id, path = ?working_tree, "Skipping stale Lore repo registration with no working tree");
                continue;
            }
            let mut repo = LoreRepo {
                id: LoreRepoId::new(),
                channel_id: seed.channel_id,
                lore_server_url: seed.lore_server_url,
                repo_name: seed.repo_name,
                working_tree,
                created_by: seed.created_by,
                created_at,
                class: RepoClass::Native,
                auto_branch_on_upload: false,
                imported_from: None,
            };
            // Rehydrate repo-class / review-flow attributes that WabiDB does
            // not persist, from the sidecar state file in the working tree.
            if let Ok(content) = RepoDir::open(&repo.working_tree).and_then(|dir| dir.read_internal(InternalFile::RepoState)) {
                if let Ok(cfg) = serde_json::from_slice::<RepoStateFile>(&content) {
                    repo.class = cfg.class;
                    repo.auto_branch_on_upload = cfg.auto_branch_on_upload;
                    repo.imported_from = cfg.imported_from;
                }
            }
            repos.insert(seed.channel_id, repo);
        }
    }

    /// The configured connection mode (Embedded / Sidecar / Remote).
    pub fn mode(&self) -> LoreMode {
        self.config.mode
    }

    /// Persist repo attributes that WabiDB does not carry to the sidecar state
    /// file in the working tree.
    async fn save_repo_state(&self, repo: &LoreRepo) -> anyhow::Result<()> {
        let cfg = RepoStateFile {
            class: repo.class.clone(),
            auto_branch_on_upload: repo.auto_branch_on_upload,
            imported_from: repo.imported_from.clone(),
        };
        let content = serde_json::to_vec_pretty(&cfg)?;
        RepoDir::open(&repo.working_tree)?.publish_internal(InternalFile::RepoState, &content)?;
        Ok(())
    }

    /// Refuse to write to a read-only mirror repo. Every mutating operation
    /// calls this first.
    fn ensure_writable(&self, repo: &LoreRepo) -> anyhow::Result<()> {
        if repo.read_only() {
            anyhow::bail!("mirror repos are read-only via Wabi; browse upstream");
        }
        Ok(())
    }

    /// Resolve the repo for a write and validate the target path: writability
    /// (mirrors are read-only), traversal safety (P0), and `.wabiignore`.
    /// Shared by commit-uploads and stage-only uploads so the two paths
    /// cannot drift apart.
    async fn resolve_writable_target(
        &self,
        channel_id: i64,
        repo_path: &str,
    ) -> anyhow::Result<LoreRepo> {
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;

        // Client path policy is mandatory. Actual file operations also use
        // descriptor-relative no-follow opens; syntax alone is not confinement.
        sanitize_repo_path(repo_path)?;

        // Reject ignored paths BEFORE touching the working tree — a late
        // rejection used to leave the uploaded bytes on disk.
        let filter = self.get_ignore_filter(channel_id, &repo.working_tree);
        if filter.is_ignored(repo_path) {
            return Err(LoreError::PathIgnored.into());
        }
        Ok(repo)
    }

    // -- Repo management --

    /// Create a new Lore repository for the given channel.
    ///
    /// Uses `lore repository create lore://host/name` which initializes
    /// the working tree in the current directory.
    pub async fn create_repo(
        &self,
        channel_id: i64,
        created_by: i64,
        repo_name: &str,
    ) -> anyhow::Result<LoreRepo> {
        let _io = self.io_gate.lock().await;
        let repo_id = LoreRepoId::new();
        let working_tree = self.config.lore_data_dir.join(channel_id.to_string());

        // Ensure parent exists
        tokio::fs::create_dir_all(&self.config.lore_data_dir).await?;
        let root = RepoDir::open(&self.config.lore_data_dir)?
            .child(std::ffi::OsStr::new(&channel_id.to_string()), true)?;
        root.validate_cli_tree()?;

        // Self-heal: a previous create may have completed on disk but failed
        // to register durably (crash, restart mid-flow, WDB write error).
        // The Lore CLI then refuses every retry with "Repository already
        // exist in path". If the tree already holds a repo, adopt it.
        if working_tree.join(".lore").exists() || working_tree.join(".wabi-repo.json").exists() {
            let mut repo = LoreRepo {
                id: repo_id,
                channel_id,
                lore_server_url: self.config.lore_server_url.clone(),
                repo_name: repo_name.to_string(),
                working_tree,
                created_by,
                created_at: chrono::Utc::now(),
                class: RepoClass::Native,
                auto_branch_on_upload: false,
                imported_from: None,
            };
            // Recover persisted attributes from the sidecar state file, same
            // as load_existing_repos does for rehydrated repos.
            if let Ok(content) = RepoDir::open(&repo.working_tree).and_then(|dir| dir.read_internal(InternalFile::RepoState)) {
                if let Ok(cfg) = serde_json::from_slice::<RepoStateFile>(&content) {
                    repo.class = cfg.class;
                    repo.auto_branch_on_upload = cfg.auto_branch_on_upload;
                    repo.imported_from = cfg.imported_from;
                }
            }
            info!(
                channel_id,
                repo_name,
                "Adopted existing Lore working tree (previous registration was lost)"
            );
            self.repos.write().await.insert(channel_id, repo.clone());
            self.save_repo_state(&repo).await?;
            return Ok(repo);
        }

        let repo_url = format!("{}/{}", self.config.lore_server_url, repo_name);

        // `lore repository create lore://host/name`
        run_lore(
            &self.config.lore_binary_path,
            &working_tree,
            &["repository", "create", &repo_url],
            self.config.mode
        )
        .await?;

        let repo = LoreRepo {
            id: repo_id,
            channel_id,
            lore_server_url: self.config.lore_server_url.clone(),
            repo_name: repo_name.to_string(),
            working_tree,
            created_by,
            created_at: chrono::Utc::now(),
            class: RepoClass::Native,
            auto_branch_on_upload: false,
            imported_from: None,
        };

        info!(
            repo_id = ?repo_id,
            channel_id,
            repo_name,
            "Created Lore repo"
        );

        self.repos.write().await.insert(channel_id, repo.clone());

        // Seed ignore files into the new repo
        self.seed_ignore_files(&repo).await?;
        self.save_repo_state(&repo).await?;

        Ok(repo)
    }

    /// Link an EXISTING Lore repo to a channel.
    ///
    /// Unlike [`create_repo`] (which makes a brand-new empty repo), this clones
    /// an existing repo from the Lore server into the channel's working tree —
    /// so a team can bind a repo that already has history (e.g. a project that
    /// was started elsewhere) without losing anything.
    pub async fn link_repo(
        &self,
        channel_id: i64,
        created_by: i64,
        repo_name: &str,
    ) -> anyhow::Result<LoreRepo> {
        let _io = self.io_gate.lock().await;
        // Embedded mode has no server to clone an existing repo from.
        if matches!(self.config.mode, LoreMode::Embedded) {
            anyhow::bail!("linking an existing lore repo requires sidecar or remote mode");
        }
        let repo_id = LoreRepoId::new();
        let working_tree = self.config.lore_data_dir.join(channel_id.to_string());

        // Ensure parent exists (parent of the working tree dir)
        if let Some(parent) = working_tree.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        let repo_url = format!("{}/{}", self.config.lore_server_url, repo_name);

        // `lore clone lore://host/name ./working_tree`
        let clone_dir = working_tree
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| std::path::PathBuf::from("/tmp"));
        run_lore(
            &self.config.lore_binary_path,
            &clone_dir,
            &[
                "clone",
                &repo_url,
                working_tree.to_str().unwrap_or("."),
            ],
            self.config.mode
        )
        .await?;

        let repo = LoreRepo {
            id: repo_id,
            channel_id,
            lore_server_url: self.config.lore_server_url.clone(),
            repo_name: repo_name.to_string(),
            working_tree,
            created_by,
            created_at: chrono::Utc::now(),
            class: RepoClass::Native,
            auto_branch_on_upload: false,
            imported_from: None,
        };

        info!(
            repo_id = ?repo_id,
            channel_id,
            repo_name,
            "Linked existing Lore repo to channel"
        );

        self.repos.write().await.insert(channel_id, repo.clone());

        RepoDir::open(&repo.working_tree)?.validate_cli_tree()?;
        // Seed ignore files (no-op if they already exist in the cloned repo)
        self.seed_ignore_files(&repo).await?;
        self.save_repo_state(&repo).await?;

        Ok(repo)
    }

    /// Seed `.wabiignore` and forward-compat `.loreignore` into a new repo.
    ///
    /// Only writes if the file doesn't already exist — so linking an existing
    /// repo that already has its own `.wabiignore` is a no-op.
    async fn seed_ignore_files(&self, repo: &LoreRepo) -> anyhow::Result<()> {
        let root = RepoDir::open(&repo.working_tree)?;
        let defaults = ignore::LazyRepoFilter::default_ignore_content();
        root.seed_internal(InternalFile::WabiIgnore, defaults.as_bytes())?;
        root.seed_internal(InternalFile::LoreIgnore, defaults.as_bytes())?;
        Ok(())
    }

    /// Get the Lore repo for a channel, if one exists.
    pub async fn get_repo(&self, channel_id: i64) -> Option<LoreRepo> {
        self.repos.read().await.get(&channel_id).cloned()
    }

    /// List all tracked repos.
    pub async fn list_repos(&self) -> Vec<LoreRepo> {
        self.repos.read().await.values().cloned().collect()
    }

    /// Forget a detached binding without touching its files or history.
    /// Call after the durable binding removal succeeds.
    pub async fn detach_repo(&self, channel_id: i64) {
        let _io = self.io_gate.lock().await;
        self.repos.write().await.remove(&channel_id);
        info!(channel_id, "Detached Lore repo (working tree kept)");
    }

    /// Delete a Lore repo for the given channel.
    pub async fn delete_repo(&self, channel_id: i64) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;

        // Mirror repos keep their fetch cache under the working tree — drop it
        // explicitly (it also lives inside the working tree, so the
        // remove_dir_all below would remove it anyway, but be explicit).
        RepoDir::open(&repo.working_tree)?;
        RepoDir::open(&self.config.lore_data_dir)?
            .remove_child_tree(std::ffi::OsStr::new(&channel_id.to_string()))?;
        // Cached revisions must not outlive the repo ("deleted" content would
        // stay servable by revision hash).
        // Nor may half a copy of a mirror, from a fetch that was cut off.
        for beside in [revcache_dir_name(channel_id), mirror_coming_name(channel_id)] {
            match RepoDir::open(&self.config.lore_data_dir)?.remove_child_tree(std::ffi::OsStr::new(&beside)) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        self.forget_git_backup(channel_id)?;
        self.etag_cache.forget_repo(channel_id);
        self.ignore_filters.write().unwrap().remove(&channel_id);

        self.forget_changes(channel_id);
        self.repos.write().await.remove(&channel_id);
        info!(channel_id, "Deleted Lore repo");
        Ok(())
    }

    /// Register a read-only external mirror repo for a channel.
    ///
    /// This is a pointer, not a clone: no bytes are fetched at registration
    /// time. The channel's working tree stays empty and file/history reads
    /// lazily `git clone --depth 1` the upstream into
    /// `<lore_data_dir>/<channel_id>/.mirror-cache` (see
    /// [`LoreService::ensure_mirror_cache`]).
    pub async fn register_external_mirror(
        &self,
        channel_id: i64,
        created_by: i64,
        name: &str,
        upstream_url: &str,
    ) -> anyhow::Result<LoreRepo> {
        git_remote::validate_source_target(upstream_url)?;
        let _io = self.io_gate.lock().await;
        if self.get_repo(channel_id).await.is_some() {
            anyhow::bail!("a Lore repo already exists for channel {channel_id}");
        }
        let repo_id = LoreRepoId::new();
        let working_tree = self.config.lore_data_dir.join(channel_id.to_string());
        tokio::fs::create_dir_all(&self.config.lore_data_dir).await?;
        let root = RepoDir::open(&self.config.lore_data_dir)?
            .child(std::ffi::OsStr::new(&channel_id.to_string()), true)?;
        root.validate_cli_tree()?;

        let repo = LoreRepo {
            id: repo_id,
            channel_id,
            lore_server_url: self.config.lore_server_url.clone(),
            repo_name: name.to_string(),
            working_tree,
            created_by,
            created_at: chrono::Utc::now(),
            class: RepoClass::Mirror {
                upstream_url: upstream_url.to_string(),
            },
            auto_branch_on_upload: false,
            imported_from: None,
        };

        self.save_repo_state(&repo).await?;
        self.repos.write().await.insert(channel_id, repo.clone());

        info!(
            channel_id,
            name,
            upstream_url,
            "Registered external mirror repo (read-only via Wabi)"
        );

        Ok(repo)
    }

    /// Invalidate a mirror repo's fetch cache so the next read re-clones.
    /// Used by the mirror webhook (`POST /mirror/refresh`) when the upstream
    /// publishes new content.
    pub async fn refresh_mirror_cache(&self, channel_id: i64) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        if !repo.read_only() {
            anyhow::bail!("channel {channel_id} is not an external mirror repo");
        }
        self.require_room(&repo.working_tree, 0).await?;
        self.outdated_mirrors.lock().unwrap().insert(channel_id);
        info!(channel_id, "Mirror cache invalidated; next read will re-fetch");
        Ok(())
    }

    /// Lazily ensure a mirror repo's fetch cache exists and is fresh.
    ///
    /// Runs `git clone --depth 1 <upstream_url>` into
    /// `<lore_data_dir>/<channel_id>/.mirror-cache` on first read and re-runs
    /// it after [`MIRROR_CACHE_TTL_SECS`] have elapsed. Returns the cache dir
    /// path that file listings / reads should be served from.
    async fn ensure_mirror_cache(&self, repo: &LoreRepo) -> anyhow::Result<PathBuf> {
        let upstream = match &repo.class {
            RepoClass::Mirror { upstream_url } => upstream_url.clone(),
            RepoClass::Native => anyhow::bail!("channel {} is not a mirror repo", repo.channel_id),
        };
        let cache = repo.working_tree.join(".mirror-cache");
        let root = RepoDir::open(&repo.working_tree)?;
        let cache_dir = match root.child(std::ffi::OsStr::new(".mirror-cache"), false) {
            Ok(dir) => Some(dir),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        let fetched = if let Some(dir) = &cache_dir {
            match dir.open_internal(InternalFile::MirrorFetched) {
                Ok(file) => Some(file.metadata()?.modified()?),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(error.into()),
            }
        } else { None };
        let outdated = self.outdated_mirrors.lock().unwrap().contains(&repo.channel_id);
        let is_fresh = !outdated && fetched.is_some_and(|at| at.elapsed().is_ok_and(|age| age.as_secs() < MIRROR_CACHE_TTL_SECS));
        if !is_fresh {
            if let Err(full) = self.require_room(&cache, 0).await {
                // What was fetched before stays readable on a full disk.
                if fetched.is_some() { return Ok(cache); }
                return Err(full.into());
            }
            // Beside the project, so what was fetched before is there until the new one is whole.
            let coming = self.config.lore_data_dir.join(mirror_coming_name(repo.channel_id));
            let clear = || match std::fs::remove_dir_all(&coming) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            };
            // A stop in the middle leaves it behind.
            clear()?;
            std::fs::create_dir_all(&coming)?;
            let cloned = git_remote::clone_into(&upstream, &coming, self.room_check.get()).await.and_then(|output| {
                anyhow::ensure!(output.status.success(), "git clone of mirror upstream failed: {}", String::from_utf8_lossy(&output.stderr).trim());
                Ok(())
            });
            if let Err(error) = cloned {
                let _ = clear();
                let full = error.downcast_ref::<std::io::Error>().is_some_and(|io| io.kind() == std::io::ErrorKind::StorageFull);
                if let (true, Some(dir), true) = (full, &cache_dir, fetched.is_some()) {
                    tracing::warn!(channel_id = repo.channel_id, "no room for the new copy of a mirror; the older one is shown, and it is tried again in ten minutes");
                    // Not with every reader again: everybody else waits while it comes.
                    self.outdated_mirrors.lock().unwrap().remove(&repo.channel_id);
                    let _ = dir.publish_internal(InternalFile::MirrorFetched, chrono::Utc::now().timestamp().to_string().as_bytes());
                    return Ok(cache);
                }
                return Err(error);
            }
            {
                let new = RepoDir::open(&coming)?;
                new.validate_mirror_cache()?;
                new.publish_internal(InternalFile::MirrorFetched, chrono::Utc::now().timestamp().to_string().as_bytes())?;
            }
            if cache_dir.is_some() {
                drop(cache_dir);
                root.remove_child_tree(std::ffi::OsStr::new(".mirror-cache"))?;
            }
            std::fs::rename(&coming, &cache)?;
            self.outdated_mirrors.lock().unwrap().remove(&repo.channel_id);
            self.etag_cache.forget_repo(repo.channel_id);
            self.ignore_filters.write().unwrap().remove(&repo.channel_id);
            info!(
                channel_id = repo.channel_id,
                upstream = %upstream,
                "Fetched external mirror cache"
            );
        }
        Ok(cache)
    }

    // -- File operations --

    /// List files in the channel's Lore repo using `lore status --scan`.
    pub async fn list_files(
        &self,
        channel_id: i64,
        path_prefix: Option<&str>,
    ) -> anyhow::Result<Vec<LoreFileInfo>> {
        let gate = self.io_gate.clone().lock_owned().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;

        // Mirror repos are read-only pointers: serve listings from the lazily
        // fetched git cache instead of a Lore working tree.
        if repo.read_only() {
            return self.mirror_list_files(&repo, path_prefix, gate).await;
        }

        // `lore status --scan` reports only UNCOMMITTED changes — a committed
        // repo listed as status alone browsed as empty. The working tree is
        // the truth for browsing: walk it, then overlay status labels.
        let output = run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["status", "--scan"],
            self.config.mode
        )
        .await?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        let status_map: std::collections::HashMap<String, String> = stdout
            .lines()
            .filter_map(parse_status_line)
            .collect();

        // Filter out ignored paths (node_modules, target, .env, etc.)
        let filter = self.get_ignore_filter(channel_id, &repo.working_tree);
        let etags = self.etag_cache.clone();
        let prefix = path_prefix.map(str::to_owned);
        tokio::task::spawn_blocking(move || {
            // Held to the end, also when nobody waits for the list any more: a
            // writer in between could change a file while it is hashed.
            let _gate = gate;
            let filter = filter.now();
            let root = RepoDir::open(&repo.working_tree)?;
            let mut found = root.tree_files(&|dir| filter.hides_directory(dir));
            found.retain(|file| {
                prefix.as_deref().is_none_or(|prefix| file.path.starts_with(prefix))
                    && sanitize_repo_path(&file.path).is_ok()
                    && !filter.is_ignored(&file.path)
            });
            found.sort_by(|a, b| a.path.cmp(&b.path));
            let files = describe_files(&etags, channel_id, &root, found, status_map);
            if prefix.is_none() {
                etags.keep_only(channel_id, &files);
            }
            Ok(files)
        })
        .await?
    }

    /// Serve a file listing from a mirror repo's fetch cache
    /// (`git ls-files` on the shallow clone).
    async fn mirror_list_files(
        &self,
        repo: &LoreRepo,
        path_prefix: Option<&str>,
        gate: tokio::sync::OwnedMutexGuard<()>,
    ) -> anyhow::Result<Vec<LoreFileInfo>> {
        let cache = self.ensure_mirror_cache(repo).await?;

        // `-z`: names as they are. Without it git writes "caf\303\251.txt" for
        // café.txt, and such a file was missing from the list.
        let output = Command::new("git")
            .current_dir(&cache)
            .args(["ls-files", "-z"])
            .output()
            .await
                .map_err(|e| spawn_error("git", std::path::Path::new("git"), e))?;
        if !output.status.success() {
            anyhow::bail!(
                "git ls-files failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }

        let filter = self.get_ignore_filter(repo.channel_id, &cache);
        let etags = self.etag_cache.clone();
        let prefix = path_prefix.map(str::to_owned);
        let (channel_id, tree) = (repo.channel_id, repo.working_tree.clone());
        tokio::task::spawn_blocking(move || {
            let _gate = gate;
            let tracked: std::collections::HashSet<&str> =
                output.stdout.split(|byte| *byte == 0).filter_map(|name| std::str::from_utf8(name).ok()).collect();
            let filter = filter.now();
            let root = RepoDir::open(&tree)?.child(std::ffi::OsStr::new(".mirror-cache"), false)?;
            let mut found = root.tree_files(&|dir| dir == ".git" || filter.hides_directory(dir));
            found.retain(|file| {
                tracked.contains(file.path.as_str())
                    && prefix.as_deref().is_none_or(|prefix| file.path.starts_with(prefix))
                    && sanitize_repo_path(&file.path).is_ok()
                    && !filter.is_ignored(&file.path)
            });
            found.sort_by(|a, b| a.path.cmp(&b.path));
            Ok(describe_files(&etags, channel_id, &root, found, HashMap::new()))
        })
        .await?
    }

    /// Current head etag of a single file (None = file does not exist).
    /// Used by the API for If-Match conflict checks on PUT/DELETE.
    pub async fn head_etag(
        &self,
        channel_id: i64,
        repo_path: &str,
    ) -> anyhow::Result<Option<String>> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        // P0 hardening: reject traversal/absolute paths before joining.
        let safe_path = sanitize_repo_path(repo_path)?;
        let root = RepoDir::open(&repo.working_tree)?;
        let root = if repo.read_only() {
            self.ensure_mirror_cache(&repo).await?;
            root.child(std::ffi::OsStr::new(".mirror-cache"), false)?
        } else {
            self.sync_repo(&repo).await?;
            root
        };
        match root.open_file(safe_path.to_str().unwrap()) {
            Ok(file) => Ok(Some(file_etag_open(file).await?)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// Resolve a file inside a mirror repo's fetch cache, cloning it on demand.
    /// Used by the download path to serve mirror file bytes.
    pub async fn mirror_cache_file(
        &self,
        channel_id: i64,
        repo_path: &str,
    ) -> anyhow::Result<std::fs::File> {
        let _io = self.io_gate.lock().await;
        let repo = self.get_repo(channel_id).await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        sanitize_repo_path(repo_path)?;
        self.ensure_mirror_cache(&repo).await?;
        Ok(RepoDir::open(&repo.working_tree)?
            .child(std::ffi::OsStr::new(".mirror-cache"), false)?.open_file(repo_path)?)
    }

    /// Upload a file to the channel's Lore repo.
    ///
    /// Copies the file into the working tree, stages, commits, and pushes.
    /// When the repo has `auto_branch_on_upload` enabled, the stage+commit
    /// happen on a fresh `uploads/{user}-{ts}` review branch and the working
    /// tree is switched back to the mainline branch — the change is pending
    /// review until approved (`approve_review_branch`) or rejected
    /// (`reject_review_branch`).
    pub async fn upload_file(
        &self,
        channel_id: i64,
        local_path: &str,
        repo_path: &str,
        message: &str,
        author_id: i64,
    ) -> anyhow::Result<LoreUploadResult> {
        sanitize_commit_message(message)?;
        let _io = self.io_gate.lock().await;
        let repo = self.resolve_writable_target(channel_id, repo_path).await?;
        let home = if repo.auto_branch_on_upload { Some(self.current_branch_name(&repo).await?) } else { None };
        self.set_aside(&repo, Some(repo_path), home.is_some()).await?;
        let result = self.upload_file_locked(channel_id, local_path, repo_path, message, author_id).await;
        if home.is_none() || self.current_branch_name(&repo).await.ok() == home {
            self.put_back_after(&repo).await;
        }
        result
    }

    /// Body of [`Self::upload_file`]. The caller MUST hold `io_gate` for the
    /// whole call (it is a plain async fn, not a re-entrant lock).
    async fn upload_file_locked(
        &self,
        channel_id: i64,
        local_path: &str,
        repo_path: &str,
        message: &str,
        author_id: i64,
    ) -> anyhow::Result<LoreUploadResult> {
        let message = sanitize_commit_message(message)?;
        let message = message.as_str();
        let repo = self.resolve_writable_target(channel_id, repo_path).await?;

        // Artist-friendly review flow: switch to a fresh per-upload branch
        // BEFORE touching the working tree so the new file lands on the branch,
        // then switch back to the mainline after committing.
        let mut pending_review = false;
        let mut review_branch = None;
        let mainline_branch = if repo.auto_branch_on_upload {
            let mainline = self.current_branch_name(&repo).await?;
            let safe_user = sanitize_username(author_id);
            let branch = format!("uploads/{safe_user}-{}", chrono::Utc::now().timestamp());
            run_lore(
                &self.config.lore_binary_path,
                &repo.working_tree,
                &["branch", "create", &branch],
                self.config.mode
            )
            .await?;
            run_lore(
                &self.config.lore_binary_path,
                &repo.working_tree,
                &["branch", "switch", &branch],
                self.config.mode
            )
            .await?;
            pending_review = true;
            review_branch = Some(branch);
            info!(
                channel_id,
                branch = ?review_branch,
                "Upload routed to review branch (auto_branch_on_upload)"
            );
            Some(mainline)
        } else {
            None
        };

        // Everything between switching to the review branch and switching
        // back runs in one block so that an error cannot return early and
        // leave the shared working tree on the review branch.
        let committed: anyhow::Result<_> = async {
        // Write through held directory descriptors; imported links cannot
        // redirect either directory creation or the final publication.
        let root = RepoDir::open(&repo.working_tree)?;
        root.write_from(repo_path, std::fs::File::open(local_path)?)?;

        // Stage the file
        run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["stage", repo_path],
            self.config.mode
        )
        .await?;

        // Commit
        let commit_output = match run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["commit", message],
            self.config.mode
        )
        .await
        {
            Err(error) if waiting::nothing_changed(&error) => {
                let history = run_lore(&self.config.lore_binary_path, &repo.working_tree, &["history"], self.config.mode).await?;
                let newest = parse_history_output(&String::from_utf8_lossy(&history.stdout)).into_iter().next()
                    .ok_or_else(|| anyhow::anyhow!("a Lore project without a revision"))?;
                let opened = root.open_file(repo_path)?;
                let size = opened.metadata()?.len();
                return Ok((newest, size, file_etag_open(opened).await.ok(), true));
            }
            other => other?,
        };

        // Push (no-op in embedded/offline mode)
        self.push_repo(&repo).await?;


        // Parse revision from commit output
        let stdout = String::from_utf8_lossy(&commit_output.stdout);
        let revision = parse_revision_from_output(&stdout);
        if revision.hash.is_empty() {
            // The CLI exited 0 but reported no revision (nothing committed).
            // Do not report success; the caller restores the mainline branch.
            anyhow::bail!("lore commit reported no revision signature; nothing was committed");
        }

        // Persist this version's bytes so `?revision=` downloads work without
        // relying on unverified lore CLI capabilities.
        cache_revision_content(
            &self.config.lore_data_dir,
            channel_id,
            &revision.hash,
            repo_path,
            &repo.working_tree,
            None,
        )
        .await;
        note_cached_revision(&self.config.lore_data_dir, channel_id, &revision.hash);
        prune_revcache(&self.config.lore_data_dir, channel_id, self.revcache_keep(), &revision.hash);

        // Capture the committed review branch's metadata before restoring
        // mainline, which may contain older bytes or no file at this path.
        let opened = root.open_file(repo_path)?;
        let size = opened.metadata()?.len();
        let etag = file_etag_open(opened).await.ok();
        Ok((revision, size, etag, false))
        }
        .await;

        // Always return to the branch that was current, success or error.
        let restored = match &mainline_branch {
            Some(mainline) => run_lore(
                &self.config.lore_binary_path,
                &repo.working_tree,
                &["branch", "switch", mainline],
                self.config.mode,
            )
            .await
            .map(|_| ()),
            None => Ok(()),
        };
        let (revision, size, etag, unchanged) = match committed {
            Ok(v) => v,
            Err(e) => {
                if let Err(re) = restored {
                    warn!(channel_id, error = %re, "could not restore branch after failed upload");
                }
                return Err(e);
            }
        };
        restored?;
        if unchanged {
            // Nothing to look at: the empty review branch goes again.
            if let Some(branch) = review_branch.take() {
                self.retire_branch(&repo, &branch).await?;
            }
            pending_review = false;
        }

        // Mainline has changed again; no branch-specific etag can be retained
        // under the channel/path cache key.
        self.etag_cache.forget_file(channel_id, repo_path);

        info!(
            channel_id,
            repo_path,
            revision = ?revision.hash,
            "Uploaded file to Lore repo"
        );


        let file_info = LoreFileInfo {
            path: repo_path.to_string(),
            size,
            status: "added".to_string(),
            etag,
        };

        Ok(LoreUploadResult {
            revision,
            file_info,
            pending_review,
            review_branch,
            unchanged,
        })
    }

    /// Promote a file into the repo on a chosen branch, under ONE `io_gate`
    /// hold, and always leave the working tree on the branch that was current
    /// when the call began (including on error).
    ///
    /// * `review_branch: Some(name)` creates `name`, commits there, and leaves
    ///   it pending review.
    /// * `review_branch: None` commits on `branch` (switching to it first when
    ///   it is not already current).
    ///
    /// `repo_path` is repo-relative (no leading `/`).
    pub async fn promote_file(
        &self,
        channel_id: i64,
        local_path: &str,
        repo_path: &str,
        message: &str,
        author_id: i64,
        branch: &str,
        review_branch: Option<&str>,
    ) -> anyhow::Result<LoreUploadResult> {
        // Only the branch that will be used is checked: stage mode never
        // touches `branch`, and a binding may hold an empty one.
        sanitize_revision_arg(review_branch.unwrap_or(branch))?;
        sanitize_commit_message(message)?;
        let _io = self.io_gate.lock().await;
        let repo = self.resolve_writable_target(channel_id, repo_path).await?;
        let original = self.current_branch_name(&repo).await?;
        // A repo with auto_branch_on_upload makes its own review branch for
        // every upload. A second one from here would be left with no commit,
        // so a stage promote stays on the current branch and lets the upload
        // create the one review branch.
        let staged_by_repo = review_branch.is_some() && repo.auto_branch_on_upload;
        let review_branch = if staged_by_repo { None } else { review_branch };
        let elsewhere = repo.auto_branch_on_upload || review_branch.is_some() || branch != original;
        self.set_aside(&repo, Some(repo_path), elsewhere).await?;

        let operation: anyhow::Result<LoreUploadResult> = async {
            let target = if staged_by_repo {
                original.as_str()
            } else {
                review_branch.unwrap_or(branch)
            };
            if let Some(name) = review_branch {
                run_lore(
                    &self.config.lore_binary_path,
                    &repo.working_tree,
                    &["branch", "create", name],
                    self.config.mode,
                )
                .await?;
            }
            if target != original {
                run_lore(
                    &self.config.lore_binary_path,
                    &repo.working_tree,
                    &["branch", "switch", target],
                    self.config.mode,
                )
                .await?;
            }
            let mut result = self
                .upload_file_locked(channel_id, local_path, repo_path, message, author_id)
                .await?;
            // A repo with auto_branch_on_upload already routed the commit to
            // its own review branch; report that one, not ours.
            if let Some(name) = review_branch.filter(|_| !result.unchanged) {
                if !result.pending_review {
                    result.pending_review = true;
                    result.review_branch = Some(name.to_string());
                }
            }
            Ok(result)
        }
        .await;

        let restored = match self.current_branch_name(&repo).await {
            Ok(now) if now == original => Ok(()),
            _ => run_lore(
                &self.config.lore_binary_path,
                &repo.working_tree,
                &["branch", "switch", &original],
                self.config.mode,
            )
            .await
            .map(|_| ()),
        };
        if restored.is_ok() {
            self.put_back_after(&repo).await;
        }
        match operation {
            Ok(result) => {
                restored?;
                if let Some(name) = review_branch.filter(|_| result.unchanged) {
                    self.retire_branch(&repo, name).await?;
                }
                Ok(result)
            }
            Err(e) => {
                if let Err(re) = restored {
                    warn!(channel_id, error = %re, "could not restore branch after failed promote");
                }
                Err(e)
            }
        }
    }

    /// Stage a file WITHOUT committing — the batch-push half of the device
    /// setup flow. A folder's files are staged one by one, then sealed with a
    /// single `snapshot`/commit, so importing N files produces ONE revision
    /// instead of N (GitHub-style "initial commit").
    ///
    /// Deliberately bypasses `auto_branch_on_upload`: staged batches are
    /// sealed by an explicit snapshot on the current branch, not routed
    /// through per-upload review branches.
    pub async fn stage_file(
        &self,
        channel_id: i64,
        local_path: &str,
        repo_path: &str,
    ) -> anyhow::Result<LoreFileInfo> {
        let gate = self.io_gate.clone().lock_owned().await;
        let repo = self.resolve_writable_target(channel_id, repo_path).await?;
        self.settle_set(&repo).await?;

        // Write through held directory descriptors; imported links cannot
        // redirect either directory creation or the final publication.
        let root = RepoDir::open(&repo.working_tree)?;
        root.write_from(repo_path, std::fs::File::open(local_path)?)?;

        // Stage the file (commit happens later, once, via snapshot)
        run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["stage", repo_path],
            self.config.mode
        )
        .await?;

        let opened = root.open_file(repo_path)?;
        let size = opened.metadata()?.len();
        let (etags, path) = (self.etag_cache.clone(), repo_path.to_string());
        let etag = tokio::task::spawn_blocking(move || {
            let _gate = gate;
            etags.of(channel_id, &path, opened)
        })
        .await?;

        info!(
            channel_id,
            repo_path,
            "Staged file in Lore repo (batch push, no commit yet)"
        );

        Ok(LoreFileInfo {
            path: repo_path.to_string(),
            size,
            status: "staged".to_string(),
            etag,
        })
    }

    /// Open authorized repository content through held directory descriptors.
    /// Callers must consume this handle instead of reopening a validated path.
    /// A branch/cache replacement cannot redirect the open handle to a symlink.
    pub async fn open_content_file(
        &self,
        channel_id: i64,
        repo_path: &str,
        revision: Option<&str>,
    ) -> anyhow::Result<std::fs::File> {
        let _io = self.io_gate.lock().await;
        self.open_content_file_locked(channel_id, repo_path, revision).await
    }

    /// Open content for a download without copying it, and return its size and
    /// full SHA-256 ETag.
    ///
    /// What is known: Wabi's own writers (`publish`: temp file + rename) and
    /// the revision cache never edit a file in place, so a handle opened on
    /// one keeps showing the bytes it was opened on. What is NOT known: how
    /// the external `lore` program changes working-tree files on branch
    /// switch, merge and approve (replace or write in place); no sandbox has
    /// the real program (`docs/testing/LORE_REAL_BINARY_CHECKS.md`). So:
    ///
    /// * On a cache miss the size/mtime/inode stamp is taken and the whole
    ///   file is hashed while `io_gate` is still held. Every CLI operation
    ///   holds that gate, so the hash cannot see a half-written file. This
    ///   costs one gate hold per (channel, path, revision) per process; a
    ///   cache hit hashes nothing and releases the gate at once.
    /// * After the gate is released the caller streams through
    ///   [`DownloadContent::range_stream`], which compares the handle's
    ///   stamp before and after every chunk and ends the body with an error
    ///   if the file changed underneath it. A rename-style writer never trips
    ///   that (the old inode is untouched); an in-place writer does, so the
    ///   client sees a broken response and never silently mixed bytes.
    pub async fn open_content_for_download(
        &self,
        channel_id: i64,
        repo_path: &str,
        revision: Option<&str>,
    ) -> anyhow::Result<DownloadContent> {
        let gate = self.io_gate.clone().lock_owned().await;
        let file = self.open_content_file_locked(channel_id, repo_path, revision).await?;
        let stamp = DownloadEtagStamp::of(&file)?;
        let key = (
            channel_id,
            repo_path.to_string(),
            revision.unwrap_or_default().to_string(),
        );
        let cached = self
            .download_etags
            .lock()
            .unwrap()
            .get(&key)
            .filter(|(seen, _)| *seen == stamp)
            .map(|(_, etag)| etag.clone());
        let etag = match cached {
            Some(etag) => {
                drop(gate);
                etag
            }
            None => {
                let mut hashed = file.try_clone()?;
                let expected = stamp.clone();
                #[cfg(test)]
                let hook = self.copy_test_hook.lock().unwrap().take();
                // The blocking worker owns the gate until it stops, even if
                // the awaiting request is cancelled mid-hash.
                let etag = tokio::task::spawn_blocking(move || -> anyhow::Result<String> {
                    use sha2::Digest;
                    use std::io::{Read, Seek};
                    let _gate = gate;
                    #[cfg(test)]
                    if let Some(hook) = hook {
                        let _ = hook.started.send(());
                        hook.resume.recv()?;
                    }
                    hashed.seek(std::io::SeekFrom::Start(0))?;
                    let mut digest = sha2::Sha256::new();
                    let mut buffer = [0u8; 64 * 1024];
                    loop {
                        let count = hashed.read(&mut buffer)?;
                        if count == 0 {
                            break;
                        }
                        digest.update(&buffer[..count]);
                    }
                    if DownloadEtagStamp::of(&hashed)? != expected {
                        anyhow::bail!("file changed while it was being hashed");
                    }
                    Ok(hex::encode(digest.finalize()))
                })
                .await
                .map_err(|_| anyhow::anyhow!("download hash worker stopped"))??;
                self.download_etag_hashes.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let mut cache = self.download_etags.lock().unwrap();
                if cache.len() >= DOWNLOAD_ETAG_CACHE_MAX {
                    cache.clear();
                }
                cache.insert(key, (stamp.clone(), etag.clone()));
                etag
            }
        };
        Ok(DownloadContent { size: stamp.size, file: Arc::new(file), etag, stamp })
    }

    /// How many full-content hashes downloads have computed (a cache hit does
    /// not count). Lets tests prove an ETag is not recomputed per request.
    pub fn download_etag_hash_count(&self) -> usize {
        self.download_etag_hashes.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Copy repository content into a caller-owned private regular file.
    /// The blocking worker owns the tree gate until it actually stops, even
    /// if the awaiting HTTP request is cancelled during a filesystem read.
    pub async fn copy_content_to(
        &self,
        channel_id: i64,
        repo_path: &str,
        revision: Option<&str>,
        mut output: std::fs::File,
    ) -> anyhow::Result<u64> {
        use std::sync::atomic::{AtomicBool, Ordering};
        struct CancelOnDrop(Arc<AtomicBool>);
        impl Drop for CancelOnDrop {
            fn drop(&mut self) { self.0.store(true, Ordering::Release); }
        }
        let gate = self.io_gate.clone().lock_owned().await;
        let mut source = self.open_content_file_locked(channel_id, repo_path, revision).await?;
        let cancelled = Arc::new(AtomicBool::new(false));
        let _cancel = CancelOnDrop(cancelled.clone());
        #[cfg(test)]
        let hook = self.copy_test_hook.lock().unwrap().take();
        tokio::task::spawn_blocking(move || -> anyhow::Result<u64> {
            use std::io::{Read, Seek, Write};
            let _gate = gate;
            #[cfg(test)]
            if let Some(hook) = hook {
                let _ = hook.started.send(());
                hook.resume.recv()?;
            }
            if cancelled.load(Ordering::Acquire) { anyhow::bail!("download cancelled"); }
            if !output.metadata()?.is_file() { anyhow::bail!("download output must be a regular file"); }
            output.set_len(0)?;
            output.seek(std::io::SeekFrom::Start(0))?;
            let mut bytes = 0u64;
            let mut buffer = [0u8; 64 * 1024];
            loop {
                if cancelled.load(Ordering::Acquire) { anyhow::bail!("download cancelled"); }
                let count = source.read(&mut buffer)?;
                if count == 0 { break; }
                if cancelled.load(Ordering::Acquire) { anyhow::bail!("download cancelled"); }
                output.write_all(&buffer[..count])?;
                bytes += count as u64;
            }
            output.flush()?;
            output.seek(std::io::SeekFrom::Start(0))?;
            Ok(bytes)
        }).await.map_err(|_| anyhow::anyhow!("download worker stopped"))?
    }

    // The caller holds io_gate through all tree selection and file opens.
    async fn open_content_file_locked(
        &self,
        channel_id: i64,
        repo_path: &str,
        revision: Option<&str>,
    ) -> anyhow::Result<std::fs::File> {
        let repo = self.get_repo(channel_id).await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        let safe_path = sanitize_repo_path(repo_path)?;
        if let Some(revision) = revision.filter(|r| !r.is_empty()) {
            let revision = sanitize_revision_arg(revision)?;
            if repo.read_only() {
                anyhow::bail!("revision pinning is not supported for read-only mirror repos");
            }
            rev_cache_path(&self.config.lore_data_dir, channel_id, &revision, &safe_path)?;
            return Ok(RepoDir::open(&self.config.lore_data_dir)?
                .child(std::ffi::OsStr::new(&format!("{channel_id}.revcache")), false)?
                .child(std::ffi::OsStr::new(&revision), false)?.open_file(repo_path)?);
        }
        let root = RepoDir::open(&repo.working_tree)?;
        if repo.read_only() {
            self.ensure_mirror_cache(&repo).await?;
            return Ok(root.child(std::ffi::OsStr::new(".mirror-cache"), false)?.open_file(repo_path)?);
        }
        // Even embedded sync is a no-op; never let an unsafe native tree
        // reach CLI operations before opening the requested content.
        root.validate_cli_tree()?;
        self.sync_repo(&repo).await?;
        Ok(root.open_file(repo_path)?)
    }

    /// Copy a stable download snapshot, preserving revision/mirror rules.
    pub async fn download_file(
        &self,
        channel_id: i64,
        repo_path: &str,
        output_path: &str,
        revision: Option<&str>,
    ) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        let source = self.open_content_file_locked(channel_id, repo_path, revision).await?;
        let output = std::path::Path::new(output_path);
        let parent = output.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(std::path::Path::new("."));
        let name = output.file_name().and_then(|n| n.to_str()).ok_or_else(|| anyhow::anyhow!("invalid output name"))?;
        RepoDir::open(parent)?.write_from(name, source)?;
        debug!(repo_path, output_path, "Downloaded confined Lore content");
        Ok(())
    }

    /// Get file content as string.
    pub async fn get_file_content(
        &self,
        channel_id: i64,
        repo_path: &str,
    ) -> anyhow::Result<String> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;

        sanitize_repo_path(repo_path)?;
        let root = RepoDir::open(&repo.working_tree)?;
        let root = if repo.read_only() {
            self.ensure_mirror_cache(&repo).await?;
            root.child(std::ffi::OsStr::new(".mirror-cache"), false)?
        } else { root };
        Ok(String::from_utf8(root.read(repo_path)?)?)
    }

    /// Get file history using `lore history`.
    /// Accepts a path filter string (empty = all history).
    pub async fn file_history(
        &self,
        channel_id: i64,
        path_filter: &str,
    ) -> anyhow::Result<Vec<LoreRevision>> {
        let _io = self.io_gate.lock().await;
        if !path_filter.is_empty() { sanitize_repo_path(path_filter)?; }
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;

        // Mirror repos: history comes from `git log` on the shallow fetch
        // cache, with native git path filtering. Note the shallow clone only
        // carries the tip commit.
        if repo.read_only() {
            return self.mirror_history(&repo, path_filter).await;
        }

        let output = run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["history"],
            self.config.mode
        )
        .await?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        let revisions = parse_history_output(&stdout);

        // `lore history` has no per-path mode, so a path filter cannot be
        // applied here honestly — the API layer filters via WabiDB commit
        // records (which carry file paths) for native repos. Unfiltered
        // callers get the whole-repo history.
        Ok(revisions)
    }

    /// Serve revision history from a mirror repo's fetch cache via
    /// `git log` (shallow clone → tip commit only). Git filters by path
    /// natively, so the path filter is honored exactly.
    async fn mirror_history(
        &self,
        repo: &LoreRepo,
        path_filter: &str,
    ) -> anyhow::Result<Vec<LoreRevision>> {
        let cache = self.ensure_mirror_cache(repo).await?;

        let mut args = vec![
            "log".to_string(),
            "--pretty=format:%H%n%an%n%at%n%s".to_string(),
        ];
        if !path_filter.is_empty() {
            args.push("--".to_string());
            args.push(path_filter.to_string());
        }
        let output = Command::new("git")
            .current_dir(&cache)
            .args(&args)
            .output()
            .await
                .map_err(|e| spawn_error("git", std::path::Path::new("git"), e))?;
        if !output.status.success() {
            anyhow::bail!(
                "git log failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let total = stdout.lines().count() as u64;
        let mut revisions = Vec::new();
        let mut lines = stdout.lines();
        let mut number = total;
        while let (Some(hash), Some(author), Some(ts), Some(subject)) =
            (lines.next(), lines.next(), lines.next(), lines.next())
        {
            revisions.push(LoreRevision {
                hash: hash.to_string(),
                revision_number: number,
                message: subject.to_string(),
                author: Some(author.to_string()),
                timestamp: ts.to_string(),
                parent: None,
            });
            number = number.saturating_sub(1);
        }
        Ok(revisions)
    }

    // -- Branch operations --

    /// Create a branch using `lore branch create <name>`.
    pub async fn create_branch(
        &self,
        channel_id: i64,
        branch_name: &str,
        _base_revision: Option<&str>,
    ) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        sanitize_revision_arg(branch_name)?;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;

        // The program goes to the branch it makes. The project stays where everybody works.
        self.on_another_branch(&repo, async {
            run_lore(
                &self.config.lore_binary_path,
                &repo.working_tree,
                &["branch", "create", branch_name],
                self.config.mode
            )
            .await
        })
        .await?;

        info!(branch_name, "Created branch in Lore repo");
        Ok(())
    }

    /// List branches using `lore branch list`.
    pub async fn list_branches(&self, channel_id: i64) -> anyhow::Result<Vec<LoreBranch>> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;

        let output = run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["branch", "list"],
            self.config.mode
        )
        .await?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        let branches: Vec<LoreBranch> = stdout
            .lines()
            .filter(|l| !l.is_empty())
            .map(|line| {
                let is_current = line.starts_with('*');
                let name = line.trim_start_matches('*').trim().to_string();
                LoreBranch {
                    name,
                    revision_hash: String::new(), // Would need additional parsing
                    is_current,
                }
            })
            .collect();

        Ok(branches)
    }

    /// Switch branch. Lore uses `lore branch switch <name>` or similar.
    pub async fn switch_branch(
        &self,
        channel_id: i64,
        branch_name: &str,
    ) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        sanitize_revision_arg(branch_name)?;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;

        run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["branch", "switch", branch_name],
            self.config.mode
        )
        .await?;

        info!(branch_name, "Switched branch in Lore repo");
        Ok(())
    }

    /// Merge a branch into the current branch using `lore branch merge`.
    ///
    /// The current branch is captured first; `lore branch merge <src>` merges
    /// the source into the currently checked-out branch, so we refuse when the
    /// requested branch IS the current one (nothing to merge into itself) and
    /// push the merged result afterwards.
    pub async fn merge_branch(
        &self,
        channel_id: i64,
        branch_name: &str,
    ) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        sanitize_revision_arg(branch_name)?;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;
        self.settle_set(&repo).await?;

        let current = self.current_branch_name(&repo).await?;
        if current == branch_name {
            anyhow::bail!(
                "branch '{branch_name}' is already checked out; merge a different branch into it"
            );
        }

        // Merge the source branch into the current branch.
        run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["branch", "merge", branch_name],
            self.config.mode
        )
        .await?;

        // Sync + publish the merged result (no-ops in embedded mode).
        self.sync_repo(&repo).await?;
        self.push_repo(&repo).await?;

        info!(
            from = branch_name,
            into = current,
            "Merged branch in Lore repo"
        );
        Ok(())
    }

    /// Name of the branch currently checked out in the repo's working tree.
    async fn current_branch_name(&self, repo: &LoreRepo) -> anyhow::Result<String> {
        let output = run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["branch", "list"],
            self.config.mode
        )
        .await?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let line = line.trim();
            if line.starts_with('*') {
                let name = line.trim_start_matches('*').trim();
                if !name.is_empty() {
                    return Ok(name.to_string());
                }
            }
        }
        // Fallback: first non-empty line is treated as current in
        // single-branch repos.
        for line in stdout.lines() {
            let name = line.trim();
            if !name.is_empty() {
                return Ok(name.to_string());
            }
        }
        anyhow::bail!(
            "could not determine current branch in repo {}",
            repo.channel_id
        )
    }

    /// Retire a branch after its work has landed (approve) or been rejected.
    ///
    /// Lore has no destructive `branch delete`; `lore branch archive` is the
    /// native way to take a branch out of active use (it stops showing in
    /// `lore branch list` unless `--archived` is passed). If the branch is
    /// currently checked out, switch to another branch first.
    async fn retire_branch(&self, repo: &LoreRepo, branch_name: &str) -> anyhow::Result<()> {
        let current = self.current_branch_name(repo).await?;
        if current == branch_name {
            let output = run_lore(
                &self.config.lore_binary_path,
                &repo.working_tree,
                &["branch", "list"],
                self.config.mode
            )
            .await?;
            let stdout = String::from_utf8_lossy(&output.stdout);
            let other = stdout
                .lines()
                .map(|l| l.trim().trim_start_matches('*').trim().to_string())
                .find(|n| !n.is_empty() && *n != branch_name);
            if let Some(other) = other {
                run_lore(
                    &self.config.lore_binary_path,
                    &repo.working_tree,
                    &["branch", "switch", &other],
                    self.config.mode
                )
                .await?;
            } else {
                anyhow::bail!("cannot retire branch '{branch_name}': it is the only branch");
            }
        }
        run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["branch", "archive", branch_name],
            self.config.mode
        )
        .await?;
        Ok(())
    }

    /// Approve a review branch: merge it into the repo's mainline (current)
    /// branch, then retire it. Returns the tip revision of the review branch.
    pub async fn approve_review_branch(
        &self,
        channel_id: i64,
        branch_name: &str,
    ) -> anyhow::Result<LoreRevision> {
        let _io = self.io_gate.lock().await;
        sanitize_revision_arg(branch_name)?;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;

        // The review branch's tip revision, to report.
        let history_out = self
            .on_another_branch(&repo, async {
                run_lore(&self.config.lore_binary_path, &repo.working_tree, &["branch", "switch", branch_name], self.config.mode).await?;
                run_lore(&self.config.lore_binary_path, &repo.working_tree, &["history"], self.config.mode).await
            })
            .await?;
        let revision = parse_history_output(&String::from_utf8_lossy(&history_out.stdout))
            .into_iter()
            .next()
            .unwrap_or_else(|| LoreRevision {
                hash: String::new(),
                revision_number: 0,
                message: format!("Approved {branch_name}"),
                author: None,
                timestamp: String::new(),
                parent: None,
            });

        // Back on the mainline, merge the review branch into it.
        self.set_aside(&repo, None, false).await?;
        let merged = run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["branch", "merge", branch_name],
            self.config.mode
        )
        .await;
        self.put_back_after(&repo).await;
        merged?;

        // Retire the review branch.
        self.retire_branch(&repo, branch_name).await?;

        info!(channel_id, branch = branch_name, "Approved and merged review branch");
        Ok(revision)
    }

    /// Reject a review branch: retire it without merging into the mainline.
    pub async fn reject_review_branch(
        &self,
        channel_id: i64,
        branch_name: &str,
    ) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        sanitize_revision_arg(branch_name)?;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;

        self.settle_set(&repo).await?;
        self.retire_branch(&repo, branch_name).await?;

        info!(channel_id, branch = branch_name, "Rejected review branch (retired)");
        Ok(())
    }

    /// Toggle the auto-branch review flow for a repo.
    pub async fn set_auto_branch_on_upload(
        &self,
        channel_id: i64,
        enabled: bool,
    ) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        let snapshot = {
            let mut repos = self.repos.write().await;
            let repo = repos.get_mut(&channel_id).ok_or_else(|| {
                anyhow::anyhow!("No Lore repo for channel {channel_id}")
            })?;
            repo.auto_branch_on_upload = enabled;
            repo.clone()
        };
        self.save_repo_state(&snapshot).await?;
        info!(channel_id, enabled, "Updated auto_branch_on_upload");
        Ok(())
    }

    /// How large the files are that the next commit takes.
    pub async fn staged_bytes(&self, channel_id: i64) -> anyhow::Result<u64> {
        let _io = self.io_gate.lock().await;
        let repo = self.get_repo(channel_id).await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;
        let root = RepoDir::open(&repo.working_tree)?;
        // One that was taken away is not there.
        Ok(waiting::staged_files(&self.status_text(&repo).await?).iter()
            .filter_map(|path| root.open_file(path).ok()?.metadata().ok())
            .map(|file| file.len())
            .sum())
    }

    /// Commit all staged changes with a message.
    pub async fn commit_staged(
        &self,
        channel_id: i64,
        message: &str,
        _author_id: i64,
    ) -> anyhow::Result<LoreRevision> {
        let message = sanitize_commit_message(message)?;
        let message = message.as_str();
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;
        self.settle_set(&repo).await?;

        let commit_output = run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["commit", message],
            self.config.mode
        )
        .await?;

        // Push (no-op in embedded/offline mode)
        self.push_repo(&repo).await?;

        let stdout = String::from_utf8_lossy(&commit_output.stdout);
        let revision = parse_revision_from_output(&stdout);
        if revision.hash.is_empty() {
            anyhow::bail!("lore commit reported no revision signature; nothing was committed");
        }
        // A batch snapshot seals files that stage_file did not cache. Keep
        // the I/O gate through publication so a branch switch cannot substitute
        // another revision's bytes while the snapshot is being copied.
        let previous = list_cached_revisions(&self.config.lore_data_dir, channel_id)
            .into_iter()
            .map(|r| r.to_string_lossy().into_owned())
            .find(|r| *r != revision.hash);
        for path in walk_working_tree_files(&repo.working_tree).await {
            if sanitize_repo_path(&path).is_ok() {
                cache_revision_content(&self.config.lore_data_dir, channel_id,
                    &revision.hash, &path, &repo.working_tree, previous.as_deref()).await;
            }
        }
        note_cached_revision(&self.config.lore_data_dir, channel_id, &revision.hash);
        prune_revcache(&self.config.lore_data_dir, channel_id, self.revcache_keep(), &revision.hash);


        info!(channel_id, message, "Committed staged changes");
        Ok(revision)
    }

    /// Delete a file from the Lore repo.
    pub async fn delete_file(
        &self,
        channel_id: i64,
        repo_path: &str,
        message: &str,
    ) -> anyhow::Result<LoreRevision> {
        let message = sanitize_commit_message(message)?;
        let message = message.as_str();
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;

        // P0 hardening: reject traversal/absolute paths before any filesystem
        // or lore CLI touch.
        let safe_path = sanitize_repo_path(repo_path)?;

        self.set_aside(&repo, Some(repo_path), false).await?;
        let deleted = self.delete_file_locked(&repo, repo_path, safe_path.to_str().unwrap(), message).await;
        self.put_back_after(&repo).await;
        let revision = deleted?;

        info!(channel_id, repo_path, revision = %revision.hash, "Deleted file from Lore repo");
        Ok(revision)
    }

    async fn delete_file_locked(&self, repo: &LoreRepo, repo_path: &str, safe_path: &str, message: &str) -> anyhow::Result<LoreRevision> {
        let root = RepoDir::open(&repo.working_tree)?;
        match root.remove_file(safe_path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }

        // Stage the deletion
        run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["stage", repo_path],
            self.config.mode
        )
        .await?;

        // Commit
        let output = run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["commit", message],
            self.config.mode
        )
        .await?;

        // Push (no-op in embedded/offline mode)
        self.push_repo(repo).await?;

        let revision = parse_revision_from_output(&String::from_utf8_lossy(&output.stdout));
        anyhow::ensure!(!revision.hash.is_empty(), "lore commit reported no revision signature; nothing was committed");
        Ok(revision)
    }

    /// Get file-level history (alias for file_history with a specific path).
    pub async fn file_level_history(
        &self,
        channel_id: i64,
        repo_path: &str,
    ) -> anyhow::Result<Vec<LoreRevision>> {
        sanitize_repo_path(repo_path)?;
        self.file_history(channel_id, repo_path).await
    }

    /// Get diff between two revisions of a file.
    /// Returns unified diff as a string.
    pub async fn file_diff(
        &self,
        channel_id: i64,
        repo_path: &str,
        from: &str,
        to: &str,
    ) -> anyhow::Result<String> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;

        // P0 hardening: all three arguments reach the lore/git command line.
        sanitize_repo_path(repo_path)?;
        sanitize_revision_arg(from)?;
        sanitize_revision_arg(to)?;

        // Mirror repos: both revisions are git objects in the fetch cache, so
        // diff with git directly.
        if repo.read_only() {
            let cache = self.ensure_mirror_cache(&repo).await?;
            let output = Command::new("git")
                .current_dir(&cache)
                .args(["diff", from, to, "--", repo_path])
                .output()
                .await
                .map_err(|e| spawn_error("git", std::path::Path::new("git"), e))?;
            if !output.status.success() {
                anyhow::bail!(
                    "git diff failed: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }
            return Ok(String::from_utf8_lossy(&output.stdout).to_string());
        }

        // Bare revisions would be taken for file names: no difference, and no error.
        let output = run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["diff", "--source", from, "--target", to, repo_path],
            self.config.mode
        )
        .await?;
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }

    /// Health check — run `<lore_binary_path> --version` in every mode, and in
    /// sidecar/remote modes also check the configured lore server is reachable
    /// (TCP connect with a short timeout). Embedded mode has no server to ping,
    /// but it still needs the binary: every request shells out to it.
    pub async fn health_check(&self) -> anyhow::Result<()> {
        let path = &self.config.lore_binary_path;
        let output = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            Command::new(path).arg("--version").kill_on_drop(true).output(),
        )
        .await
        .map_err(|_| {
            anyhow::anyhow!("Lore CLI '{}' did not answer --version within 10s", path.display())
        })?
        .map_err(|e| spawn_error("lore", path, e))?;
        if !output.status.success() {
            anyhow::bail!(
                "Lore CLI '{}' failed --version: {}",
                path.display(),
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
        if matches!(self.config.mode, LoreMode::Embedded) {
            return Ok(());
        }

        // Verify the configured lore server is reachable — a present CLI with
        // a dead server would otherwise report healthy.
        let server = self
            .config
            .lore_server_url
            .trim_start_matches("lore://")
            .trim_end_matches('/')
            .to_string();
        let (host, port) = server.rsplit_once(':').ok_or_else(|| {
            anyhow::anyhow!("invalid lore server url '{}'", self.config.lore_server_url)
        })?;
        let port: u16 = port.parse().map_err(|_| {
            anyhow::anyhow!("invalid lore server port in '{}'", self.config.lore_server_url)
        })?;
        let connect = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            tokio::net::TcpStream::connect((host, port)),
        )
        .await
        .map_err(|_| anyhow::anyhow!("lore server {host}:{port} unreachable (timeout)"))?
        .map_err(|e| anyhow::anyhow!("lore server {host}:{port} unreachable: {e}"))?;
        drop(connect);

        Ok(())
    }

    // -- Lock operations --

    /// Lock a file using `lore lock <path>`.
    pub async fn lock_file(
        &self,
        channel_id: i64,
        repo_path: &str,
        user_id: i64,
    ) -> anyhow::Result<LoreFileLock> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;
        sanitize_repo_path(repo_path)?;

        let locked_at = chrono::Utc::now().to_rfc3339();

        // Embedded mode has no server to hold lock state — degrade to a local
        // record rather than erroring.
        if matches!(self.config.mode, LoreMode::Embedded) {
            info!(repo_path, "offline repo: file lock degraded (no server)");
            return Ok(LoreFileLock {
                path: repo_path.to_string(),
                locked_by: Some(user_id.to_string()),
                locked_at: Some(locked_at),
            });
        }

        let output = run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["lock", repo_path],
            self.config.mode
        )
        .await?;

        info!(repo_path, "Locked file in Lore repo");

        // Prefer the owner the lore server reports ("locked by <name>"),
        // falling back to the requesting user's id — Wabi knows who asked.
        let stdout = String::from_utf8_lossy(&output.stdout);
        let server_reported = stdout.lines().find_map(|l| {
            let l = l.trim();
            l.to_ascii_lowercase()
                .starts_with("locked by")
                .then(|| l.split_once(':').map(|(_, name)| name.trim().to_string()))
                .flatten()
        });

        Ok(LoreFileLock {
            path: repo_path.to_string(),
            locked_by: Some(server_reported.unwrap_or_else(|| user_id.to_string())),
            locked_at: Some(locked_at),
        })
    }

    /// Unlock a file.
    pub async fn unlock_file(
        &self,
        channel_id: i64,
        repo_path: &str,
    ) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;
        sanitize_repo_path(repo_path)?;

        // Embedded mode has no server — no-op.
        if matches!(self.config.mode, LoreMode::Embedded) {
            info!(repo_path, "offline repo: file unlock no-op (no server)");
            return Ok(());
        }

        run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["lock", "--unlock", repo_path],
            self.config.mode
        )
        .await?;

        info!(repo_path, "Unlocked file in Lore repo");
        Ok(())
    }

    // -- Sync operations --

    /// Sync the working tree with the remote.
    pub async fn sync(&self, channel_id: i64) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.sync_repo(&repo).await
    }

    /// Push the current branch's commits to the remote.
    pub async fn push(&self, channel_id: i64) -> anyhow::Result<()> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.push_repo(&repo).await
    }

    /// Internal sync with the embedded/offline no-op handled here.
    async fn sync_repo(&self, repo: &LoreRepo) -> anyhow::Result<()> {
        // Mirror repos are pointers to git; sync is meaningless (reads lazily
        // re-fetch the git cache).
        if repo.read_only() {
            return Ok(());
        }
        if matches!(self.config.mode, LoreMode::Embedded) {
            info!("offline repo: sync skipped");
            return Ok(());
        }
        run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["sync"],
            self.config.mode
        )
        .await?;
        Ok(())
    }

    /// Internal push with the embedded/offline no-op handled here.
    async fn push_repo(&self, repo: &LoreRepo) -> anyhow::Result<()> {
        self.ensure_writable(repo)?;
        if matches!(self.config.mode, LoreMode::Embedded) {
            info!("offline repo: sync skipped");
            return Ok(());
        }
        run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["push"],
            self.config.mode
        )
        .await?;
        Ok(())
    }

    /// Get repo status.
    pub async fn status(&self, channel_id: i64) -> anyhow::Result<String> {
        let _io = self.io_gate.lock().await;
        let repo = self
            .get_repo(channel_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;

        // Mirror repos: report from the git fetch cache — status is a read.
        if repo.read_only() {
            let cache = self.ensure_mirror_cache(&repo).await?;
            let output = Command::new("git")
                .current_dir(&cache)
                .args(["status", "--short"])
                .output()
                .await
                .map_err(|e| spawn_error("git", std::path::Path::new("git"), e))?;
            if !output.status.success() {
                anyhow::bail!(
                    "git status failed: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }
            return Ok(format!(
                "read-only mirror (upstream snapshot)\n{}",
                String::from_utf8_lossy(&output.stdout)
            ));
        }

        let output = run_lore(
            &self.config.lore_binary_path,
            &repo.working_tree,
            &["status", "--scan"],
            self.config.mode
        )
        .await?;

        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }

    /// Get the Lore server URL for external tool integration.
    pub fn lore_server_url(&self) -> &str {
        &self.config.lore_server_url
    }

    /// Get the repo URL for a channel.
    pub async fn repo_url(&self, channel_id: i64) -> Option<String> {
        let repo = self.get_repo(channel_id).await?;
        Some(format!("{}/{}", repo.lore_server_url, repo.repo_name))
    }

    /// Import a git repository's files into a new native Lore repo.
    ///
    /// This is a files-only migration: `git clone --depth 1` → strip `.git` →
    /// `lore repository create` in place → seed ignore files → stage all →
    /// commit "Initial import from <url>" → move into the channel working
    /// tree. History stays at the source; the caller should register a mirror
    /// alongside if history browsing is desired.
    ///
    /// The returned [`LoreImportError`] lets the API map clone failures to 502
    /// and "repo already exists" to 409.
    ///
    /// `may_adopt` decides, under the I/O gate, whether this caller may take
    /// over the registration found there. A create queued on the gate can
    /// register a repo after the caller's own pre-check saw none, so the
    /// decision must be made against what is registered at adoption time.
    /// `Err(reason)` refuses with [`LoreImportError::Forbidden`].
    pub async fn import_from_git<F, Fut>(
        &self,
        channel_id: i64,
        created_by: i64,
        name: &str,
        upstream_url: &str,
        may_adopt: F,
    ) -> Result<LoreRepo, LoreImportError>
    where
        F: FnOnce(LoreRepo) -> Fut,
        Fut: std::future::Future<Output = std::result::Result<(), String>>,
    {
        git_remote::validate_source_target(upstream_url).map_err(|e| {
            LoreImportError::Other(LoreError::InvalidImportUrl(e.to_string()).into())
        })?;
        let tmp_dir = std::env::temp_dir().join(format!(
            "wabi-lore-import-{}",
            uuid::Uuid::new_v4()
        ));
        self.import_files(channel_id, created_by, name, upstream_url, &tmp_dir, may_adopt, COPIES, async {
            // 1. Clone upstream into a temp dir.
            self.require_room(&self.config.lore_data_dir, 0).await?;
            let cloned = git_remote::clone_into(upstream_url, &tmp_dir, self.room_check.get()).await.map_err(LoreImportError::from)?;
            if !cloned.status.success() {
                return Err(LoreImportError::CloneFailed(String::from_utf8_lossy(&cloned.stderr).trim().to_string()));
            }
            Ok(())
        }).await
    }

    /// The part every import shares: `fill` puts the files into the new folder
    /// `tmp_dir`, and they become the channel's Lore project. Nothing stays in
    /// `tmp_dir` when it fails.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn import_files<F, Fut>(
        &self,
        channel_id: i64,
        created_by: i64,
        name: &str,
        source: &str,
        tmp_dir: &std::path::Path,
        may_adopt: F,
        // How many copies still come into Lore's folder once `fill` is done.
        copies: u64,
        fill: impl std::future::Future<Output = Result<(), LoreImportError>>,
    ) -> Result<LoreRepo, LoreImportError>
    where
        F: FnOnce(LoreRepo) -> Fut,
        Fut: std::future::Future<Output = std::result::Result<(), String>>,
    {
        let _io = self.io_gate.lock().await;
        if let Some(existing) = self.get_repo(channel_id).await {
            // Ask the caller's rule against the registration found here,
            // under the gate, before any clone (owner's answer 35).
            if let Err(reason) = may_adopt(existing.clone()).await {
                return Err(LoreImportError::Forbidden(reason));
            }
            // Adopt EMPTY repos — with auto-create on, every new lore channel
            // gets a repo the moment it exists, and "create project channel →
            // import my existing code" must work, not 409. The move-into-place
            // step below replaces the pristine tree and the registration.
            // Anything with real content (or a read-only mirror) stays a hard
            // RepoExists.
            if existing.read_only()
                || RepoDir::open(&existing.working_tree).and_then(|dir| dir.validate_cli_tree()).is_err()
                || !working_tree_is_pristine(&existing.working_tree).await
            {
                return Err(LoreImportError::RepoExists);
            }
            info!(
                channel_id,
                "Adopting empty Lore repo registration for git import"
            );
        } else if dir_is_non_empty(&self.config.lore_data_dir.join(channel_id.to_string())).await {
            // No live registration, but files are on disk (detached tree, or
            // one skipped at boot). Never delete it to make room.
            return Err(LoreImportError::TreeExists);
        }

        tokio::fs::create_dir_all(tmp_dir).await.map_err(LoreImportError::from)?;
        let imported = async {
            fill.await?;
            let bytes: u64 = RepoDir::open(tmp_dir)?.tree_files(&|dir| dir == ".git").iter().map(|file| file.size).sum();
            self.require_room(&self.config.lore_data_dir, bytes.saturating_mul(copies)).await?;
            self.adopt_files(channel_id, created_by, name, source, tmp_dir.to_path_buf()).await
        }.await;
        if imported.is_err() {
            let _ = tokio::fs::remove_dir_all(tmp_dir).await;
        }
        imported
    }

    async fn adopt_files(
        &self,
        channel_id: i64,
        created_by: i64,
        name: &str,
        upstream_url: &str,
        tmp_dir: PathBuf,
    ) -> Result<LoreRepo, LoreImportError> {
        // Imported trees cannot supply Lore/Wabi furniture or links. This
        // must precede every CLI/sidecar write, not just the final publication.
        if let Err(error) = RepoDir::open(&tmp_dir).and_then(|dir| dir.validate_import()) {
            return Err(LoreImportError::Other(error.into()));
        }

        // 2. Strip the git metadata so the dir becomes a plain lore working tree.
        let git_dir = tmp_dir.join(".git");
        if git_dir.exists() {
            tokio::fs::remove_dir_all(&git_dir)
                .await
                .map_err(LoreImportError::from)?;
        }

        let repo_url = format!("{}/{}", self.config.lore_server_url, name);

        // 3. `lore repository create lore://host/name` inside the cloned dir.
        run_lore(
            &self.config.lore_binary_path,
            &tmp_dir,
            &["repository", "create", &repo_url],
            self.config.mode
        )
        .await
        .map_err(LoreImportError::from)?;

        // 4. Seed `.wabiignore` / `.loreignore` (no-op if already present).
        let scratch = LoreRepo {
            id: LoreRepoId::new(),
            channel_id,
            lore_server_url: self.config.lore_server_url.clone(),
            repo_name: name.to_string(),
            working_tree: tmp_dir.clone(),
            created_by,
            created_at: chrono::Utc::now(),
            class: RepoClass::Native,
            auto_branch_on_upload: false,
            imported_from: Some(upstream_url.to_string()),
        };
        self.seed_ignore_files(&scratch)
            .await
            .map_err(LoreImportError::from)?;

        // 5. Stage everything and create the initial import commit.
        run_lore(
            &self.config.lore_binary_path,
            &tmp_dir,
            // Without `--scan` the program stages only what it was told of before: nothing.
            &["stage", "--scan", "."],
            self.config.mode
        )
        .await
        .map_err(LoreImportError::from)?;
        let msg = format!("Initial import from {}", upstream_url);
        run_lore(
            &self.config.lore_binary_path,
            &tmp_dir,
            &["commit", &msg],
            self.config.mode
        )
        .await
        .map_err(LoreImportError::from)?;

        // 6. Move into place as the channel's working tree. Prefer rename
        // (same filesystem); fall back to a recursive copy for /tmp → data dir.
        let working_tree = self.config.lore_data_dir.join(channel_id.to_string());
        if working_tree.exists() {
            // Only a pristine tree adopted above may be replaced; re-check
            // here in case something wrote files during the clone.
            if !working_tree_is_pristine(&working_tree).await {
                return Err(LoreImportError::TreeExists);
            }
            tokio::fs::remove_dir_all(&working_tree)
                .await
                .map_err(LoreImportError::from)?;
        }
        if let Some(parent) = working_tree.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(LoreImportError::from)?;
        }
        if let Err(e) = tokio::fs::rename(&tmp_dir, &working_tree).await {
            tracing::debug!(
                error = %e,
                "import: rename across filesystems, falling back to copy"
            );
            tokio::fs::create_dir_all(&working_tree)
                .await
                .map_err(LoreImportError::from)?;
            let copy = Command::new("cp")
                .arg("-a")
                .arg(format!("{}/.", tmp_dir.display()))
                .arg(&working_tree)
                .output()
                .await
                .map_err(LoreImportError::from)?;
            if !copy.status.success() {
                let stderr = String::from_utf8_lossy(&copy.stderr);
                let _ = tokio::fs::remove_dir_all(&working_tree).await;
                return Err(LoreImportError::Other(anyhow::anyhow!(
                    "failed to move imported repo into place: {}",
                    stderr.trim()
                )));
            }
            let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
        }

        let repo = LoreRepo {
            id: LoreRepoId::new(),
            channel_id,
            lore_server_url: self.config.lore_server_url.clone(),
            repo_name: name.to_string(),
            working_tree,
            created_by,
            created_at: chrono::Utc::now(),
            class: RepoClass::Native,
            auto_branch_on_upload: false,
            imported_from: Some(upstream_url.to_string()),
        };
        self.save_repo_state(&repo).await.map_err(LoreImportError::from)?;
        self.repos.write().await.insert(channel_id, repo.clone());

        info!(
            channel_id,
            upstream_url,
            name,
            "Imported git repo (files only) into Lore"
        );

        Ok(repo)
    }
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

/// Derive a review-branch username component from the uploader's numeric id,
/// sanitized to `[a-z0-9-]` (lore branch names are free-form, but this keeps
/// them URL/path-safe and deterministic).
fn sanitize_username(author_id: i64) -> String {
    let raw = format!("user-{author_id}");
    raw.chars()
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Slug for auto-created repo names: lowercase `[a-z0-9-]`, separator runs
/// collapsed, leading/trailing dashes trimmed. A channel named "My Project!"
/// becomes repo `my-project`, so lore URLs read `lore://host/my-project`
/// instead of `lore://host/ch-47`. Empty output (e.g. input "!!!") tells the
/// caller to fall back to the `ch-{id}` form.
pub fn slugify_repo_name(input: &str) -> String {
    let mut slug = String::with_capacity(input.len());
    let mut pending_dash = false;
    for c in input.chars() {
        if c.is_ascii_alphanumeric() {
            if pending_dash && !slug.is_empty() {
                slug.push('-');
            }
            pending_dash = false;
            slug.push(c.to_ascii_lowercase());
        } else {
            pending_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    slug
}

/// Collect every regular file under `root` as repo-relative POSIX paths.
/// Same furniture rules as [`working_tree_is_pristine`]: lore metadata, the
/// Wabi sidecar, ignore seeds, and the mirror cache stay hidden from
/// listings; symlinks are skipped so the walk can never escape the tree.
async fn walk_working_tree_files(root: &std::path::Path) -> Vec<String> {
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || {
        RepoDir::open(&root).map_or_else(|_| Vec::new(), |root| root.tree_files(&|_| false))
    })
    .await
    .unwrap_or_default()
    .into_iter()
    .map(|file| file.path)
    .collect()
}

/// True unless `dir` is known to hold nothing: it is missing, or it is a
/// directory that lists as empty. Anything else counts as occupied,
/// including a path that exists but cannot be listed (permissions, an I/O
/// error, not a directory). A listing error is not proof of emptiness, and
/// the caller deletes on "empty".
async fn dir_is_non_empty(dir: &std::path::Path) -> bool {
    match tokio::fs::read_dir(dir).await {
        Ok(mut entries) => !matches!(entries.next_entry().await, Ok(None)),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

/// True when a working tree holds nothing but lore metadata and the seeded
/// ignore files — i.e. the repo was created (auto-create) but never received
/// content. Used by [`LoreService::import_from_git`] to decide whether an
/// existing registration is adoptable.
async fn working_tree_is_pristine(dir: &std::path::Path) -> bool {
    fn walk(
        dir: &std::path::Path,
        top: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>> {
        Box::pin(async move {
            let mut entries = match tokio::fs::read_dir(dir).await {
                Ok(e) => e,
                // A missing tree has nothing to protect.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return true,
                // A tree that cannot be listed is not known to be empty, and
                // the caller replaces a pristine tree. Fail closed.
                Err(_) => return false,
            };
            loop {
                let entry = match entries.next_entry().await {
                    Ok(Some(entry)) => entry,
                    Ok(None) => break,
                    // Same rule for an error part-way through the listing.
                    Err(_) => return false,
                };
                if top {
                    // Seeded repo furniture: lore metadata, the Wabi sidecar
                    // state file, ignore files, and the mirror clone cache.
                    match entry.file_name().to_string_lossy().as_ref() {
                        ".lore" | ".wabi-repo.json" | ".wabiignore" | ".loreignore"
                        | ".mirror-cache" => continue,
                        _ => {}
                    }
                }
                let path = entry.path();
                if path.is_dir() {
                    if !walk(&path, false).await {
                        return false;
                    }
                } else {
                    // Any user file anywhere makes the tree non-pristine.
                    return false;
                }
            }
            true
        })
    }
    walk(dir, true).await
}

/// Validate a user-supplied repo-relative path BEFORE joining it into any
/// working tree. Raw `Path::join` used to let `../` escapes reach the host
/// filesystem on every upload/download/delete/lock/diff route (audit P0).
///
/// Returns the normalized relative path on success.
pub(crate) fn sanitize_repo_path(repo_path: &str) -> anyhow::Result<std::path::PathBuf> {
    Ok(validate_repo_path(repo_path)?)
}

/// Validate a revision-ish argument passed to the lore/git CLI (`from`,
/// `to`, revision pins). These are hashes, branch names, or the literal
/// `HEAD`/`working` — never paths, so `/` is allowed (review branches look
/// like `uploads/user-1-1724…`) while whitespace, control characters,
/// flag-shaped prefixes, and absurd lengths are rejected.
pub(crate) fn sanitize_revision_arg(arg: &str) -> anyhow::Result<String> {
    if arg.is_empty() {
        anyhow::bail!("revision argument must not be empty");
    }
    if arg.len() > 256 {
        anyhow::bail!("revision argument too long");
    }
    if arg.starts_with('-') {
        anyhow::bail!("revision arguments may not start with '-'");
    }
    if arg.chars().any(|c| c.is_control() || c == '\0' || c.is_whitespace()) {
        anyhow::bail!("revision argument contains invalid characters");
    }
    Ok(arg.to_string())
}

/// Validate a user-supplied commit message BEFORE it becomes a bare CLI
/// argument. A leading `-` would be parsed by the lore binary as a flag (the
/// command then exits 0 without committing), so it is rejected along with
/// empty, oversized, and control-character messages. Newlines are allowed.
pub fn sanitize_commit_message(message: &str) -> anyhow::Result<String> {
    if message.is_empty() {
        anyhow::bail!("commit message must not be empty");
    }
    if message.len() > 4096 {
        anyhow::bail!("commit message too long (max 4 KiB)");
    }
    if message.starts_with('-') {
        anyhow::bail!("commit message may not start with '-'");
    }
    if message.chars().any(|c| c.is_control() && c != '\n') {
        anyhow::bail!("commit message contains invalid control characters");
    }
    Ok(message.to_string())
}

/// Parse revision info from `lore commit` output.
///
/// Lore writes prose progress lines ("Fragmenting files…", "Committing…")
/// before the metadata block and an indented message line, so only indented
/// lines are treated as the commit message — unindented prose used to leak
/// into `revision.message`.
fn parse_revision_from_output(output: &str) -> LoreRevision {
    let mut hash = String::new();
    let mut revision_number = 0u64;
    let mut message = String::new();
    let mut timestamp = String::new();

    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.starts_with("Signature") {
            if let Some(h) = line.split(':').nth(1) {
                hash = h.trim().to_string();
            }
        } else if line.starts_with("Revision") {
            if let Some(n) = line.split(':').nth(1) {
                revision_number = n.trim().parse().unwrap_or(0);
            }
        } else if line.starts_with("Date") {
            if let Some(d) = line.split(':').nth(1) {
                timestamp = d.trim().to_string();
            }
        } else if line.starts_with("Commit succeeded") {
            break;
        } else if raw_line.starts_with(char::is_whitespace)
            && !line.is_empty()
            && message.is_empty()
        {
            message = line.to_string();
        }
    }

    LoreRevision {
        hash,
        revision_number,
        message,
        author: None,
        timestamp,
        parent: None,
    }
}

/// Parse one line of `lore status --scan` output into `(status, path)`.
///
/// Lore mixes prose into status output (progress lines, repository headers,
/// summaries). Those used to be treated as file paths, which 500'd file
/// listings. A line is a file entry only when it is either
/// `<status-char> <path>` (A/M/D/R/C/!/?/…) or a bare path-shaped token
/// (contains `/` or a `.ext`, no spaces, no trailing `:`).
pub(crate) fn parse_status_line(line: &str) -> Option<(String, String)> {
    if let Some((status, path)) = waiting::changed_path(line) {
        return (!path.ends_with('/')).then(|| (status.to_string(), path.to_string()));
    }
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Known prose prefixes seen in lore status/commit output.
    const PROSE_PREFIXES: [&str; 10] = [
        "Repository",
        "On branch",
        "Branch",
        "Scanning",
        "Committing",
        "Committed",
        "Syncing",
        "Synchronizing",
        "Fragmenting",
        "Working tree",
    ];
    if PROSE_PREFIXES.iter().any(|p| trimmed.starts_with(p)) {
        return None;
    }

    let looks_like_path = |p: &str| {
        !p.is_empty()
            && !p.contains(' ')
            && !p.ends_with(':')
            && (p.contains('/') || p.contains('.'))
    };

    // "<status> <path>" form
    if let Some((status, path)) = trimmed.split_once(' ') {
        let status = status.trim();
        let path = path.trim();
        if status.len() <= 2
            && status
                .chars()
                .all(|c| c.is_ascii_uppercase() || c == '?' || c == '!')
            && looks_like_path(path)
        {
            return Some((status.to_string(), path.to_string()));
        }
    }

    // Bare path form
    if looks_like_path(trimmed) {
        return Some(("clean".to_string(), trimmed.to_string()));
    }
    None
}

/// Parse revision history from `lore history` output.
///
/// Metadata lines are `Key : value` at column 0; commit messages are indented
/// continuation lines (see the fixtures in the tests below). Unindented
/// unknown lines are prose and are skipped rather than swallowed into the
/// current entry's message.
fn parse_history_output(output: &str) -> Vec<LoreRevision> {
    let mut revisions = Vec::new();
    let mut current: Option<LoreRevision> = None;

    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            if let Some(r) = current.take() {
                revisions.push(r);
            }
            continue;
        }

        let is_metadata = line.starts_with("Signature")
            || line.starts_with("Revision")
            || line.starts_with("Date")
            || line.starts_with("Parent")
            || line.starts_with("Branch");
        let is_message = raw_line.starts_with(char::is_whitespace);
        if !is_metadata && !is_message {
            // Unindented unknown line = prose → skip WITHOUT creating an
            // entry (prose between commits used to mint phantom revisions).
            continue;
        }

        let entry = current.get_or_insert_with(|| LoreRevision {
            hash: String::new(),
            revision_number: 0,
            message: String::new(),
            author: None,
            timestamp: String::new(),
            parent: None,
        });

        if line.starts_with("Signature") {
            if let Some(h) = line.split(':').nth(1) {
                entry.hash = h.trim().to_string();
            }
        } else if line.starts_with("Revision") {
            if let Some(n) = line.split(':').nth(1) {
                entry.revision_number = n.trim().parse().unwrap_or(0);
            }
        } else if line.starts_with("Date") {
            if let Some(d) = line.split(':').nth(1) {
                entry.timestamp = d.trim().to_string();
            }
        } else if line.starts_with("Parent") {
            if let Some(p) = line.split(':').nth(1) {
                entry.parent = Some(p.trim().to_string());
            }
        } else if line.starts_with("Branch") {
            // Skip branch line
        } else {
            // Indented continuation → commit message body
            if !entry.message.is_empty() {
                entry.message.push('\n');
            }
            entry.message.push_str(line);
        }
    }

    if let Some(r) = current {
        revisions.push(r);
    }

    revisions
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Installs a stand-in Lore CLI. The script is written under another name and copied into
    /// place by a child process, so this process never holds the executable open for writing.
    /// A test thread that forks while such a handle is open passes it to its child, and running
    /// the script then fails with "Text file busy" until that child has exec'd.
    #[cfg(unix)]
    fn install_fixture_cli(path: &std::path::Path, script: impl AsRef<[u8]>) {
        use std::os::unix::fs::PermissionsExt;
        let source = path.with_extension("src");
        std::fs::write(&source, script).unwrap();
        assert!(std::process::Command::new("cp").arg(&source).arg(path).status().unwrap().success());
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    async fn fixture_native_service(data: &std::path::Path) -> (LoreService, LoreRepo) {
        let service = LoreService::new(LoreConfig {
            mode: LoreMode::Embedded,
            lore_data_dir: data.to_path_buf(),
            lore_binary_path: data.join("never-invoked-lore"),
            ..LoreConfig::default()
        });
        let repo = service.register_external_mirror(42, 1, "Source", "https://example.org/source.git")
            .await.unwrap();
        service.repos.write().await.get_mut(&42).unwrap().class = RepoClass::Native;
        (service, repo)
    }

    fn service_with_binary(mode: LoreMode, binary: PathBuf, data: &std::path::Path) -> LoreService {
        LoreService::new(LoreConfig {
            mode,
            lore_data_dir: data.to_path_buf(),
            lore_binary_path: binary,
            ..LoreConfig::default()
        })
    }

    #[tokio::test]
    async fn health_check_fails_naming_the_path_when_the_binary_is_missing() {
        let data = tempfile::tempdir().unwrap();
        let missing = data.path().join("no-such-lore");
        // Embedded used to return Ok without looking; sidecar already probed.
        for mode in [LoreMode::Embedded, LoreMode::Sidecar] {
            let service = service_with_binary(mode, missing.clone(), data.path());
            let error = service.health_check().await.expect_err("no binary, so not healthy");
            assert!(matches!(
                LoreError::find(&error),
                Some(LoreError::DependencyMissing { program, .. }) if program == "lore"
            ), "{error:#}");
            assert!(error.to_string().contains(missing.to_str().unwrap()), "{error:#}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn health_check_passes_in_embedded_mode_with_a_working_binary() {
        let data = tempfile::tempdir().unwrap();
        let binary = data.path().join("lore-stand-in");
        install_fixture_cli(&binary, "#!/bin/sh\n[ \"$1\" = --version ] && echo lore-stand-in 0\n");
        let service = service_with_binary(LoreMode::Embedded, binary, data.path());
        service.health_check().await.unwrap();
    }

    #[tokio::test]
    async fn a_git_that_cannot_start_is_a_missing_dependency() {
        let mut command = Command::new("definitely-not-a-git-binary");
        command.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped());
        let error = git_remote::bounded_output(command, std::time::Duration::from_secs(5))
            .await
            .expect_err("nothing to run");
        assert!(matches!(
            LoreError::find(&error),
            Some(LoreError::DependencyMissing { program, .. }) if program == "git"
        ), "{error:#}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn native_direct_reads_and_uploads_reject_leaf_and_directory_symlinks() {
        use std::os::unix::fs::symlink;
        let data = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let (service, repo) = fixture_native_service(data.path()).await;
        std::fs::write(outside.path().join("victim"), b"private-canary").unwrap();
        symlink(outside.path().join("victim"), repo.working_tree.join("leaf")).unwrap();
        symlink(outside.path(), repo.working_tree.join("directory")).unwrap();
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"attacker-bytes").unwrap();
        let output = data.path().join("output");
        std::fs::write(&output, b"unchanged-output").unwrap();
        for path in ["leaf", "directory/victim"] {
            assert!(service.get_file_content(42, path).await.is_err());
            assert!(service.head_etag(42, path).await.is_err());
            assert!(service.download_file(42, path, output.to_str().unwrap(), None).await.is_err());
            assert!(service.stage_file(42, upload.to_str().unwrap(), path).await.is_err());
            assert!(service.upload_file(42, upload.to_str().unwrap(), path, "attack", 1).await.is_err());
        }
        assert_eq!(std::fs::read(outside.path().join("victim")).unwrap(), b"private-canary");
        assert_eq!(std::fs::read(&output).unwrap(), b"unchanged-output");
    }

    #[tokio::test]
    async fn native_metadata_is_never_a_client_file_even_with_empty_ignore_rules() {
        let data = tempfile::tempdir().unwrap();
        let (service, repo) = fixture_native_service(data.path()).await;
        std::fs::create_dir(repo.working_tree.join(".lore")).unwrap();
        std::fs::write(repo.working_tree.join(".lore/head"), b"internal").unwrap();
        std::fs::write(repo.working_tree.join(".wabiignore"), b"").unwrap();
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"attacker-bytes").unwrap();
        let output = data.path().join("output");
        for path in [".lore/head", "./.lore/head", ".wabi-repo.json", ".git/config", "src/.lore/head"] {
            assert!(service.get_file_content(42, path).await.is_err());
            assert!(service.head_etag(42, path).await.is_err());
            assert!(service.download_file(42, path, output.to_str().unwrap(), None).await.is_err());
            assert!(service.stage_file(42, upload.to_str().unwrap(), path).await.is_err());
            assert!(service.delete_file(42, path, "attack").await.is_err());
        }
        assert_eq!(std::fs::read(repo.working_tree.join(".lore/head")).unwrap(), b"internal");
        assert!(!output.exists());
        assert!(serde_json::from_slice::<RepoStateFile>(&std::fs::read(repo.working_tree.join(".wabi-repo.json")).unwrap()).is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn revision_cache_never_follows_leaf_or_directory_links() {
        use std::os::unix::fs::symlink;
        let data = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let (service, _) = fixture_native_service(data.path()).await;
        std::fs::write(outside.path().join("victim"), b"private-canary").unwrap();
        std::fs::create_dir_all(data.path().join("42.revcache/rev1")).unwrap();
        symlink(outside.path().join("victim"), data.path().join("42.revcache/rev1/leaf")).unwrap();
        symlink(outside.path(), data.path().join("42.revcache/rev1/directory")).unwrap();
        symlink(outside.path(), data.path().join("42.revcache/rev2")).unwrap();
        let output = data.path().join("output");
        std::fs::write(&output, b"unchanged-output").unwrap();
        for (path, revision) in [("leaf", "rev1"), ("directory/victim", "rev1"), ("victim", "rev2")] {
            assert!(service.download_file(42, path, output.to_str().unwrap(), Some(revision)).await.is_err());
        }
        assert_eq!(std::fs::read(&output).unwrap(), b"unchanged-output");
        assert_eq!(std::fs::read(outside.path().join("victim")).unwrap(), b"private-canary");
    }

    async fn fixture_git_repo(path: &std::path::Path) {
        std::fs::create_dir_all(path).unwrap();
        for arguments in [vec!["init", "--quiet"], vec!["add", "--all"],
            vec!["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture"]] {
            let output = Command::new("git").current_dir(path).args(arguments).output().await.unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn git_import_rejects_unsafe_furniture_before_lore_cli_or_sidecar_write() {
        use std::os::unix::fs::symlink;
        for malicious_name in [".lore", ".wabi-repo.json", "linked-content"] {
            let data = tempfile::tempdir().unwrap();
            let source = tempfile::tempdir().unwrap();
            let outside = tempfile::tempdir().unwrap();
            std::fs::write(outside.path().join("victim"), b"canary").unwrap();
            if malicious_name == ".wabi-repo.json" {
                std::fs::write(source.path().join(malicious_name), b"{\"type\":\"mirror\"}").unwrap();
            } else {
                symlink(outside.path().join("victim"), source.path().join(malicious_name)).unwrap();
            }
            fixture_git_repo(source.path()).await;
            let cli = data.path().join("lore-fixture");
            let called = data.path().join("called");
            install_fixture_cli(&cli, format!("#!/bin/sh\ntouch '{}'\nexit 0\n", called.display()));
            let service = LoreService::new(LoreConfig {
                mode: LoreMode::Embedded,
                lore_data_dir: data.path().join("repos"),
                lore_binary_path: cli,
                ..LoreConfig::default()
            });
            assert!(service.import_from_git(42, 1, "Imported", source.path().to_str().unwrap(), |_| async { Ok(()) }).await.is_err());
            assert!(!called.exists(), "CLI saw unsafe imported furniture {malicious_name}");
            assert!(service.get_repo(42).await.is_none());
            assert_eq!(std::fs::read(outside.path().join("victim")).unwrap(), b"canary");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_git_import_adopts_empty_auto_created_native_repo() {
        let data = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        std::fs::write(source.path().join("hello.txt"), b"real imported Git content").unwrap();
        fixture_git_repo(source.path()).await;
        let cli = data.path().join("lore-fixture");
        let calls = data.path().join("calls");
        install_fixture_cli(&cli, format!("#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nexit 0\n", calls.display()));
        let service = LoreService::new(LoreConfig {
            mode: LoreMode::Embedded,
            lore_data_dir: data.path().join("repos"),
            lore_binary_path: cli,
            ..LoreConfig::default()
        });
        let initial = service.create_repo(42, 1, "auto-created").await.unwrap();
        assert!(working_tree_is_pristine(&initial.working_tree).await);
        let imported = service.import_from_git(42, 1, "Imported", source.path().to_str().unwrap(), |_| async { Ok(()) }).await.unwrap();
        assert_eq!(imported.repo_name, "Imported");
        assert_eq!(imported.imported_from.as_deref(), source.path().to_str());
        assert_eq!(std::fs::read(imported.working_tree.join("hello.txt")).unwrap(), b"real imported Git content");
        assert!(!imported.working_tree.join(".git").exists());
        assert_eq!(service.get_repo(42).await.unwrap().repo_name, "Imported");
        let saved: RepoStateFile = serde_json::from_slice(&std::fs::read(imported.working_tree.join(".wabi-repo.json")).unwrap()).unwrap();
        assert_eq!(saved.imported_from, imported.imported_from);
        let calls = std::fs::read_to_string(calls).unwrap();
        assert!(calls.contains("repository create"));
        assert!(calls.contains("stage --scan ."));
        assert!(calls.contains("commit Initial import"));
        assert!(matches!(service.import_from_git(42, 1, "Overwrite", source.path().to_str().unwrap(), |_| async { Ok(()) }).await, Err(LoreImportError::RepoExists)));
    }

    /// Owner's answer 35: importing over an empty project needs Lore admin
    /// rights. The handler's pre-check can run before a queued create
    /// registers the repo, so the service must ask again under the I/O gate
    /// and, when refused, leave the registration and its creator untouched.
    #[cfg(unix)]
    #[tokio::test]
    async fn git_import_does_not_adopt_a_registration_the_caller_may_not_take_over() {
        let data = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        std::fs::write(source.path().join("hello.txt"), b"attacker content").unwrap();
        fixture_git_repo(source.path()).await;
        let cli = data.path().join("lore-fixture");
        let calls = data.path().join("calls");
        install_fixture_cli(&cli, format!("#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nexit 0\n", calls.display()));
        let service = LoreService::new(LoreConfig {
            mode: LoreMode::Embedded,
            lore_data_dir: data.path().join("repos"),
            lore_binary_path: cli,
            ..LoreConfig::default()
        });
        let original = service.create_repo(42, 1, "admin-project").await.unwrap();
        let calls_before = std::fs::read_to_string(&calls).unwrap_or_default();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(None));
        let seen_in = seen.clone();
        let result = service
            .import_from_git(42, 7, "Hijack", source.path().to_str().unwrap(), move |existing| {
                *seen_in.lock().unwrap() = Some((existing.id, existing.created_by));
                async { Err("needs lore.admin".to_string()) }
            })
            .await;
        assert!(matches!(&result, Err(LoreImportError::Forbidden(reason)) if reason == "needs lore.admin"), "got {result:?}");
        assert_eq!(*seen.lock().unwrap(), Some((original.id, 1)));
        let retained = service.get_repo(42).await.unwrap();
        assert_eq!(retained.id, original.id);
        assert_eq!(retained.created_by, 1);
        assert_eq!(retained.repo_name, "admin-project");
        assert!(retained.imported_from.is_none());
        assert!(!retained.working_tree.join("hello.txt").exists());
        assert_eq!(std::fs::read_to_string(&calls).unwrap_or_default(), calls_before, "no Lore CLI work after a refusal");
    }

    #[cfg(unix)]
    async fn stub_service(data: &std::path::Path, body: &str) -> (LoreService, std::path::PathBuf) {
        let cli = data.join("lore-stub");
        let calls = data.join("calls");
        install_fixture_cli(&cli, format!("#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\n{}\n", calls.display(), body));
        let service = LoreService::new(LoreConfig {
            mode: LoreMode::Embedded,
            lore_data_dir: data.join("repos"),
            lore_binary_path: cli,
            ..LoreConfig::default()
        });
        (service, calls)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn flag_shaped_commit_message_is_rejected_before_any_cli_call() {
        let data = tempfile::tempdir().unwrap();
        let (service, calls) = stub_service(data.path(), "exit 0").await;
        service.create_repo(42, 1, "r").await.unwrap();
        std::fs::remove_file(&calls).ok();
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"bytes").unwrap();
        assert!(service.upload_file(42, upload.to_str().unwrap(), "a.txt", "--help", 1).await.is_err());
        assert!(service.commit_staged(42, "--help", 1).await.is_err());
        assert!(service.delete_file(42, "a.txt", "--help").await.is_err());
        assert!(!calls.exists(), "lore CLI must not run for a flag-shaped message");
    }

    /// Lore 0.8.6 takes bare revisions for file names and then answers nothing, so every text
    /// change read as "no differences". A failure says so and never shows another difference.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_difference_names_both_revisions_and_a_failure_is_an_error() {
        let data = tempfile::tempdir().unwrap();
        let (service, calls) = stub_service(data.path(), "case \"$*\" in *gone*) exit 13 ;; *' diff '*) echo '+Beans.' ;; esac").await;
        service.create_repo(42, 1, "r").await.unwrap();
        std::fs::remove_file(&calls).ok();
        assert_eq!(service.file_diff(42, "plan.md", "one", "two").await.unwrap(), "+Beans.\n");
        assert!(service.file_diff(42, "plan.md", "gone", "two").await.is_err());
        assert_eq!(std::fs::read_to_string(&calls).unwrap(),
            "--offline --local diff --source one --target two plan.md\n--offline --local diff --source gone --target two plan.md\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn commit_without_a_signature_line_is_an_error_not_an_empty_revision() {
        let data = tempfile::tempdir().unwrap();
        let (service, _calls) = stub_service(data.path(), "exit 0").await;
        service.create_repo(42, 1, "r").await.unwrap();
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"bytes").unwrap();
        let uploaded = service.upload_file(42, upload.to_str().unwrap(), "a.txt", "ok", 1).await;
        assert!(uploaded.is_err(), "got {uploaded:?}");
        let committed = service.commit_staged(42, "ok", 1).await;
        assert!(committed.is_err(), "got {committed:?}");
    }

    #[cfg(unix)]
    fn counting_commit_body(data: &std::path::Path) -> String {
        let ctr = data.join("ctr");
        format!(
            "case \"$*\" in *commit*) n=$(cat '{c}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '{c}'; printf 'Signature : rev%s\\n' $n;; esac",
            c = ctr.display()
        )
    }

    #[cfg(unix)]
    fn revcache_dirs(data: &std::path::Path, channel: i64) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(data.join("repos").join(format!("{channel}.revcache")))
            .map(|d| d.flatten().filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        v.sort();
        v
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delete_repo_removes_the_revision_cache() {
        let data = tempfile::tempdir().unwrap();
        let (service, _calls) = stub_service(data.path(), &counting_commit_body(data.path())).await;
        let repo = service.create_repo(42, 1, "r").await.unwrap();
        std::fs::write(repo.working_tree.join("a.txt"), b"one").unwrap();
        service.commit_staged(42, "snap", 1).await.unwrap();
        assert!(!revcache_dirs(data.path(), 42).is_empty());
        service.delete_repo(42).await.unwrap();
        assert!(!data.path().join("repos/42.revcache").exists(), "revcache must not outlive the repo");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn revcache_keeps_only_the_newest_revisions_and_pruned_ones_are_not_found() {
        let data = tempfile::tempdir().unwrap();
        let (service, _calls) = stub_service(data.path(), &counting_commit_body(data.path())).await;
        service.set_revcache_keep(20);
        let repo = service.create_repo(42, 1, "r").await.unwrap();
        for i in 1..=25 {
            std::fs::write(repo.working_tree.join("a.txt"), format!("v{i}")).unwrap();
            service.commit_staged(42, "snap", 1).await.unwrap();
        }
        let dirs = revcache_dirs(data.path(), 42);
        assert_eq!(dirs.len(), 20, "got {dirs:?}");
        assert!(!dirs.contains(&"rev5".to_string()));
        assert!(dirs.contains(&"rev6".to_string()) && dirs.contains(&"rev25".to_string()));
        // Retained revision still readable with its own bytes.
        let mut kept = service.open_content_file(42, "a.txt", Some("rev6")).await.unwrap();
        let mut text = String::new();
        std::io::Read::read_to_string(&mut kept, &mut text).unwrap();
        assert_eq!(text, "v6");
        // Pruned revision is a clean not-found.
        let err = service.open_content_file(42, "a.txt", Some("rev5")).await.unwrap_err();
        let io = err.downcast_ref::<std::io::Error>().expect("io error");
        assert_eq!(io.kind(), std::io::ErrorKind::NotFound);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn revcache_default_prunes_nothing() {
        let data = tempfile::tempdir().unwrap();
        let (service, _calls) = stub_service(data.path(), &counting_commit_body(data.path())).await;
        let repo = service.create_repo(42, 1, "r").await.unwrap();
        for i in 1..=25 {
            std::fs::write(repo.working_tree.join("a.txt"), format!("v{i}")).unwrap();
            service.commit_staged(42, "snap", 1).await.unwrap();
        }
        assert_eq!(revcache_dirs(data.path(), 42).len(), 25);
        service.open_content_file(42, "a.txt", Some("rev1")).await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn revcache_pruning_follows_recorded_commit_order_not_directory_times() {
        let data = tempfile::tempdir().unwrap();
        let (service, _calls) = stub_service(data.path(), &counting_commit_body(data.path())).await;
        service.set_revcache_keep(2);
        let repo = service.create_repo(42, 1, "r").await.unwrap();
        for i in 1..=3 {
            std::fs::write(repo.working_tree.join("a.txt"), format!("v{i}")).unwrap();
            service.commit_staged(42, "snap", 1).await.unwrap();
        }
        // Make the oldest revision look newest by directory time.
        let f = std::fs::File::open(data.path().join("repos/42.revcache/rev2")).unwrap();
        f.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(3600)).unwrap();
        std::fs::write(repo.working_tree.join("a.txt"), "v4").unwrap();
        service.commit_staged(42, "snap", 1).await.unwrap();
        assert_eq!(revcache_dirs(data.path(), 42), vec!["rev3".to_string(), "rev4".to_string()]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn snapshot_commit_copies_when_the_link_cannot_be_made() {
        use std::os::unix::fs::MetadataExt;
        let data = tempfile::tempdir().unwrap();
        let (service, _calls) = stub_service(data.path(), &counting_commit_body(data.path())).await;
        let repo = service.create_repo(42, 1, "r").await.unwrap();
        std::fs::write(repo.working_tree.join("same.txt"), b"same").unwrap();
        service.commit_staged(42, "one", 1).await.unwrap();
        // A file already sits at the destination, so hard_link fails (EEXIST).
        let root = data.path().join("repos/42.revcache");
        std::fs::create_dir_all(root.join("rev2")).unwrap();
        std::fs::write(root.join("rev2/same.txt"), b"stale").unwrap();
        service.commit_staged(42, "two", 1).await.unwrap();
        assert_eq!(std::fs::read(root.join("rev2/same.txt")).unwrap(), b"same");
        assert_ne!(
            std::fs::metadata(root.join("rev1/same.txt")).unwrap().ino(),
            std::fs::metadata(root.join("rev2/same.txt")).unwrap().ino()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn snapshot_commit_hard_links_unchanged_files_and_copies_changed_ones() {
        use std::os::unix::fs::MetadataExt;
        let data = tempfile::tempdir().unwrap();
        let (service, _calls) = stub_service(data.path(), &counting_commit_body(data.path())).await;
        let repo = service.create_repo(42, 1, "r").await.unwrap();
        std::fs::write(repo.working_tree.join("same.txt"), b"same").unwrap();
        std::fs::write(repo.working_tree.join("changes.txt"), b"old").unwrap();
        service.commit_staged(42, "one", 1).await.unwrap();
        std::fs::write(repo.working_tree.join("changes.txt"), b"new").unwrap();
        service.commit_staged(42, "two", 1).await.unwrap();
        let root = data.path().join("repos/42.revcache");
        let ino = |r: &str, f: &str| std::fs::metadata(root.join(r).join(f)).unwrap().ino();
        assert_eq!(ino("rev1", "same.txt"), ino("rev2", "same.txt"), "unchanged file should be linked");
        assert_ne!(ino("rev1", "changes.txt"), ino("rev2", "changes.txt"));
        assert_eq!(std::fs::read(root.join("rev1/changes.txt")).unwrap(), b"old");
        assert_eq!(std::fs::read(root.join("rev2/changes.txt")).unwrap(), b"new");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kept_tree_exists_after_detach_but_not_for_a_fresh_channel() {
        let data = tempfile::tempdir().unwrap();
        let cli = data.path().join("lore-fixture");
        install_fixture_cli(&cli, "#!/bin/sh\nexit 0\n");
        let service = LoreService::new(LoreConfig {
            mode: LoreMode::Embedded,
            lore_data_dir: data.path().join("repos"),
            lore_binary_path: cli,
            ..LoreConfig::default()
        });
        assert!(!service.kept_tree_exists(42));
        service.create_repo(42, 1, "mine").await.unwrap();
        service.detach_repo(42).await;
        assert!(service.get_repo(42).await.is_none());
        assert!(service.kept_tree_exists(42), "a detached repo's files are kept");
        assert!(!service.kept_tree_exists(43), "an unused channel has no kept files");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn import_refuses_and_keeps_a_detached_non_empty_tree() {
        let source = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        std::fs::write(source.path().join("hello.txt"), b"upstream").unwrap();
        fixture_git_repo(source.path()).await;
        let cli = data.path().join("lore-fixture");
        install_fixture_cli(&cli, "#!/bin/sh\nexit 0\n");
        let service = LoreService::new(LoreConfig {
            mode: LoreMode::Embedded,
            lore_data_dir: data.path().join("repos"),
            lore_binary_path: cli,
            ..LoreConfig::default()
        });
        let repo = service.create_repo(42, 1, "mine").await.unwrap();
        let asset = repo.working_tree.join("asset.bin");
        std::fs::write(&asset, b"real asset").unwrap();
        service.detach_repo(42).await;
        let result = service.import_from_git(42, 1, "Imported", source.path().to_str().unwrap(), |_| async { Ok(()) }).await;
        assert!(matches!(result, Err(LoreImportError::TreeExists)), "got {result:?}");
        assert_eq!(std::fs::read(&asset).unwrap(), b"real asset");
    }

    /// The channel's path exists but cannot be listed as a directory. The
    /// check must not read that as "empty": a listing error is not proof
    /// that nothing is there. Here the path is a regular file, which fails
    /// the same way for every user, root included.
    #[cfg(unix)]
    #[tokio::test]
    async fn import_refuses_when_the_existing_path_cannot_be_listed() {
        let source = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        std::fs::write(source.path().join("hello.txt"), b"upstream").unwrap();
        fixture_git_repo(source.path()).await;
        let cli = data.path().join("lore-fixture");
        install_fixture_cli(&cli, "#!/bin/sh\nexit 0\n");
        let repos = data.path().join("repos");
        std::fs::create_dir_all(&repos).unwrap();
        let occupied = repos.join("42");
        std::fs::write(&occupied, b"not a directory, still someone's data").unwrap();
        let service = LoreService::new(LoreConfig {
            mode: LoreMode::Embedded,
            lore_data_dir: repos,
            lore_binary_path: cli,
            ..LoreConfig::default()
        });
        let result = service.import_from_git(42, 1, "Imported", source.path().to_str().unwrap(), |_| async { Ok(()) }).await;
        assert!(matches!(result, Err(LoreImportError::TreeExists)), "got {result:?}");
        assert_eq!(std::fs::read(&occupied).unwrap(), b"not a directory, still someone's data");
    }

    fn ask_about_room(service: &LoreService, fits: impl Fn(&std::path::Path, u64) -> bool + Send + Sync + 'static) {
        service.set_room_check(Arc::new(move |folder, coming| {
            let fits = fits(&folder, coming);
            Box::pin(async move { if fits { Ok(()) } else { Err(std::io::ErrorKind::StorageFull.into()) } })
        }));
    }

    fn says_full(error: &anyhow::Error) -> bool {
        error.chain().filter_map(|cause| cause.downcast_ref::<std::io::Error>()).any(|io| io.kind() == std::io::ErrorKind::StorageFull)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_import_that_does_not_fit_leaves_nothing() {
        let data = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        std::fs::write(source.path().join("large.bin"), [b'a'; 1_000]).unwrap();
        fixture_git_repo(source.path()).await;
        let cli = data.path().join("lore-fixture");
        install_fixture_cli(&cli, "#!/bin/sh\nexit 0\n".to_string());
        let import = |most| {
            let (data, cli, source) = (data.path().join("repos"), cli.clone(), source.path().to_str().unwrap().to_string());
            async move {
                let service = LoreService::new(LoreConfig { mode: LoreMode::Embedded, lore_data_dir: data.clone(), lore_binary_path: cli, ..LoreConfig::default() });
                ask_about_room(&service, move |_, coming| coming <= most);
                let imported = service.import_from_git(42, 1, "Imported", &source, |_| async { Ok(()) }).await;
                (imported, data.join("42").exists())
            }
        };
        let (refused, there) = import(2_999).await;
        assert!(matches!(&refused, Err(LoreImportError::Other(error)) if says_full(error)), "{refused:?}");
        assert!(!there);
        let (taken, there) = import(3_000).await;
        assert!(taken.is_ok() && there, "{taken:?}");
    }

    #[tokio::test]
    async fn a_mirror_stays_readable_when_nothing_new_fits() {
        let data = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        std::fs::write(source.path().join("a.txt"), b"first").unwrap();
        fixture_git_repo(source.path()).await;
        let service = LoreService::new(LoreConfig { lore_data_dir: data.path().to_path_buf(), ..LoreConfig::default() });
        // 0: there is room, 1: it gets full while something comes, 2: it is full.
        let full = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let asked = full.clone();
        ask_about_room(&service, move |folder, _| match asked.load(std::sync::atomic::Ordering::Acquire) {
            1 => !folder.ends_with(".wabi-mirror-42"),
            how => how == 0,
        });
        let set_full = |how| full.store(how, std::sync::atomic::Ordering::Release);
        let repo = service.register_external_mirror(42, 1, "Source", source.path().to_str().unwrap()).await.unwrap();
        set_full(2);
        assert!(says_full(&service.get_file_content(42, "a.txt").await.unwrap_err()), "it was never here");
        set_full(0);
        assert_eq!(service.get_file_content(42, "a.txt").await.unwrap(), "first");

        // Older than a mirror may be, so the next reader fetches it again.
        for how in [1, 2] {
            let fetched = std::fs::File::options().write(true).open(repo.working_tree.join(".mirror-cache/.wabi-mirror-fetched-at")).unwrap();
            fetched.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(MIRROR_CACHE_TTL_SECS + 60)).unwrap();
            set_full(how);
            assert_eq!(service.get_file_content(42, "a.txt").await.unwrap(), "first");
            assert!(!data.path().join(".wabi-mirror-42").exists());
        }
        assert!(says_full(&service.refresh_mirror_cache(42).await.unwrap_err()));
        set_full(1);
        service.refresh_mirror_cache(42).await.unwrap();
        assert_eq!(service.get_file_content(42, "a.txt").await.unwrap(), "first");
    }

    #[tokio::test]
    async fn mirror_concurrent_reads_share_a_fresh_clone_and_skip_links_and_metadata() {
        let data = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(source.path().join("normal.txt"), b"first").unwrap();
        std::fs::write(source.path().join(".wabi-repo.json"), b"untrusted metadata").unwrap();
        #[cfg(unix)] {
            std::fs::write(outside.path().join("victim"), b"private-canary").unwrap();
            std::os::unix::fs::symlink(outside.path().join("victim"), source.path().join("link")).unwrap();
            std::os::unix::fs::symlink(outside.path(), source.path().join("directory")).unwrap();
        }
        fixture_git_repo(source.path()).await;
        let service = LoreService::new(LoreConfig { lore_data_dir: data.path().to_path_buf(), ..LoreConfig::default() });
        service.register_external_mirror(42, 1, "Source", source.path().to_str().unwrap()).await.unwrap();
        let (first, second, third) = tokio::join!(
            service.get_file_content(42, "normal.txt"),
            service.get_file_content(42, "normal.txt"),
            service.get_file_content(42, "normal.txt"),
        );
        assert_eq!(first.unwrap(), "first");
        assert_eq!(second.unwrap(), "first");
        assert_eq!(third.unwrap(), "first");
        std::fs::write(source.path().join("normal.txt"), b"second").unwrap();
        for arguments in [vec!["add", "--all"], vec!["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "second"]] {
            assert!(Command::new("git").current_dir(source.path()).args(arguments).output().await.unwrap().status.success());
        }
        // Old freshness logic compared an epoch timestamp with 600 seconds,
        // unnecessarily cloning on every read and racing concurrent readers.
        assert_eq!(service.get_file_content(42, "normal.txt").await.unwrap(), "first");
        assert!(service.get_file_content(42, ".wabi-repo.json").await.is_err());
        #[cfg(unix)] {
            assert!(service.get_file_content(42, "link").await.is_err());
            assert!(service.head_etag(42, "directory/victim").await.is_err());
        }
        let files = service.list_files(42, None).await.unwrap();
        assert_eq!(files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), vec!["normal.txt"]);
        service.refresh_mirror_cache(42).await.unwrap();
        assert_eq!(service.get_file_content(42, "normal.txt").await.unwrap(), "second");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mirror_with_symlink_survives_service_restart() {
        let data = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        std::fs::write(source.path().join("normal.txt"), b"hello").unwrap();
        std::os::unix::fs::symlink("normal.txt", source.path().join("link")).unwrap();
        fixture_git_repo(source.path()).await;
        let config = LoreConfig { lore_data_dir: data.path().to_path_buf(), ..LoreConfig::default() };
        let service = LoreService::new(config.clone());
        let repo = service.register_external_mirror(42, 1, "Source", source.path().to_str().unwrap()).await.unwrap();
        assert_eq!(service.get_file_content(42, "normal.txt").await.unwrap(), "hello");
        // The clone now lives in .mirror-cache and contains a symlink.
        assert!(std::fs::symlink_metadata(repo.working_tree.join(".mirror-cache/link")).unwrap().file_type().is_symlink());

        // Restart: a fresh service rehydrates from the durable seed.
        let restarted = LoreService::new(config);
        restarted.load_existing_repos(vec![LoreRepoSeed {
            channel_id: 42,
            lore_server_url: repo.lore_server_url.clone(),
            repo_name: repo.repo_name.clone(),
            created_by: 1,
            created_at_micros: repo.created_at.timestamp_micros(),
        }]).await;
        assert!(restarted.get_repo(42).await.is_some(), "mirror vanished after restart");
        assert_eq!(restarted.get_file_content(42, "normal.txt").await.unwrap(), "hello");
        assert!(restarted.get_file_content(42, "link").await.is_err());
        // Re-registering after a refresh must also keep working.
        restarted.refresh_mirror_cache(42).await.unwrap();
        assert_eq!(restarted.get_file_content(42, "normal.txt").await.unwrap(), "hello");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn batch_snapshot_pins_original_bytes_through_confined_revision_publication() {
        let data = tempfile::tempdir().unwrap();
        let (mut service, repo) = fixture_native_service(data.path()).await;
        let cli = data.path().join("lore-fixture");
        install_fixture_cli(&cli, b"#!/bin/sh\nprintf 'Signature : abc123\\n'\n");
        service.config.lore_binary_path = cli;
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"original").unwrap();
        service.stage_file(42, upload.to_str().unwrap(), "docs/file.txt").await.unwrap();
        let revision = service.commit_staged(42, "Snapshot", 1).await.unwrap();
        assert_eq!(revision.hash, "abc123");
        std::fs::write(repo.working_tree.join("docs/file.txt"), b"new-head").unwrap();
        let output = data.path().join("output");
        service.download_file(42, "docs/file.txt", output.to_str().unwrap(), Some(&revision.hash)).await.unwrap();
        assert_eq!(std::fs::read(output).unwrap(), b"original");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn review_upload_pins_review_bytes_before_restoring_mainline() {
        // Exercise replacement and brand-new files: mainline restores old
        // bytes in the first case, and removes the new path in the second.
        for mainline_has_file in [true, false] {
            let data = tempfile::tempdir().unwrap();
            let (mut service, repo) = fixture_native_service(data.path()).await;
            service.repos.write().await.get_mut(&42).unwrap().auto_branch_on_upload = true;
            std::fs::create_dir(repo.working_tree.join("docs")).unwrap();
            std::fs::create_dir(repo.working_tree.join(".lore")).unwrap();
            if mainline_has_file {
                std::fs::write(repo.working_tree.join("docs/file.txt"), b"mainline").unwrap();
                std::fs::write(repo.working_tree.join(".lore/mainline-file"), b"mainline").unwrap();
            }
            let cli = data.path().join("lore-fixture");
            install_fixture_cli(&cli, br##"#!/bin/sh
if [ "$3" = branch ] && [ "$4" = list ]; then
  printf '* main\n'
elif [ "$3" = branch ] && [ "$4" = switch ] && [ "$5" = main ]; then
  if [ -f .lore/mainline-file ]; then cp .lore/mainline-file docs/file.txt; else rm docs/file.txt; fi
else
  printf 'Signature : def456\n'
fi
"##);
            service.config.lore_binary_path = cli;
            let upload = data.path().join("upload");
            std::fs::write(&upload, b"review-content").unwrap();
            let result = service.upload_file(42, upload.to_str().unwrap(), "docs/file.txt", "Review", 1).await.unwrap();
            assert!(result.pending_review);
            assert_eq!(result.revision.hash, "def456");
            assert_eq!(result.file_info.size, b"review-content".len() as u64);
            assert_eq!(result.file_info.etag, Some(etag_for_bytes(b"review-content")));
            let output = data.path().join("output");
            service.download_file(42, "docs/file.txt", output.to_str().unwrap(), Some(&result.revision.hash)).await.unwrap();
            assert_eq!(std::fs::read(output).unwrap(), b"review-content");
            if mainline_has_file {
                assert_eq!(service.get_file_content(42, "docs/file.txt").await.unwrap(), "mainline");
            } else {
                assert!(service.head_etag(42, "docs/file.txt").await.unwrap().is_none());
            }
        }
    }

    /// Stateful `lore` stand-in that remembers the current branch in
    /// `<dir>/state-current` and the branch list in `<dir>/state-branches`.
    /// Creating `<dir>/fail-commit` makes `commit` exit non-zero.
    #[cfg(unix)]
    fn branch_tracking_cli(dir: &std::path::Path) -> std::path::PathBuf {
        std::fs::write(dir.join("state-current"), "feature").unwrap();
        std::fs::write(dir.join("state-branches"), "feature\nmain\n").unwrap();
        let cli = dir.join("lore-branch-fixture");
        let script = format!(
            r##"#!/bin/sh
D="{d}"
shift; shift
case "$1" in
  branch)
    case "$2" in
      list) cur=$(cat "$D/state-current"); while read b; do if [ "$b" = "$cur" ]; then echo "* $b"; else echo "  $b"; fi; done < "$D/state-branches" ;;
      create) echo "$3" >> "$D/state-branches" ;;
      switch) echo "$3" > "$D/state-current" ;;
    esac ;;
  commit)
    if [ -f "$D/fail-commit" ]; then echo boom >&2; exit 1; fi
    echo "Signature : sig$$" ;;
  *) exit 0 ;;
esac
"##,
            d = dir.display()
        );
        install_fixture_cli(&cli, script);
        cli
    }

    #[cfg(unix)]
    fn current_branch_of(dir: &std::path::Path) -> String {
        std::fs::read_to_string(dir.join("state-current")).unwrap().trim().to_string()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn promote_stage_restores_the_branch_that_was_current() {
        let data = tempfile::tempdir().unwrap();
        let (mut service, _repo) = fixture_native_service(data.path()).await;
        service.config.lore_binary_path = branch_tracking_cli(data.path());
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"bytes").unwrap();
        let result = service
            .promote_file(42, upload.to_str().unwrap(), "assets/a.txt", "Promote", 1, "feature", Some("chat/u1-1"))
            .await
            .unwrap();
        assert!(result.pending_review);
        assert_eq!(result.review_branch.as_deref(), Some("chat/u1-1"));
        assert_eq!(current_branch_of(data.path()), "feature");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn promote_direct_returns_to_original_branch_not_main() {
        let data = tempfile::tempdir().unwrap();
        let (mut service, _repo) = fixture_native_service(data.path()).await;
        service.config.lore_binary_path = branch_tracking_cli(data.path());
        // Current is "feature"; promote directly onto "main".
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"bytes").unwrap();
        let result = service
            .promote_file(42, upload.to_str().unwrap(), "assets/a.txt", "Promote", 1, "main", None)
            .await
            .unwrap();
        assert!(!result.pending_review);
        assert_eq!(current_branch_of(data.path()), "feature");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failed_promote_restores_the_original_branch() {
        for review in [None, Some("chat/u1-2")] {
            let data = tempfile::tempdir().unwrap();
            let (mut service, _repo) = fixture_native_service(data.path()).await;
            service.config.lore_binary_path = branch_tracking_cli(data.path());
            std::fs::write(data.path().join("fail-commit"), "").unwrap();
            let upload = data.path().join("upload");
            std::fs::write(&upload, b"bytes").unwrap();
            let outcome = service
                .promote_file(42, upload.to_str().unwrap(), "assets/a.txt", "Promote", 1, "main", review)
                .await;
            assert!(outcome.is_err());
            assert_eq!(current_branch_of(data.path()), "feature");
        }
    }

    /// A repo with auto_branch_on_upload makes its own `uploads/` review branch
    /// for every upload. A stage promote must not also create a `chat/` branch
    /// that then holds no commit and never shows in the review queue.
    #[cfg(unix)]
    #[tokio::test]
    async fn stage_promote_on_an_auto_branch_repo_creates_no_second_review_branch() {
        let data = tempfile::tempdir().unwrap();
        let (mut service, _repo) = fixture_native_service(data.path()).await;
        service.repos.write().await.get_mut(&42).unwrap().auto_branch_on_upload = true;
        service.config.lore_binary_path = branch_tracking_cli(data.path());
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"bytes").unwrap();
        let result = service
            .promote_file(42, upload.to_str().unwrap(), "assets/a.txt", "Promote", 1, "main", Some("chat/u1-9"))
            .await
            .unwrap();
        assert!(result.pending_review);
        let reported = result.review_branch.unwrap();
        assert!(reported.starts_with("uploads/"), "{reported}");
        let branches = std::fs::read_to_string(data.path().join("state-branches")).unwrap();
        assert!(!branches.contains("chat/u1-9"), "an unused review branch was created:\n{branches}");
        assert!(branches.contains(&reported), "{branches}");
        assert_eq!(current_branch_of(data.path()), "feature");
    }

    /// Stage mode commits on the review branch and never uses `branch`, so a
    /// binding saved with an empty branch must not fail a stage promote.
    #[cfg(unix)]
    #[tokio::test]
    async fn stage_promote_ignores_a_branch_it_does_not_use() {
        let data = tempfile::tempdir().unwrap();
        let (mut service, _repo) = fixture_native_service(data.path()).await;
        service.config.lore_binary_path = branch_tracking_cli(data.path());
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"bytes").unwrap();
        let result = service
            .promote_file(42, upload.to_str().unwrap(), "assets/a.txt", "Promote", 1, "", Some("chat/u1-3"))
            .await
            .unwrap();
        assert_eq!(result.review_branch.as_deref(), Some("chat/u1-3"));
        assert_eq!(current_branch_of(data.path()), "feature");
        // Direct mode does use it, and still refuses an empty one.
        assert!(service
            .promote_file(42, upload.to_str().unwrap(), "assets/b.txt", "Promote", 1, "", None)
            .await
            .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failed_review_branch_upload_restores_mainline() {
        let data = tempfile::tempdir().unwrap();
        let (mut service, _repo) = fixture_native_service(data.path()).await;
        service.repos.write().await.get_mut(&42).unwrap().auto_branch_on_upload = true;
        service.config.lore_binary_path = branch_tracking_cli(data.path());
        std::fs::write(data.path().join("fail-commit"), "").unwrap();
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"bytes").unwrap();
        assert!(service.upload_file(42, upload.to_str().unwrap(), "docs/a.txt", "Review", 1).await.is_err());
        assert_eq!(current_branch_of(data.path()), "feature");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn promote_holds_the_io_gate_for_the_whole_operation() {
        // Another caller must not observe the intermediate branch: while the
        // promote runs, a concurrent branch listing waits behind the gate.
        let data = tempfile::tempdir().unwrap();
        let (mut service, _repo) = fixture_native_service(data.path()).await;
        service.config.lore_binary_path = branch_tracking_cli(data.path());
        let service = std::sync::Arc::new(service);
        let upload = data.path().join("upload");
        std::fs::write(&upload, b"bytes").unwrap();
        let reader = {
            let service = service.clone();
            tokio::spawn(async move {
                let mut seen = Vec::new();
                for _ in 0..50 {
                    let branches = service.list_branches(42).await.unwrap();
                    seen.push(branches.into_iter().find(|b| b.is_current).unwrap().name);
                    tokio::task::yield_now().await;
                }
                seen
            })
        };
        for i in 0..10 {
            service
                .promote_file(42, upload.to_str().unwrap(), "assets/a.txt", "Promote", 1, "main", Some(&format!("chat/u1-{i}")))
                .await
                .unwrap();
        }
        let seen = reader.await.unwrap();
        assert!(seen.iter().all(|b| b == "feature"), "reader saw {seen:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn archive_handles_cannot_be_redirected_after_listing_or_open() {
        use std::io::Read;
        use std::os::unix::fs::symlink;
        let data = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let (service, repo) = fixture_native_service(data.path()).await;
        std::fs::write(repo.working_tree.join("normal.txt"), b"inside").unwrap();
        std::fs::write(outside.path().join("victim"), b"private-canary").unwrap();
        // Simulate a tree/branch change after listing and after a secure open.
        let mut opened = service.open_content_file(42, "normal.txt", None).await.unwrap();
        std::fs::remove_file(repo.working_tree.join("normal.txt")).unwrap();
        symlink(outside.path().join("victim"), repo.working_tree.join("normal.txt")).unwrap();
        let mut bytes = Vec::new();
        opened.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"inside");
        assert!(service.open_content_file(42, "normal.txt", None).await.is_err());
        assert!(service.open_content_file(42, ".wabi-repo.json", None).await.is_err());
        assert_eq!(std::fs::read(outside.path().join("victim")).unwrap(), b"private-canary");
    }

    #[tokio::test]
    async fn download_hash_on_a_cache_miss_runs_while_io_gate_is_held() {
        let data = tempfile::tempdir().unwrap();
        let (service, repo) = fixture_native_service(data.path()).await;
        std::fs::write(repo.working_tree.join("normal.txt"), b"inside").unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        *service.copy_test_hook.lock().unwrap() = Some(CopyTestHook { started: started_tx, resume: resume_rx });
        let service = Arc::new(service);
        let worker_service = service.clone();
        let worker = tokio::spawn(async move { worker_service.open_content_for_download(42, "normal.txt", None).await });
        tokio::time::timeout(std::time::Duration::from_secs(2), started_rx)
            .await
            .expect("the hash worker never started")
            .unwrap();
        assert!(
            service.io_gate.try_lock().is_err(),
            "the hash must be computed while io_gate is held, or an in-place writer could change the bytes mid-hash"
        );
        resume_tx.send(()).unwrap();
        let content = worker.await.unwrap().unwrap();
        assert_eq!(content.etag, etag_for_bytes(b"inside"));
        assert_eq!(service.download_etag_hash_count(), 1);
        // A cache hit needs no hash and takes no hook.
        let again = service.open_content_for_download(42, "normal.txt", None).await.unwrap();
        assert_eq!(again.etag, content.etag);
        assert_eq!(service.download_etag_hash_count(), 1);
        assert!(service.io_gate.try_lock().is_ok());
    }

    #[tokio::test]
    async fn descriptor_snapshot_preserves_retained_temp_handle_and_cancellation_gate() {
        let data = tempfile::tempdir().unwrap();
        let (service, repo) = fixture_native_service(data.path()).await;
        std::fs::write(repo.working_tree.join("normal.txt"), b"inside").unwrap();
        let temporary = tempfile::NamedTempFile::new().unwrap();
        assert_eq!(service.copy_content_to(42, "normal.txt", None, temporary.as_file().try_clone().unwrap()).await.unwrap(), 6);
        let mut retained = temporary.as_file().try_clone().unwrap();
        use std::io::{Read, Seek};
        retained.seek(std::io::SeekFrom::Start(0)).unwrap();
        let mut bytes = Vec::new();
        retained.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"inside");

        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        *service.copy_test_hook.lock().unwrap() = Some(CopyTestHook { started: started_tx, resume: resume_rx });
        let service = Arc::new(service);
        let worker_service = service.clone();
        let output = temporary.as_file().try_clone().unwrap();
        let worker = tokio::spawn(async move { worker_service.copy_content_to(42, "normal.txt", None, output).await });
        started_rx.await.unwrap();
        worker.abort();
        assert!(worker.await.unwrap_err().is_cancelled());
        assert!(service.io_gate.try_lock().is_err(), "cancelled request released admission before its blocking worker stopped");
        resume_tx.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), service.io_gate.lock()).await.unwrap();
        assert_eq!(std::fs::read(temporary.path()).unwrap(), b"inside");
    }

    #[tokio::test]
    async fn detached_binding_is_unavailable_but_files_survive_relink() {
        let temp = tempfile::tempdir().unwrap();
        let service = LoreService::new(LoreConfig {
            lore_data_dir: temp.path().to_path_buf(),
            ..LoreConfig::default()
        });
        let repo = service.register_external_mirror(42, 1, "Source", "https://example.org/source.git").await.unwrap();
        tokio::fs::write(repo.working_tree.join("preserved.txt"), b"keep this").await.unwrap();
        service.detach_repo(42).await;
        assert!(service.get_repo(42).await.is_none());
        assert!(service.list_repos().await.is_empty());
        assert_eq!(tokio::fs::read(repo.working_tree.join("preserved.txt")).await.unwrap(), b"keep this");
        assert!(repo.working_tree.join(".wabi-repo.json").exists());
        service.register_external_mirror(42, 1, "Source", "https://example.org/source.git").await.unwrap();
        assert!(service.get_repo(42).await.is_some());
        assert_eq!(tokio::fs::read(repo.working_tree.join("preserved.txt")).await.unwrap(), b"keep this");
    }

    #[test]
    fn test_parse_commit_output() {
        let output = r#"Fragmenting files and updating tree hashes
Committing staged changes
Committed 2/2 directories, 2/2 files, 269.00 bytes/269.00 bytes (2 modified, 0 deleted)
Repository: 3f2a1b4c5d6e7f8a923b5e2b2f74fbe8
Revision  : 1
Signature : a3f8c2d1e4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1
Branch    : e726318bbc3fd75ac8733a7e030cc35b
Date      : Wed, 14 Jan 2026 09:24:18 +0000
    Initial revision
Commit succeeded"#;

        let revision = parse_revision_from_output(output);
        assert_eq!(revision.revision_number, 1);
        assert!(!revision.hash.is_empty());
        assert!(!revision.timestamp.is_empty());
        // The indented message line, not the prose progress lines above it.
        assert_eq!(revision.message, "Initial revision");
    }

    #[test]
    fn test_parse_status_line_rejects_prose() {
        // Real-shaped lore status output with prose mixed in.
        let output = r#"Repository: 3f2a1b4c5d6e7f8a923b5e2b2f74fbe8
On branch e726318bbc3fd75ac8733a7e030cc35b
Scanning working tree for changes
A src/main.rs
M docs/readme.md
Committed 2/2 directories, 2/2 files, 269.00 bytes
Fragmenting files and updating tree hashes
D old/legacy.txt"#;

        let files: Vec<(String, String)> = output.lines().filter_map(parse_status_line).collect();
        assert_eq!(
            files,
            vec![
                ("A".to_string(), "src/main.rs".to_string()),
                ("M".to_string(), "docs/readme.md".to_string()),
                ("D".to_string(), "old/legacy.txt".to_string()),
            ]
        );
        // Any name a file can have, and no folders.
        assert_eq!(parse_status_line("A my first song.mp3 "), Some(("A".into(), "my first song.mp3".into())));
        assert_eq!(parse_status_line("M LICENSE"), Some(("M".into(), "LICENSE".into())));
        assert_eq!(parse_status_line("A new/"), None);
    }

    #[test]
    fn test_parse_status_line_bare_paths_and_noise() {
        assert_eq!(
            parse_status_line("assets/textures/skin.png"),
            Some(("clean".into(), "assets/textures/skin.png".into()))
        );
        assert_eq!(
            parse_status_line("notes.txt"),
            Some(("clean".into(), "notes.txt".into()))
        );
        // Summary lines, headers, and sentences are not paths.
        assert_eq!(parse_status_line("3 files changed"), None);
        assert_eq!(parse_status_line("Working tree clean"), None);
        assert_eq!(parse_status_line("Syncing with lore://host:10000"), None);
        assert_eq!(parse_status_line(""), None);
    }

    #[test]
    fn test_parse_history_skips_prose_between_entries() {
        let output = r#"Revision  : 3
Signature : 352cba705adcadb430541b5dd8c80f8da13c38dae1a3e4f4f12307d010acc3ca
Branch    : e726318bbc3fd75ac8733a7e030cc35b
Date      : Sat, 8 Aug 2026 03:06:29 +0000
    Add Wabi Rust skeleton

Scanning repository metadata
3 revisions displayed

Revision  : 2
Signature : a42adab82488bc6fbe024520a6a5fb689e03ad6c1135d64b72aa89ffb8ff14b
Branch    : e726318bbc3fd75ac8733a7e030cc35b
Date      : Sat, 8 Aug 2026 03:05:43 +0000
    Add feature module"#;

        let revisions = parse_history_output(output);
        assert_eq!(revisions.len(), 2);
        assert_eq!(revisions[0].revision_number, 3);
        assert_eq!(revisions[0].message, "Add Wabi Rust skeleton");
        assert_eq!(revisions[1].revision_number, 2);
        assert_eq!(revisions[1].message, "Add feature module");
    }

    #[tokio::test]
    async fn test_etag_for_bytes_stable_and_sensitive() {
        let a = etag_for_bytes(b"hello world");
        let b = etag_for_bytes(b"hello world");
        let c = etag_for_bytes(b"hello world!");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(a.len(), 64); // hex sha-256
    }

    #[tokio::test]
    async fn test_file_etag_small_file_matches_bytes_hash() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("f.bin");
        tokio::fs::write(&p, b"small payload").await.unwrap();
        let etag = file_etag(&p).await.unwrap();
        assert_eq!(etag, etag_for_bytes(b"small payload"));
    }

    #[tokio::test]
    async fn test_rev_cache_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("225");
        tokio::fs::create_dir_all(tree.join("src")).await.unwrap();
        tokio::fs::write(tree.join("src/main.rs"), b"fn main() {}").await.unwrap();

        let rev = "abc123";
        cache_revision_content(dir.path(), 225, rev, "src/main.rs", &tree, None).await;
        let cached = rev_cache_path(dir.path(), 225, rev, "src/main.rs".as_ref()).unwrap();
        let content = tokio::fs::read(&cached).await.unwrap();
        assert_eq!(content, b"fn main() {}");
        // Outside the working tree, so lore status never sees it.
        assert!(cached.starts_with(dir.path().join("225.revcache")));
    }

    #[test]
    fn test_sanitize_repo_path_rejects_traversal_and_absolute() {
        assert!(sanitize_repo_path("../etc/passwd").is_err());
        assert!(sanitize_repo_path("a/../../b").is_err());
        assert!(sanitize_repo_path("/etc/passwd").is_err());
        assert!(sanitize_repo_path("..\\windows\\system32").is_err());
        assert!(sanitize_repo_path("foo\0bar").is_err());
        assert!(sanitize_repo_path("").is_err());
        assert!(sanitize_repo_path("src/main.rs").is_ok());
        assert!(sanitize_repo_path("./src/main.rs").is_ok());
        assert!(sanitize_repo_path(".hidden").is_ok());
    }

    #[test]
    fn test_sanitize_revision_arg_rules() {
        assert!(sanitize_revision_arg("abc123").is_ok());
        assert!(sanitize_revision_arg("HEAD").is_ok());
        assert!(sanitize_revision_arg("uploads/user-1-1724").is_ok());
        assert!(sanitize_revision_arg("-oProxyCommand=x").is_err());
        assert!(sanitize_revision_arg("a b").is_err());
        assert!(sanitize_revision_arg("").is_err());
    }

    #[test]
    fn test_rev_cache_path_rejects_bad_revision_segments() {
        let dir = tempfile::tempdir().unwrap();
        assert!(rev_cache_path(dir.path(), 1, "../evil", "x.txt".as_ref()).is_err());
        assert!(rev_cache_path(dir.path(), 1, "a/b", "x.txt".as_ref()).is_err());
        assert!(rev_cache_path(dir.path(), 1, "..", "x.txt".as_ref()).is_err());
        assert!(rev_cache_path(dir.path(), 1, "abc123", "x.txt".as_ref()).is_ok());
    }

    #[test]
    fn test_repo_class_default_is_native() {
        assert_eq!(RepoClass::default(), RepoClass::Native);
        // serde-tagged roundtrip
        let native = serde_json::json!({ "type": "native" });
        assert_eq!(
            serde_json::from_value::<RepoClass>(native).unwrap(),
            RepoClass::Native
        );
        let mirror = serde_json::json!({ "type": "mirror", "upstream_url": "https://x/y.git" });
        assert_eq!(
            serde_json::from_value::<RepoClass>(mirror).unwrap(),
            RepoClass::Mirror {
                upstream_url: "https://x/y.git".into()
            }
        );
    }

    #[test]
    fn test_lore_repo_read_only() {
        let base = |class: RepoClass| LoreRepo {
            id: LoreRepoId::new(),
            channel_id: 1,
            lore_server_url: "lore://localhost:1".into(),
            repo_name: "r".into(),
            working_tree: PathBuf::from("/tmp/wabi-lore-test"),
            created_by: 0,
            created_at: chrono::Utc::now(),
            class,
            auto_branch_on_upload: false,
            imported_from: None,
        };
        assert!(!base(RepoClass::Native).read_only());
        assert!(base(RepoClass::Mirror {
            upstream_url: "https://x/y.git".into()
        })
        .read_only());
    }

    #[test]
    fn test_repo_class_defaults_in_json() {
        // Old repo metadata (no `class`) deserializes as Native.
        let repo_json = serde_json::json!({
            "id": "00000000-0000-0000-0000-000000000000",
            "channel_id": 1,
            "lore_server_url": "lore://localhost:1",
            "repo_name": "r",
            "working_tree": "/tmp/wabi-lore-test",
            "created_by": 0,
            "created_at": "2026-01-01T00:00:00Z"
        });
        let repo: LoreRepo = serde_json::from_value(repo_json).unwrap();
        assert_eq!(repo.class, RepoClass::Native);
        assert!(!repo.auto_branch_on_upload);
        assert!(repo.imported_from.is_none());
    }

    #[test]
    fn test_sanitize_username() {
        assert_eq!(sanitize_username(42), "user-42");
        // '-' is an allowed char, so negative ids pass through harmlessly.
        assert_eq!(sanitize_username(-7), "user--7");
    }

    #[test]
    fn test_slugify_repo_name() {
        assert_eq!(slugify_repo_name("Wabi"), "wabi");
        assert_eq!(slugify_repo_name("My Project!"), "my-project");
        // Separator runs collapse; leading/trailing junk trims away.
        assert_eq!(slugify_repo_name("  --Audio -- Assets-- "), "audio-assets");
        // Unicode falls back to separators, never panics.
        assert_eq!(slugify_repo_name("日本語プロジェクト"), "");
        assert_eq!(slugify_repo_name("!!!"), "");
    }

    #[tokio::test]
    async fn test_walk_working_tree_files() {
        let tmp = tempfile::tempdir().unwrap();
        // Furniture is hidden; nested files come back as POSIX rel paths.
        tokio::fs::create_dir_all(tmp.path().join(".lore")).await.unwrap();
        tokio::fs::create_dir_all(tmp.path().join("src/deep")).await.unwrap();
        tokio::fs::write(tmp.path().join(".wabi-repo.json"), b"{}")
            .await
            .unwrap();
        for f in ["README.md", ".wabiignore", "src/hello.rs", "src/deep/x.txt"] {
            tokio::fs::write(tmp.path().join(f), b"x").await.unwrap();
        }
        // A symlink must not be followed or listed.
        #[cfg(unix)]
        tokio::fs::symlink("/etc/hostname", tmp.path().join("escape"))
            .await
            .ok();

        let mut paths = walk_working_tree_files(tmp.path()).await;
        paths.sort();
        assert_eq!(
            paths,
            vec![
                "README.md".to_string(),
                "src/deep/x.txt".to_string(),
                "src/hello.rs".to_string(),
            ]
        );
    }

    /// The list used to open every file on every call. Only a file that
    /// changed may cost anything: here one that nobody can open any more is
    /// still listed, because its size and time are known.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_list_opens_only_files_that_changed() {
        use std::os::unix::fs::PermissionsExt;
        let data = tempfile::tempdir().unwrap();
        let (service, _) = stub_service(data.path(), "exit 0").await;
        let repo = service.create_repo(42, 1, "r").await.unwrap();
        let tree = repo.working_tree;
        std::fs::create_dir_all(tree.join("b/deep")).unwrap();
        for (name, held) in [("a.txt", "one"), ("b/deep/c.txt", "two"), ("z.txt", "three")] {
            std::fs::write(tree.join(name), held).unwrap();
        }
        let listed = |files: Vec<LoreFileInfo>| files.into_iter().map(|file| (file.path, file.size, file.etag.unwrap())).collect::<Vec<_>>();
        let row = |path: &str, held: &str| (path.to_string(), held.len() as u64, etag_for_bytes(held.as_bytes()));
        let first = listed(service.list_files(42, None).await.unwrap());
        assert_eq!(first, [row("a.txt", "one"), row("b/deep/c.txt", "two"), row("z.txt", "three")]);

        std::fs::set_permissions(tree.join("a.txt"), std::fs::Permissions::from_mode(0o000)).unwrap();
        assert_eq!(listed(service.list_files(42, None).await.unwrap()), first, "an unchanged file was opened again");

        std::fs::write(tree.join("z.txt"), "three and more").unwrap();
        std::fs::remove_file(tree.join("b/deep/c.txt")).unwrap();
        assert_eq!(listed(service.list_files(42, None).await.unwrap()), [row("a.txt", "one"), row("z.txt", "three and more")]);
        assert_eq!(service.etag_cache.0.lock().unwrap()[&42].len(), 2, "a deleted file stayed in memory");

        // Asking for one folder must not make the server forget the others.
        assert_eq!(listed(service.list_files(42, Some("z")).await.unwrap()), [row("z.txt", "three and more")]);
        assert_eq!(service.etag_cache.0.lock().unwrap()[&42].len(), 2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_list_skips_ignored_folders_but_finds_what_a_pattern_brings_back() {
        let data = tempfile::tempdir().unwrap();
        let (service, _) = stub_service(data.path(), "exit 0").await;
        let tree = service.create_repo(42, 1, "r").await.unwrap().working_tree;
        for name in ["src/main.rs", "node_modules/a/index.js", "logs/deep/old.log", "logs/deep/keep.log"] {
            std::fs::create_dir_all(tree.join(name).parent().unwrap()).unwrap();
            std::fs::write(tree.join(name), "x").unwrap();
        }
        let names = |files: Vec<LoreFileInfo>| files.into_iter().map(|file| file.path).collect::<Vec<_>>();

        std::fs::write(tree.join(".wabiignore"), "node_modules/\nlogs/\n").unwrap();
        assert_eq!(names(service.list_files(42, None).await.unwrap()), ["src/main.rs"]);

        // The filter tells versions of its file apart by whole seconds, so a new one has to look.
        service.ignore_filters.write().unwrap().clear();
        std::fs::write(tree.join(".wabiignore"), "node_modules/\n*.log\n!keep.log\n").unwrap();
        assert_eq!(names(service.list_files(42, None).await.unwrap()), ["logs/deep/keep.log", "src/main.rs"]);
    }

    #[tokio::test]
    async fn a_mirror_lists_files_with_any_name() {
        let data = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        for name in ["caf\u{e9}.txt", "two words.txt", "say \"hi\".txt", "sub/\u{65e5}\u{672c}.md"] {
            std::fs::create_dir_all(source.path().join(name).parent().unwrap()).unwrap();
            std::fs::write(source.path().join(name), name).unwrap();
        }
        fixture_git_repo(source.path()).await;
        let service = LoreService::new(LoreConfig { lore_data_dir: data.path().to_path_buf(), ..LoreConfig::default() });
        let repo = service.register_external_mirror(42, 1, "Source", source.path().to_str().unwrap()).await.unwrap();
        let files = service.list_files(42, None).await.unwrap();
        // Nobody committed this one, so it is not part of the project.
        std::fs::write(repo.working_tree.join(".mirror-cache/stray.txt"), "x").unwrap();
        let again = service.list_files(42, None).await.unwrap();
        for files in [files, again] {
            assert_eq!(
                files.iter().map(|file| (file.path.as_str(), file.etag.clone().unwrap())).collect::<Vec<_>>(),
                ["caf\u{e9}.txt", "say \"hi\".txt", "sub/\u{65e5}\u{672c}.md", "two words.txt"].map(|name| (name, etag_for_bytes(name.as_bytes())))
            );
        }
    }

    /// Somebody closes the page while the server makes the list. The next
    /// upload has to wait for the worker, or it changes a file under its hands.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_list_nobody_waits_for_keeps_writers_out_until_it_is_done() {
        let data = tempfile::tempdir().unwrap();
        let (service, _) = stub_service(data.path(), "exit 0").await;
        let tree = service.create_repo(42, 1, "r").await.unwrap().working_tree;
        std::fs::write(tree.join("a.txt"), "one").unwrap();
        // Holding the etags stops the worker in the middle of its work.
        let service = Arc::new(service);
        let etags = service.etag_cache.clone();
        let (locked, is_locked) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let holder = std::thread::spawn(move || {
            let _held = etags.0.lock().unwrap();
            locked.send(()).unwrap();
            released.recv().unwrap();
        });
        is_locked.recv().unwrap();
        let asking = service.clone();
        let request = tokio::spawn(async move { asking.list_files(42, None).await });
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        assert!(service.io_gate.try_lock().is_err(), "the gate opened while the worker was still at it");
        release.send(()).unwrap();
        holder.join().unwrap();
        drop(tokio::time::timeout(std::time::Duration::from_secs(5), service.io_gate.lock()).await.unwrap());
    }

    #[tokio::test]
    async fn test_working_tree_is_pristine() {
        let tmp = tempfile::tempdir().unwrap();
        // Empty tree: pristine.
        tokio::fs::create_dir_all(tmp.path()).await.unwrap();
        assert!(working_tree_is_pristine(tmp.path()).await);

        // Seeded furniture only: still pristine.
        for furniture in [".lore", ".mirror-cache"] {
            tokio::fs::create_dir_all(tmp.path().join(furniture))
                .await
                .unwrap();
        }
        for file in [".wabi-repo.json", ".wabiignore", ".loreignore"] {
            tokio::fs::write(tmp.path().join(file), b"x")
                .await
                .unwrap();
        }
        assert!(working_tree_is_pristine(tmp.path()).await);

        // Furniture inside .lore is ignored wholesale.
        tokio::fs::write(tmp.path().join(".lore/head"), b"x")
            .await
            .unwrap();
        assert!(working_tree_is_pristine(tmp.path()).await);

        // Any user file — even nested, even empty — breaks pristine.
        tokio::fs::create_dir_all(tmp.path().join("src"))
            .await
            .unwrap();
        tokio::fs::write(tmp.path().join("src/hello.rs"), b"fn main() {}")
            .await
            .unwrap();
        assert!(!working_tree_is_pristine(tmp.path()).await);
    }
}
