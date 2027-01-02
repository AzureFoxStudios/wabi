//! Stopped-copy snapshots. Secrets are part of the backup; no live-copy claims.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

type Result<T> = std::result::Result<T, String>;
const MAX_FILES: usize = 100_000;
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub version: u32,
    pub files: BTreeMap<String, String>,
}

pub fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path).map_err(|e| e.to_string())?;
    if !fs::symlink_metadata(path)
        .map_err(|e| e.to_string())?
        .is_dir()
    {
        return Err("Private storage must be a real directory, not a symbolic link".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(())
}
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| e.to_string())?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| e.to_string())
}
fn digest(path: &Path) -> Result<String> {
    // One bad spot on the disk is enough, and then the host has to know which file it is.
    let unreadable = |error: std::io::Error| format!("{} cannot be read: {error}", path.display());
    let mut file = fs::File::open(path).map_err(unreadable)?;
    let mut hash = Sha256::new();
    let mut buf = [0_u8; 64 * 1024];
    loop {
        let len = file.read(&mut buf).map_err(unreadable)?;
        if len == 0 {
            break;
        }
        hash.update(&buf[..len]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
/// The locks of a server that runs, and what stands beside the database without
/// being part of it: copies, a move that was cut off, SQLite's index of its log,
/// and the files from which the database was made. The server deletes those ten
/// days of use after the move, and with them what was deleted since; a backup
/// would keep it.
fn not_in_a_backup(path: &Path) -> bool {
    [
        ".lock",
        "wabidb/.lock",
        ".wabi-secret-publication.lock",
        "wabidb/.wabi-secret-publication.lock",
        "wabidb/before-sqlite",
        "wabidb/copies",
        "wabidb/wabi.sqlite3.new",
        "wabidb/wabi.sqlite3-shm",
    ]
    .iter()
    .any(|candidate| path == Path::new(candidate))
}
fn walk(
    root: &Path,
    relative: &Path,
    files: &mut BTreeMap<String, String>,
    target: Option<&Path>,
) -> Result<()> {
    let here = root.join(relative);
    if !fs::symlink_metadata(&here)
        .map_err(|e| e.to_string())?
        .is_dir()
    {
        return Err("Backup data must be a real directory, not a symbolic link".into());
    }
    if let Some(target) = target {
        private_dir(&target.join(relative))?;
    }
    for entry in fs::read_dir(here).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        let child = relative.join(entry.file_name());
        // These places exactly; an uploaded file of the same name is data.
        if not_in_a_backup(&child) {
            continue;
        }
        if kind.is_dir() {
            walk(root, &child, files, target)?;
        } else if kind.is_file() {
            if files.len() >= MAX_FILES {
                return Err("Snapshot exceeds supported file count".into());
            }
            let name = child
                .to_str()
                .ok_or("Backup contains a non-UTF-8 filename")?
                .replace('\\', "/");
            let hash = digest(&entry.path())?;
            if let Some(target) = target {
                let dest = target.join(&child);
                let mut source = fs::File::open(entry.path()).map_err(|e| e.to_string())?;
                let mut opts = fs::OpenOptions::new();
                opts.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    opts.mode(0o600);
                }
                let mut out = opts.open(&dest).map_err(|e| e.to_string())?;
                std::io::copy(&mut source, &mut out)
                    .and_then(|_| out.sync_all())
                    .map_err(|e| e.to_string())?;
                if digest(&dest)? != hash {
                    return Err("Snapshot copy verification failed".into());
                }
            }
            if files.insert(name, hash).is_some() {
                return Err("Ambiguous backup filename".into());
            }
        } else {
            return Err("Snapshots reject symbolic links and special files".into());
        }
    }
    Ok(())
}
/// Own WabiDB's persistent advisory lock throughout a stopped operation.
/// Diagnostic PID bytes are never used as ownership and the inode is never
/// unlinked. Older root PID locks require explicit operator resolution.
struct SnapshotLease {
    data: PathBuf,
    // `None` only on Windows, between `release_for_rename` and `relocated`.
    lock: Option<fs::File>,
    // Volume serial number and file index of the held lock file.
    #[cfg(windows)]
    identity: (u32, u64),
}
/// Windows equivalent of (dev, inode) for an open file.
#[cfg(windows)]
fn file_identity(file: &fs::File) -> Result<(u32, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: `file` owns an open handle for the duration of the call and
    // `info` is a valid, writable BY_HANDLE_FILE_INFORMATION.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok((
        info.dwVolumeSerialNumber,
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}
fn refuse_legacy_lock(data: &Path) -> Result<()> {
    match fs::symlink_metadata(data.join(".lock")) {
        Ok(_) => Err("A legacy Authority lock exists. Stop every old Wabi process and resolve only data/.lock before continuing; do not remove wabidb/.lock.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}
impl SnapshotLease {
    fn acquire(data: &Path) -> Result<Self> {
        refuse_legacy_lock(data)?;
        for dir in [data.to_path_buf(), data.join("wabidb")] {
            let metadata = fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err("Community data must use real directories, not symbolic links".into());
            }
        }
        let path = data.join("wabidb/.lock");
        match fs::symlink_metadata(&path) {
            Ok(metadata) if !metadata.is_file() || metadata.file_type().is_symlink() => {
                return Err("Authority process lock must be a regular file".into());
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
        let mut options = fs::OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lock = options.open(path).map_err(|e| e.to_string())?;
        lock.try_lock().map_err(|_| "The Authority is running or safe locking is unavailable. Stop other Wabi processes; no data was copied or moved.".to_string())?;
        let lease = Self {
            data: data.to_owned(),
            #[cfg(windows)]
            identity: file_identity(&lock)?,
            lock: Some(lock),
        };
        lease.verify()?;
        Ok(lease)
    }
    fn verify(&self) -> Result<()> {
        refuse_legacy_lock(&self.data)?;
        let current =
            fs::symlink_metadata(self.data.join("wabidb/.lock")).map_err(|e| e.to_string())?;
        if !current.is_file() || current.file_type().is_symlink() {
            return Err("Authority process lock is no longer a regular file".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let held = self.held()?.metadata().map_err(|e| e.to_string())?;
            if (held.dev(), held.ino()) != (current.dev(), current.ino()) {
                return Err(
                    "Authority process lock inode changed during the stopped operation".into(),
                );
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if self
                .held()?
                .metadata()
                .map_err(|e| e.to_string())?
                .creation_time()
                != current.creation_time()
            {
                return Err("Authority process lock changed during the stopped operation".into());
            }
        }
        Ok(())
    }
    fn held(&self) -> Result<&fs::File> {
        self.lock
            .as_ref()
            .ok_or_else(|| "Authority process lock is not held".to_string())
    }
    /// Windows refuses to rename a directory while any handle inside it is
    /// open, including this lease's own lock handle. Release it immediately
    /// before such a rename; `relocated` reacquires it at the new path and
    /// requires the same file. Another process can take the lock in this
    /// window: reacquisition then fails and the operation stops with an error.
    /// Unix keeps the handle (and the lock) throughout.
    fn release_for_rename(&mut self) {
        #[cfg(windows)]
        if let Some(lock) = self.lock.take() {
            let _ = lock.unlock();
        }
    }
    #[cfg(windows)]
    fn reacquire(&mut self) -> Result<()> {
        let path = self.data.join("wabidb/.lock");
        let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err("Authority process lock is no longer a regular file".into());
        }
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .map_err(|e| e.to_string())?;
        lock.try_lock().map_err(|_| {
            format!(
                "Another process took the Authority lock while its folder was being moved; the folder is now at {}. Stop other Wabi processes before continuing.",
                self.data.display()
            )
        })?;
        if file_identity(&lock)? != self.identity {
            return Err("Authority process lock changed while its folder was being moved".into());
        }
        self.lock = Some(lock);
        Ok(())
    }
    fn relocated(&mut self, from: &Path, to: &Path) -> Result<()> {
        let relative = self.data.strip_prefix(from).map_err(|e| e.to_string())?;
        self.data = to.join(relative);
        #[cfg(windows)]
        if self.lock.is_none() {
            self.reacquire()?;
        }
        self.verify()
    }
}
impl Drop for SnapshotLease {
    fn drop(&mut self) {
        // Closing a handle releases ownership, including after a crash. Unlock
        // explicitly too, avoiding an inherited descriptor delaying release.
        if let Some(lock) = &self.lock {
            let _ = lock.unlock();
        }
    }
}

pub fn snapshot(data: &Path, destination: &Path) -> Result<()> {
    let lease = SnapshotLease::acquire(data)?;
    // Exclusive creation avoids merging with or removing another process's data.
    fs::create_dir(destination).map_err(|e| format!("Cannot create snapshot: {e}"))?;
    private_dir(destination)?;
    let result = (|| {
        let mut files = BTreeMap::new();
        walk(
            data,
            Path::new(""),
            &mut files,
            Some(&destination.join("data")),
        )?;
        for key in ["jwt_secret", "wabidb/root_key"] {
            if !files.contains_key(key) {
                return Err(format!(
                    "Cannot snapshot: missing durable identity file {key}"
                ));
            }
        }
        if !has_a_database(data) {
            return Err("Cannot snapshot: the database (wabidb/wabi.sqlite3) is missing or empty. Keep the snapshots you have".into());
        }
        lease.verify()?;
        let manifest = Manifest { version: 1, files };
        write_private(
            &destination.join("manifest.json"),
            &serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?,
        )?;
        lease.verify()
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(destination);
    }
    result
}
/// The manifest is what versions from before the database had. For them
/// `projections` is a folder; a file with this name says that there was a database.
fn has_a_database(data: &Path) -> bool {
    let folder = data.join("wabidb");
    let length = |name: &str| fs::metadata(folder.join(name)).map_or(0, |found| found.len());
    length("wabi.sqlite3") > 0 || (length("storage-manifest.json") > 0 && !folder.join("projections").is_file())
}
fn verified_manifest(snapshot: &Path) -> Result<Manifest> {
    let metadata =
        fs::symlink_metadata(snapshot.join("manifest.json")).map_err(|e| e.to_string())?;
    if !metadata.is_file() || metadata.len() > 32 * 1024 * 1024 {
        return Err("Invalid snapshot manifest".into());
    }
    let mut manifest: Manifest = serde_json::from_slice(
        &fs::read(snapshot.join("manifest.json")).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    if manifest.version != 1 {
        return Err("Unsupported snapshot version".into());
    }
    // Earlier version-1 snapshots may list secret-publication coordination
    // files. They contain no community data and must not be restored as leases.
    manifest
        .files
        .retain(|path, _| !not_in_a_backup(Path::new(path)));
    let mut actual = BTreeMap::new();
    walk(&snapshot.join("data"), Path::new(""), &mut actual, None)?;
    if actual != manifest.files {
        return Err("Snapshot is damaged or has unlisted files; nothing was restored".into());
    }
    if !actual.contains_key("jwt_secret") || !actual.contains_key("wabidb/root_key") {
        return Err("Snapshot is missing community identity keys".into());
    }
    Ok(manifest)
}
pub fn validate(snapshot: &Path) -> Result<()> {
    verified_manifest(snapshot).map(|_| ())
}
fn copy_verified(snapshot: &Path, staging: &Path, manifest: &Manifest) -> Result<()> {
    // Own staging only after exclusive creation succeeds.
    fs::create_dir(staging).map_err(|e| format!("Cannot create restore staging: {e}"))?;
    let result = (|| {
        private_dir(staging)?;
        let mut files = BTreeMap::new();
        walk(
            &snapshot.join("data"),
            Path::new(""),
            &mut files,
            Some(staging),
        )?;
        // A consistent copy is not enough: compare with the original manifest.
        if files != manifest.files {
            return Err("Snapshot changed while restoring; original data was not replaced".into());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(staging);
    }
    result
}
pub fn restore_copy(snapshot: &Path, staging: &Path) -> Result<()> {
    let manifest = verified_manifest(snapshot)?;
    copy_verified(snapshot, staging, &manifest)
}

/// Replace the restored tree's token signing key with a new random one, so
/// every sign-in issued before the restore (including ones revoked since the
/// snapshot) stops working. The community identity (wabidb/root_key) stays.
fn replace_signing_key(tree: &Path) -> Result<()> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|e| format!("Cannot obtain secure randomness for the sign-in key: {e}"))?;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let path = tree.join("jwt_secret");
    fs::remove_file(&path).map_err(|e| e.to_string())?;
    write_private(&path, hex.as_bytes())?;
    #[cfg(unix)]
    fs::File::open(tree)
        .and_then(|dir| dir.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// The file `wabi-server` looks for at start (`RESTORE_SIGN_OUT_MARKER` in
/// its `instance_archive`): it signs every account out through its revocation
/// list before serving, then removes the file. The new key alone does not end
/// Lore connect tokens (`wabi-sync` logins), which are not signed with it.
const SIGN_OUT_MARKER: &str = "signed-out-on-restore";

/// The marker's line with the time of the restore, as `wabi-server` reads it
/// (`RESTORE_SIGN_OUT_TIME_PREFIX`): every sign-in up to that time ends, also when
/// the server's clock is behind. `scripts/tests/test_sign_out_marker_format.py`
/// fails when the two drift apart.
const SIGN_OUT_TIME_PREFIX: &str = "not-before-unix-seconds: ";
/// 2020 to 2100, as in `wabi-server`: a time outside comes from a clock that is
/// plainly wrong, and the server ignores it.
const PLAUSIBLE_TIMES: std::ops::RangeInclusive<u64> = 1_577_836_800..=4_102_444_800;

/// Write the marker into a restore's private staging copy. A snapshot can carry a
/// marker that was never applied (its later time stays), or a folder or link under
/// that name, which is replaced. Never call this on a live data folder.
fn write_sign_out_marker(staging: &Path) -> Result<()> {
    let path = staging.join(SIGN_OUT_MARKER);
    let mut earlier = None;
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_dir() => fs::remove_dir_all(&path),
        Ok(metadata) => {
            if metadata.is_file() {
                earlier = marker_time(&path);
            }
            fs::remove_file(&path)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
    .map_err(|e| e.to_string())?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_secs())
        .ok()
        .filter(|time| PLAUSIBLE_TIMES.contains(time));
    let mut text = String::from("sign everyone out at the next start\n");
    if let Some(time) = now.max(earlier) {
        text.push_str(&format!("{SIGN_OUT_TIME_PREFIX}{time}\n"));
    }
    write_private(&path, text.as_bytes())?;
    // It holds no secret, and the server must be able to read it.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).map_err(|e| e.to_string())?;
        fs::File::open(staging)
            .and_then(|dir| dir.sync_all())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The latest plausible time a marker names; `None` when it names none or cannot
/// be read.
fn marker_time(path: &Path) -> Option<u64> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(4096)
        .read_to_end(&mut bytes)
        .ok()?;
    String::from_utf8_lossy(&bytes)
        .lines()
        .filter_map(|line| line.trim_end().strip_prefix(SIGN_OUT_TIME_PREFIX))
        .filter(|text| text.bytes().all(|byte| byte.is_ascii_digit()))
        .filter_map(|text| text.parse().ok())
        .filter(|time| PLAUSIBLE_TIMES.contains(time))
        .max()
}

/// Cut off push for every device registered before the restore (owner's
/// answers 12 and 42): the snapshot's `web_push.json` keeps its server (VAPID)
/// keys and members' settings, and loses its device list, so a device signed
/// out or banned after the snapshot is not brought back. A file the server
/// could not read is removed (it would set it aside and start fresh anyway;
/// the snapshot keeps the original).
fn drop_push_devices(tree: &Path) -> Result<()> {
    let path = tree.join("web_push.json");
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    let rewritten = match serde_json::from_slice::<serde_json::Value>(&bytes) {
        Ok(serde_json::Value::Object(mut file)) => {
            file.insert(
                "subscriptions".into(),
                serde_json::Value::Object(Default::default()),
            );
            Some(serde_json::to_vec_pretty(&file).map_err(|e| e.to_string())?)
        }
        _ => None,
    };
    fs::remove_file(&path).map_err(|e| e.to_string())?;
    if let Some(bytes) = rewritten {
        write_private(&path, &bytes)?;
    }
    #[cfg(unix)]
    fs::File::open(tree)
        .and_then(|dir| dir.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Keep current and replacement advisory leases held through tree publication.
/// A restore never renames a possibly live community or removes its original.
pub fn install_restore(
    snapshot: &Path,
    data: &Path,
    staging: &Path,
    original: &Path,
) -> Result<bool> {
    install_restore_with(snapshot, data, staging, original, |_| {})
}

/// What a restored copy gets before it may replace the live data (owner's
/// answers 12 and 42): everyone is signed out, and no device registered before
/// the restore gets notifications. Each failure says which step it was and why.
fn sign_out_restored_copy(staging: &Path) -> Result<()> {
    write_sign_out_marker(staging).map_err(|e| {
        format!("Could not leave the sign-out marker for the restored community: {e}; nothing was replaced")
    })?;
    replace_signing_key(staging).map_err(|e| {
        format!("Could not write a new sign-in key for the restored community: {e}; nothing was replaced")
    })?;
    drop_push_devices(staging).map_err(|e| {
        format!("Could not turn off notifications for devices signed in before the restore: {e}; nothing was replaced")
    })
}

/// `copied` runs on the private copy before it is changed; tests use it to
/// make one step fail.
fn install_restore_with(
    snapshot: &Path,
    data: &Path,
    staging: &Path,
    original: &Path,
    copied: impl FnOnce(&Path),
) -> Result<bool> {
    if original.exists() {
        return Err("The restore preservation folder already exists".into());
    }
    let had_data = data.exists();
    let mut lease = if had_data {
        Some(SnapshotLease::acquire(data)?)
    } else {
        None
    };
    restore_copy(snapshot, staging)?;
    copied(staging);
    // The snapshot and the preserved before-restore copy keep their own keys.
    if let Err(error) = sign_out_restored_copy(staging) {
        let _ = fs::remove_dir_all(staging);
        return Err(error);
    }
    // Hold the replacement's own inode before publishing it at the live path.
    let mut staged_lease = SnapshotLease::acquire(staging)?;
    if had_data {
        lease.as_ref().unwrap().verify()?;
        lease.as_mut().unwrap().release_for_rename();
        fs::rename(data, original).map_err(|e| {
            format!(
                "Could not preserve the current community; copied backup is kept at {}: {e}",
                staging.display()
            )
        })?;
        lease.as_mut().unwrap().relocated(data, original)?;
    }
    staged_lease.verify()?;
    staged_lease.release_for_rename();
    if let Err(error) = fs::rename(staging, data) {
        if had_data {
            lease.as_mut().unwrap().release_for_rename();
            fs::rename(original, data).map_err(|rollback| format!("Restore failed ({error}); the original is kept at {} and the backup copy at {}. Could not move the original back: {rollback}", original.display(), staging.display()))?;
            lease.as_mut().unwrap().relocated(original, data)?;
        }
        return Err(format!(
            "Restore could not be installed; the original community was kept. {error}"
        ));
    }
    staged_lease.relocated(staging, data)?;
    if let Some(lease) = &lease {
        lease.verify()?;
    }
    Ok(had_data)
}

/// Undo a failed restore only after owning both trees' actual advisory locks.
/// A live owner or unresolved legacy root lock prevents any data relocation.
pub fn rollback_restore(data: &Path, original: &Path, failed: &Path, had_data: bool) -> Result<()> {
    if failed.exists() {
        return Err("The failed-restore preservation folder already exists".into());
    }
    let mut restored_lease = SnapshotLease::acquire(data)?;
    let mut original_lease = if had_data {
        Some(SnapshotLease::acquire(original)?)
    } else {
        None
    };
    restored_lease.verify()?;
    if let Some(lease) = &original_lease {
        lease.verify()?;
    }
    restored_lease.release_for_rename();
    fs::rename(data, failed).map_err(|e| e.to_string())?;
    restored_lease.relocated(data, failed)?;
    if had_data {
        original_lease.as_mut().unwrap().release_for_rename();
        fs::rename(original, data).map_err(|e| {
            format!(
                "The original is still preserved at {}: {e}",
                original.display()
            )
        })?;
        original_lease.as_mut().unwrap().relocated(original, data)?;
    }
    Ok(())
}
pub fn checked_snapshot(root: &Path, id: &str) -> Result<PathBuf> {
    if id.is_empty() || id.len() > 80 || !id.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Err("Invalid snapshot identifier".into());
    }
    let path = root.join(id);
    if !fs::symlink_metadata(&path)
        .map_err(|e| e.to_string())?
        .is_dir()
    {
        return Err("Snapshot is not a directory".into());
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Temporary(PathBuf);
    impl Temporary {
        fn new() -> Self {
            // Coarse clocks (macOS) can repeat a nanosecond reading across
            // parallel tests; the counter keeps every directory unique.
            static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "wabi-snapshot-{}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            private_dir(&path).unwrap();
            Self(path)
        }
        fn data(&self) -> PathBuf {
            let data = self.0.join("data");
            private_dir(&data.join("wabidb")).unwrap();
            write_private(&data.join("jwt_secret"), b"jwt-identity").unwrap();
            write_private(&data.join("wabidb/root_key"), b"root-identity").unwrap();
            write_private(&data.join("wabidb/storage-manifest.json"), b"{}").unwrap();
            data
        }
    }
    impl Drop for Temporary {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn snapshot_restores_identity_and_rejects_tampering() {
        let t = Temporary::new();
        let data = t.data();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        assert!(!data.join(".lock").exists());
        assert!(!backup.join("data/wabidb/.lock").exists());
        let dest = t.0.join("restore");
        restore_copy(&backup, &dest).unwrap();
        assert_eq!(fs::read(dest.join("jwt_secret")).unwrap(), b"jwt-identity");
        assert_eq!(
            fs::read(dest.join("wabidb/root_key")).unwrap(),
            b"root-identity"
        );
        fs::write(backup.join("data/wabidb/root_key"), b"damaged").unwrap();
        assert!(validate(&backup).is_err());
        assert!(restore_copy(&backup, &t.0.join("untouched")).is_err());
        assert!(!t.0.join("untouched").exists());
    }
    #[test]
    fn refuses_os_owned_writer_and_unsafe_ids() {
        let t = Temporary::new();
        let data = t.data();
        write_private(&data.join("wabidb/.lock"), b"diagnostic-only").unwrap();
        let writer = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(data.join("wabidb/.lock"))
            .unwrap();
        writer.try_lock().unwrap();
        assert!(snapshot(&data, &t.0.join("1")).is_err());
        assert!(!t.0.join("1").exists());
        assert!(!data.join(".lock").exists());
        assert!(checked_snapshot(&t.0, "../data").is_err());
        assert!(checked_snapshot(&t.0, "").is_err());
    }
    #[test]
    fn stopped_persistent_lock_is_preserved_with_diagnostic_bytes() {
        let t = Temporary::new();
        let data = t.data();
        let path = data.join("wabidb/.lock");
        let diagnostic = std::process::id().to_string();
        write_private(&path, diagnostic.as_bytes()).unwrap();
        #[cfg(unix)]
        let before = {
            use std::os::unix::fs::MetadataExt;
            let metadata = fs::metadata(&path).unwrap();
            (metadata.dev(), metadata.ino())
        };
        snapshot(&data, &t.0.join("1")).unwrap();
        snapshot(&data, &t.0.join("2")).unwrap();
        assert_eq!(fs::read(&path).unwrap(), diagnostic.as_bytes());
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let metadata = fs::metadata(&path).unwrap();
            assert_eq!((metadata.dev(), metadata.ino()), before);
        }
        // Neither diagnostic PID text nor file presence means a live owner.
        let writer = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        writer.try_lock().unwrap();
    }
    #[test]
    fn lease_blocks_competing_writer_and_keeps_ownership_after_relocation() {
        let t = Temporary::new();
        let data = t.data();
        let mut lease = SnapshotLease::acquire(&data).unwrap();
        let contender = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(data.join("wabidb/.lock"))
            .unwrap();
        assert!(contender.try_lock().is_err());
        let original = t.0.join("original");
        // Windows cannot rename a directory while any handle inside it is
        // open, so the contender cannot be held across the move there; the
        // moved contender below checks the same ownership at the new path.
        #[cfg(windows)]
        drop(contender);
        lease.release_for_rename();
        fs::rename(&data, &original).unwrap();
        lease.relocated(&data, &original).unwrap();
        #[cfg(not(windows))]
        assert!(contender.try_lock().is_err());
        let moved_contender = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(original.join("wabidb/.lock"))
            .unwrap();
        assert!(moved_contender.try_lock().is_err());
        drop(lease);
        assert!(original.join("wabidb/.lock").is_file());
        moved_contender.try_lock().unwrap();
    }
    #[test]
    fn legacy_root_lock_refuses_snapshot_restore_and_is_never_removed() {
        let t = Temporary::new();
        let data = t.data();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        write_private(&data.join(".lock"), b"unresolved-legacy-pid").unwrap();
        assert!(snapshot(&data, &t.0.join("2")).is_err());
        assert!(
            install_restore(&backup, &data, &t.0.join("staging"), &t.0.join("original")).is_err()
        );
        assert_eq!(
            fs::read(data.join(".lock")).unwrap(),
            b"unresolved-legacy-pid"
        );
        assert!(!t.0.join("2").exists());
        assert!(!t.0.join("staging").exists());
        assert!(!t.0.join("original").exists());
    }
    #[cfg(unix)]
    #[test]
    fn lease_verification_refuses_changed_inode_without_unlinking_either() {
        use std::os::unix::fs::MetadataExt;
        let t = Temporary::new();
        let data = t.data();
        let lease = SnapshotLease::acquire(&data).unwrap();
        let path = data.join("wabidb/.lock");
        let inode = fs::metadata(&path).unwrap().ino();
        let moved = data.join("wabidb/displaced-lock");
        fs::rename(&path, &moved).unwrap();
        write_private(&path, b"replacement").unwrap();
        assert!(lease.verify().is_err());
        drop(lease);
        assert_eq!(fs::metadata(&moved).unwrap().ino(), inode);
        assert_eq!(fs::read(&path).unwrap(), b"replacement");
    }
    #[cfg(unix)]
    #[test]
    fn engine_lock_symlink_is_rejected_without_touching_its_target() {
        let t = Temporary::new();
        let data = t.data();
        let target = t.0.join("unrelated");
        write_private(&target, b"untouched").unwrap();
        std::os::unix::fs::symlink(&target, data.join("wabidb/.lock")).unwrap();
        assert!(snapshot(&data, &t.0.join("1")).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"untouched");
        assert!(fs::symlink_metadata(data.join("wabidb/.lock"))
            .unwrap()
            .file_type()
            .is_symlink());
    }
    #[test]
    fn rollback_refuses_live_restored_or_original_tree_without_moving_either() {
        let t = Temporary::new();
        let data = t.data();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        let original = t.0.join("original");
        install_restore(&backup, &data, &t.0.join("staging"), &original).unwrap();
        let failed = t.0.join("failed");
        for root in [&data, &original] {
            let writer = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(root.join("wabidb/.lock"))
                .unwrap();
            writer.try_lock().unwrap();
            assert!(rollback_restore(&data, &original, &failed, true).is_err());
            assert!(data.join("jwt_secret").is_file());
            assert!(original.join("jwt_secret").is_file());
            assert!(!failed.exists());
            // Dropping it is not enough: a program another test is just starting
            // can hold a copy of this handle, and with it the lock, for a moment.
            writer.unlock().unwrap();
        }
        rollback_restore(&data, &original, &failed, true).unwrap();
        assert!(data.join("wabidb/.lock").is_file());
        assert!(failed.join("wabidb/.lock").is_file());
    }
    #[test]
    fn changed_source_during_restore_is_rejected_and_cleaned_up() {
        let t = Temporary::new();
        let data = t.data();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        let manifest = verified_manifest(&backup).unwrap();
        fs::write(
            backup.join("data/wabidb/root_key"),
            b"changed-after-validation",
        )
        .unwrap();
        let staging = t.0.join("staging");
        assert!(copy_verified(&backup, &staging, &manifest).is_err());
        assert!(!staging.exists());
        assert_eq!(
            fs::read(data.join("wabidb/root_key")).unwrap(),
            b"root-identity"
        );
    }
    #[test]
    fn existing_destinations_are_never_overwritten_or_removed() {
        let t = Temporary::new();
        let data = t.data();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        let manifest = fs::read(backup.join("manifest.json")).unwrap();
        assert!(snapshot(&data, &backup).is_err());
        assert_eq!(fs::read(backup.join("manifest.json")).unwrap(), manifest);
        let staging = t.0.join("staging");
        private_dir(&staging).unwrap();
        fs::write(staging.join("keep"), b"unrelated").unwrap();
        assert!(restore_copy(&backup, &staging).is_err());
        assert_eq!(fs::read(staging.join("keep")).unwrap(), b"unrelated");
    }
    #[test]
    fn uploaded_lock_filenames_are_data_not_runtime_leases() {
        let t = Temporary::new();
        let data = t.data();
        let backup = t.0.join("1");
        private_dir(&data.join("uploads")).unwrap();
        write_private(&data.join("uploads/.lock"), b"user-upload").unwrap();
        write_private(
            &data.join("uploads/.wabi-secret-publication.lock"),
            b"user-upload-publication-name",
        )
        .unwrap();
        write_private(
            &data.join(".wabi-secret-publication.lock"),
            b"runtime-publication-lock",
        )
        .unwrap();
        write_private(
            &data.join("wabidb/.wabi-secret-publication.lock"),
            b"runtime-db-publication-lock",
        )
        .unwrap();
        snapshot(&data, &backup).unwrap();
        restore_copy(&backup, &t.0.join("restore")).unwrap();
        assert_eq!(
            fs::read(t.0.join("restore/uploads/.lock")).unwrap(),
            b"user-upload"
        );
        assert_eq!(
            fs::read(t.0.join("restore/uploads/.wabi-secret-publication.lock")).unwrap(),
            b"user-upload-publication-name"
        );
        assert!(!t.0.join("restore/.wabi-secret-publication.lock").exists());
        assert!(!t
            .0
            .join("restore/wabidb/.wabi-secret-publication.lock")
            .exists());
        assert!(data.join(".wabi-secret-publication.lock").is_file());
        assert!(data.join("wabidb/.wabi-secret-publication.lock").is_file());
    }
    /// What was deleted since the move would come back with them.
    #[test]
    fn a_backup_has_the_database_and_not_what_stands_beside_it() {
        let t = Temporary::new();
        let (data, backup) = (t.data(), t.0.join("1"));
        let left_out = ["before-sqlite/streams/log", "copies/a.sqlite3", "wabi.sqlite3.new", "wabi.sqlite3-shm"];
        let taken = ["wabi.sqlite3", "wabi.sqlite3-wal", "uploads/copies/a.sqlite3"];
        for name in left_out.iter().chain(&taken) {
            let path = data.join("wabidb").join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            write_private(&path, b"fixture").unwrap();
        }
        snapshot(&data, &backup).unwrap();
        restore_copy(&backup, &t.0.join("restore")).unwrap();
        for (names, there) in [(&left_out[..], false), (&taken[..], true)] {
            for name in names {
                assert_eq!(t.0.join("restore/wabidb").join(name).exists(), there, "{name}");
            }
        }
        assert!(!t.0.join("restore/wabidb/before-sqlite").exists());
    }
    /// It would look like every other snapshot, and one of the good ones would be
    /// deleted for it.
    #[test]
    fn there_is_no_backup_of_a_server_without_its_database() {
        let t = Temporary::new();
        let data = t.data();
        for name in ["storage-manifest.json", "wabi.sqlite3"] {
            let _ = fs::remove_file(data.join("wabidb").join(name));
        }
        for empty in [false, true] {
            if empty {
                fs::write(data.join("wabidb/wabi.sqlite3"), b"").unwrap();
            }
            let backup = t.0.join("1");
            assert!(snapshot(&data, &backup).unwrap_err().contains("wabi.sqlite3"));
            assert!(!backup.exists());
        }
        // An older version was started there by mistake.
        fs::write(data.join("wabidb/projections"), b"the data is in wabi.sqlite3").unwrap();
        fs::write(data.join("wabidb/storage-manifest.json"), b"{}").unwrap();
        assert!(snapshot(&data, &t.0.join("1")).unwrap_err().contains("wabi.sqlite3"));
    }
    #[test]
    fn older_v1_publication_lock_entries_are_readable_but_not_restored() {
        let t = Temporary::new();
        let data = t.data();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        let manifest_path = backup.join("manifest.json");
        let mut manifest: Manifest =
            serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        for name in [
            ".wabi-secret-publication.lock",
            "wabidb/.wabi-secret-publication.lock",
        ] {
            write_private(&backup.join("data").join(name), b"legacy-runtime-metadata").unwrap();
            manifest.files.insert(
                name.into(),
                digest(&backup.join("data").join(name)).unwrap(),
            );
        }
        fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let restore = t.0.join("restore");
        restore_copy(&backup, &restore).unwrap();
        assert_eq!(
            fs::read(restore.join("jwt_secret")).unwrap(),
            b"jwt-identity"
        );
        assert!(!restore.join(".wabi-secret-publication.lock").exists());
        assert!(!restore
            .join("wabidb/.wabi-secret-publication.lock")
            .exists());
    }
    #[test]
    fn restore_preserves_original_and_rollback_keeps_failed_tree() {
        let t = Temporary::new();
        let data = t.data();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        fs::write(data.join("keep-original"), b"new-content").unwrap();
        let original = t.0.join("original");
        assert!(install_restore(&backup, &data, &t.0.join("staging"), &original).unwrap());
        assert!(original.join("keep-original").is_file());
        assert!(!data.join("keep-original").exists());
        assert!(!original.join(".lock").exists());
        let failed = t.0.join("failed");
        rollback_restore(&data, &original, &failed, true).unwrap();
        assert!(data.join("keep-original").is_file());
        assert!(failed.join("jwt_secret").is_file());
        assert!(data.join("wabidb/.lock").is_file());
    }
    /// Each step that signs the restored copy out can fail. The message names
    /// that step and the cause, and the live data and the snapshot stay whole.
    #[test]
    fn a_restore_step_that_fails_is_named_and_changes_nothing() {
        let folder_with_file = |path: PathBuf| {
            private_dir(&path).unwrap();
            write_private(&path.join("inside"), b"x").unwrap();
        };
        type Break<'a> = Box<dyn Fn(&Path) + 'a>;
        let cases: [(&str, Break); 3] = [
            // The copy is gone, so nothing can be written into it.
            ("the sign-out marker", Box::new(|staging| fs::remove_dir_all(staging).unwrap())),
            ("a new sign-in key", Box::new(|staging| {
                fs::remove_file(staging.join("jwt_secret")).unwrap();
                folder_with_file(staging.join("jwt_secret"));
            })),
            ("turn off notifications", Box::new(|staging| folder_with_file(staging.join("web_push.json")))),
        ];
        for (step, break_it) in cases {
            let t = Temporary::new();
            let data = t.data();
            write_private(&data.join("keep"), b"live").unwrap();
            let backup = t.0.join("1");
            snapshot(&data, &backup).unwrap();
            let manifest = fs::read(backup.join("manifest.json")).unwrap();
            let (staging, original) = (t.0.join("staging"), t.0.join("original"));
            let error =
                install_restore_with(&backup, &data, &staging, &original, |copy| break_it(copy)).unwrap_err();
            for named in ["the sign-out marker", "a new sign-in key", "turn off notifications"] {
                assert_eq!(error.contains(named), named == step, "{step}: {error}");
            }
            // "<sentence>: <cause>; nothing was replaced"
            let cause = error.strip_suffix("; nothing was replaced").and_then(|text| text.split_once(": ")).unwrap().1;
            assert!(!cause.trim().is_empty(), "{error}");
            assert!(!staging.exists(), "{step}: the copy is left behind");
            assert!(!original.exists());
            assert_eq!(fs::read(data.join("jwt_secret")).unwrap(), b"jwt-identity");
            assert_eq!(fs::read(data.join("keep")).unwrap(), b"live");
            assert!(!data.join(SIGN_OUT_MARKER).exists());
            validate(&backup).unwrap();
            assert_eq!(fs::read(backup.join("manifest.json")).unwrap(), manifest);
        }
    }
    #[test]
    fn install_restore_writes_a_new_signing_key_and_keeps_the_snapshot() {
        let t = Temporary::new();
        let data = t.data();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        let original = t.0.join("original");
        assert!(install_restore(&backup, &data, &t.0.join("staging"), &original).unwrap());
        let key = fs::read(data.join("jwt_secret")).unwrap();
        assert_ne!(key, b"jwt-identity");
        assert_eq!(key.len(), 64);
        assert!(key
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(data.join("jwt_secret"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // The snapshot and the before-restore copy keep their own key.
        assert_eq!(
            fs::read(backup.join("data/jwt_secret")).unwrap(),
            b"jwt-identity"
        );
        validate(&backup).unwrap();
        assert_eq!(
            fs::read(original.join("jwt_secret")).unwrap(),
            b"jwt-identity"
        );
        // The community identity does not change.
        assert_eq!(
            fs::read(data.join("wabidb/root_key")).unwrap(),
            fs::read(original.join("wabidb/root_key")).unwrap()
        );
        // The server also signs everyone out at its first start (Lore connect
        // tokens are not signed with jwt_secret); the snapshot and the
        // before-restore copy carry no such marker.
        let marker = fs::symlink_metadata(data.join("signed-out-on-restore")).unwrap();
        assert!(marker.is_file() && !marker.file_type().is_symlink());
        assert!(!backup.join("data/signed-out-on-restore").exists());
        assert!(!original.join("signed-out-on-restore").exists());
        // A second restore of the same snapshot writes yet another key.
        let second = t.0.join("second");
        let (staging2, original2) = (t.0.join("staging2"), t.0.join("original2"));
        assert!(!install_restore(&backup, &second, &staging2, &original2).unwrap());
        let second_key = fs::read(second.join("jwt_secret")).unwrap();
        assert_ne!(second_key, key);
        assert_ne!(second_key, b"jwt-identity");
        assert_eq!(second_key.len(), 64);
    }
    fn unix_now() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
    }
    /// A restore always ends with the two lines the server reads, whatever the
    /// snapshot held under the marker's name.
    #[test]
    fn install_restore_writes_a_timed_marker_over_anything_in_its_place() {
        let line = "sign everyone out at the next start\n";
        let later = unix_now() + 86_400;
        for (case, old) in [
            ("nothing", None),
            ("folder", None),
            ("one line", Some(line.to_string())),
            ("other lines", Some(format!("{line}clock-behind-starts: 2\nnot-before-unix-seconds: 1700000000\n"))),
            ("a later time", Some(format!("{line}not-before-unix-seconds: {later}\n"))),
            ("a wild time", Some(format!("{line}not-before-unix-seconds: 99999999999\n"))),
        ] {
            let t = Temporary::new();
            let data = t.data();
            let marker = data.join("signed-out-on-restore");
            if case == "folder" {
                fs::create_dir(&marker).unwrap();
                fs::write(marker.join("inner"), "x").unwrap();
            } else if let Some(text) = old {
                fs::write(&marker, text).unwrap();
            }
            let backup = t.0.join("1");
            snapshot(&data, &backup).unwrap();
            let before = unix_now();
            install_restore(&backup, &data, &t.0.join("staging"), &t.0.join("original")).unwrap();
            let metadata = fs::symlink_metadata(&marker).unwrap();
            assert!(metadata.is_file(), "{case}");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(metadata.permissions().mode() & 0o777, 0o644, "{case}");
            }
            let text = fs::read_to_string(&marker).unwrap();
            let time = text
                .strip_prefix(line)
                .and_then(|rest| rest.strip_prefix("not-before-unix-seconds: "))
                .and_then(|rest| rest.strip_suffix('\n'))
                .unwrap_or_else(|| panic!("{case}: {text:?}"))
                .parse::<u64>()
                .unwrap();
            if case == "a later time" {
                assert_eq!(time, later);
            } else {
                assert!((before..=unix_now()).contains(&time), "{case}: {time}");
            }
        }
    }
    #[test]
    fn install_restore_drops_push_devices_but_keeps_vapid_keys() {
        let t = Temporary::new();
        let data = t.data();
        let push = serde_json::json!({
            "preferences": {"7": {"directMessages": false, "calls": true}},
            "pushChannels": {"7": ["general"]},
            "vapidPrivatePem": "PEM-PRIVATE",
            "vapidPublicB64": "PUBLIC-B64",
            "vapidSubject": "mailto:owner@example.test",
            "subscriptions": {
                "https://push.example.test/device-1": {
                    "userId": 7, "deviceId": "phone", "endpoint": "https://push.example.test/device-1",
                    "p256dh": "k", "auth": "a", "platform": "web", "userAgent": null,
                    "updatedAtMs": 1, "sessionJti": "jti-1", "sessionIat": 1
                }
            }
        });
        let push_bytes = serde_json::to_vec(&push).unwrap();
        write_private(&data.join("web_push.json"), &push_bytes).unwrap();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        let original = t.0.join("original");
        assert!(install_restore(&backup, &data, &t.0.join("staging"), &original).unwrap());
        let restored: serde_json::Value =
            serde_json::from_slice(&fs::read(data.join("web_push.json")).unwrap()).unwrap();
        // Every device registered before the restore stops getting push.
        assert_eq!(restored["subscriptions"], serde_json::json!({}));
        // The server keys and members' settings stay, so devices can register again.
        for field in ["vapidPrivatePem", "vapidPublicB64", "vapidSubject", "preferences", "pushChannels"] {
            assert_eq!(restored[field], push[field], "{field}");
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(data.join("web_push.json")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // The snapshot and the before-restore copy are unchanged.
        assert_eq!(fs::read(backup.join("data/web_push.json")).unwrap(), push_bytes);
        validate(&backup).unwrap();
        assert_eq!(fs::read(original.join("web_push.json")).unwrap(), push_bytes);
    }
    #[test]
    fn install_restore_removes_an_unreadable_push_file() {
        let t = Temporary::new();
        let data = t.data();
        write_private(&data.join("web_push.json"), b"{not json").unwrap();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        let original = t.0.join("original");
        assert!(install_restore(&backup, &data, &t.0.join("staging"), &original).unwrap());
        assert!(!data.join("web_push.json").exists());
        assert_eq!(fs::read(backup.join("data/web_push.json")).unwrap(), b"{not json");
    }
    #[test]
    fn restore_does_not_move_live_data_even_after_backup_validation() {
        let t = Temporary::new();
        let data = t.data();
        let backup = t.0.join("1");
        snapshot(&data, &backup).unwrap();
        validate(&backup).unwrap();
        fs::write(data.join("wabidb/.lock"), b"another-process").unwrap();
        let writer = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(data.join("wabidb/.lock"))
            .unwrap();
        writer.try_lock().unwrap();
        let original = t.0.join("original");
        let staging = t.0.join("staging");
        assert!(install_restore(&backup, &data, &staging, &original).is_err());
        assert!(data.join("jwt_secret").is_file());
        assert!(!original.exists());
        assert!(!staging.exists());
        // Windows byte-range locks are mandatory: no other handle can read
        // the locked file, so release the live writer before checking bytes.
        #[cfg(windows)]
        drop(writer);
        assert_eq!(
            fs::read(data.join("wabidb/.lock")).unwrap(),
            b"another-process"
        );
    }
    #[cfg(unix)]
    #[test]
    fn private_storage_rejects_directory_symlinks() {
        let t = Temporary::new();
        let real = t.0.join("real");
        private_dir(&real).unwrap();
        let link = t.0.join("alias");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(private_dir(&link).is_err());
    }
    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_read_is_named() {
        use std::os::unix::fs::PermissionsExt;
        let t = Temporary::new();
        let data = t.data();
        let file = data.join("photo.png");
        write_private(&file, b"photo").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
        if fs::File::open(&file).is_ok() {
            return; // root may read everything
        }
        let refused = snapshot(&data, &t.0.join("1")).unwrap_err();
        assert!(refused.contains(&format!("{} cannot be read", file.display())), "{refused}");
    }
    #[cfg(unix)]
    #[test]
    fn rejects_symlink_without_following_it() {
        let t = Temporary::new();
        let data = t.data();
        std::os::unix::fs::symlink("/etc/passwd", data.join("escape")).unwrap();
        assert!(snapshot(&data, &t.0.join("1")).is_err());
        assert!(!t.0.join("1").exists());
        assert!(data.join("wabidb/.lock").is_file());
    }
}
