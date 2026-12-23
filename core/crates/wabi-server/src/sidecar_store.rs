//! One small JSON settings file beside the database, kept in memory.
//!
//! The file is read once when the server starts. Checks read memory, so they
//! may run under `retention_policy_lock`, where no file may be read. A change
//! reads the file again, saves the whole new content (temporary file, flush,
//! rename, folder flush) and only then replaces what is in memory.
//!
//! A missing file is the default. A file that cannot be read gives `Unreadable`
//! to every reader, which must take its stricter side, and is never written
//! over: a change is refused until an operator repairs it. After a repair the
//! next change, or a restart, reads it again.

use serde::{de::DeserializeOwned, Serialize};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
};

const MAX_BYTES: u64 = 32 * 1024 * 1024;

/// The file cannot be read, or a change could not be saved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SidecarError {
    /// The file on disk (or what was read of it at the start) is damaged.
    Unreadable(String),
    /// The file was fine; saving the change failed and nothing changed.
    NotSaved(String),
}

impl std::fmt::Display for SidecarError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unreadable(reason) => write!(f, "settings file cannot be read: {reason}"),
            Self::NotSaved(reason) => write!(f, "settings file could not be saved: {reason}"),
        }
    }
}

pub struct SidecarStore<T> {
    path: PathBuf,
    current: RwLock<Result<Arc<T>, String>>,
    writer: Mutex<()>,
}

impl<T: Default + Clone + PartialEq + Serialize + DeserializeOwned> SidecarStore<T> {
    pub fn open(data_dir: &str, name: &str) -> Self {
        let path = Path::new(data_dir).join(name);
        let current = read(&path).map(Arc::new);
        if let Err(reason) = &current {
            tracing::error!(file = name, %reason, "a settings file cannot be read; its strict side applies until it is repaired and the server restarted");
        }
        Self { path, current: RwLock::new(current), writer: Mutex::new(()) }
    }

    /// Whether the file cannot be read now, or could not when it was last used.
    pub fn is_damaged(&self) -> bool {
        self.get().is_err() || read::<T>(&self.path).is_err()
    }

    pub fn get(&self) -> Result<Arc<T>, SidecarError> {
        self.current
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .map_err(SidecarError::Unreadable)
    }

    /// `update` for a file whose whole content the caller sets, so that nothing
    /// is lost by starting over. A copy of a damaged file is kept as
    /// `<name>.damaged-<time>`, and the new file takes its place in one step.
    /// Moved away first, a save that then fails would look like "nothing was
    /// ever saved" after a restart.
    pub fn update_or_replace<R>(&self, change: impl FnOnce(&mut T) -> R) -> Result<R, SidecarError> {
        let _writer = self.writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let reason = match read(&self.path) {
            Ok(before) => return self.save(Some(before), change),
            Err(reason) => reason,
        };
        replacing_damaged(&self.path, &reason, || self.save(None, change), |error| SidecarError::NotSaved(error.to_string()))
    }

    /// Change the content and save it. Without a difference nothing is written.
    pub fn update<R>(&self, change: impl FnOnce(&mut T) -> R) -> Result<R, SidecarError> {
        let _writer = self.writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = read(&self.path).map_err(SidecarError::Unreadable)?;
        self.save(Some(before), change)
    }

    /// `before` is what the file holds; `None` when it holds nothing readable.
    fn save<R>(&self, before: Option<T>, change: impl FnOnce(&mut T) -> R) -> Result<R, SidecarError> {
        let mut next = before.clone().unwrap_or_default();
        let answer = change(&mut next);
        if before.as_ref() != Some(&next) {
            persist(&self.path, &next).map_err(SidecarError::NotSaved)?;
        }
        *self.current.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Ok(Arc::new(next));
        Ok(answer)
    }

    /// Start again with `fresh` after the file could not be read. The damaged
    /// file is kept next to it as `<name>.bad-<seconds>`. A file that reads well
    /// is taken as it is, and the answer is false.
    pub fn replace_unreadable(&self, fresh: T) -> Result<bool, SidecarError> {
        let _writer = self.writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (content, replaced) = match read(&self.path) {
            Ok(repaired) => (repaired, false),
            Err(_) => {
                let mut aside = self.path.clone().into_os_string();
                aside.push(format!(".bad-{}", chrono::Utc::now().timestamp()));
                // Copied first, so that the name never stands for "nothing saved".
                let kept = if self.path.is_file() { std::fs::copy(&self.path, &aside).map(|_| ()) } else { std::fs::rename(&self.path, &aside) };
                kept.map_err(|error| SidecarError::NotSaved(error.to_string()))?;
                persist(&self.path, &fresh).map_err(SidecarError::NotSaved)?;
                (fresh, true)
            }
        };
        *self.current.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Ok(Arc::new(content));
        Ok(replaced)
    }
}

/// Keep a copy of a damaged file as `<name>.damaged-<time>`, then let `save` put a
/// new one in its place. Without the copy nothing is saved.
pub(crate) fn replacing_damaged<R, E>(path: &Path, reason: &str, save: impl FnOnce() -> Result<R, E>, failed: impl FnOnce(std::io::Error) -> E) -> Result<R, E> {
    let mut aside = path.to_owned().into_os_string();
    aside.push(format!(".damaged-{}", chrono::Utc::now().format("%Y%m%dT%H%M%S%3f")));
    let kept = std::fs::copy(path, &aside).and_then(|_| std::fs::File::open(&aside)?.sync_all());
    let saved = kept.map_err(failed).and_then(|()| save());
    if saved.is_ok() {
        tracing::warn!(%reason, kept = %Path::new(&aside).display(), "a damaged settings file was replaced; a copy is kept");
    } else {
        let _ = std::fs::remove_file(&aside);
    }
    saved
}

/// Read a list that is kept in memory and saved whole. A missing file is an empty
/// list. For one that cannot be read the reason is given and logged once; the
/// caller must then not save over it.
pub(crate) fn read_list<T: Default + DeserializeOwned>(path: &Path, meanwhile: &str) -> (T, Option<String>) {
    match read(path) {
        Ok(list) => (list, None),
        Err(reason) => {
            tracing::error!(file = %path.display(), %reason, "a list file cannot be read. It is left as it is. {meanwhile} Repair the file or put a backup back, then restart the server");
            (T::default(), Some(reason))
        }
    }
}

pub(crate) fn read<T: Default + DeserializeOwned>(path: &Path) -> Result<T, String> {
    match std::fs::metadata(path) {
        Ok(found) if found.len() > MAX_BYTES => return Err("the file is too large".into()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(T::default()),
        Err(error) => return Err(error.to_string()),
    }
    let raw = std::fs::read(path).map_err(|error| error.to_string())?;
    from_object(&raw).map_err(|error| error.to_string())
}

/// What a settings file says. Serde reads a list as a struct whose fields all
/// have defaults, which would turn "[]" into "nothing saved"; here only an
/// object counts.
pub(crate) fn from_object<T: DeserializeOwned>(bytes: &[u8]) -> serde_json::Result<T> {
    let value: serde_json::Value = serde_json::from_slice(bytes)?;
    if !value.is_object() {
        return Err(serde::de::Error::custom("the file has the wrong shape"));
    }
    serde_json::from_value(value)
}

/// Read a file whose loss costs little, so that the server goes on without it.
/// A damaged one is moved aside as `<name>.damaged-<time>` first. When even that
/// fails the reason is given, and the caller must then not save over it.
pub(crate) fn read_or_set_aside<T: Default + DeserializeOwned>(path: &Path, meanwhile: &str) -> (T, Option<String>) {
    let reason = match std::fs::read(path) {
        Ok(bytes) => match from_object(&bytes) {
            Ok(content) => return (content, None),
            Err(error) => error.to_string(),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return (T::default(), None),
        Err(error) => error.to_string(),
    };
    let mut aside = path.to_owned().into_os_string();
    aside.push(format!(".damaged-{}", chrono::Utc::now().format("%Y%m%dT%H%M%S%3f")));
    match std::fs::rename(path, &aside) {
        Ok(()) => {
            tracing::error!(file = %path.display(), %reason, kept = %Path::new(&aside).display(), "a file cannot be read. It is kept under another name and a new one begins. {meanwhile}");
            (T::default(), None)
        }
        Err(error) => {
            tracing::error!(file = %path.display(), %reason, %error, "a file cannot be read, and could not be kept under another name. It is left as it is, and nothing is saved in it until it is repaired or removed and the server restarted. {meanwhile}");
            (T::default(), Some(reason))
        }
    }
}

fn persist<T: Serialize>(path: &Path, content: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(content).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("the file would be too large".into());
    }
    write_whole(path, &bytes).map_err(|error| error.to_string())
}

/// `write_whole` for a caller on the async runtime: waiting for the disk must not
/// hold up other work.
pub(crate) async fn write_whole_async(path: &Path, bytes: Vec<u8>) -> std::io::Result<()> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || write_whole(&path, &bytes)).await.map_err(std::io::Error::other)?
}

/// Put a new private file in the place of `path`. A stop at any moment leaves
/// the old file or the new one, never half of one.
pub(crate) fn write_whole(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let temporary = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let result = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        #[cfg(unix)]
        std::fs::File::open(path.parent().unwrap_or(Path::new(".")))?.sync_all()?;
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
    use serde::Deserialize;

    #[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Sample {
        #[serde(default)]
        values: Vec<u32>,
    }

    #[test]
    fn a_missing_file_is_the_default_and_a_change_survives_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_str().unwrap();
        let store = SidecarStore::<Sample>::open(data_dir, "sample.json");
        assert_eq!(*store.get().unwrap(), Sample::default());
        store.update(|sample| sample.values.push(7)).unwrap();
        assert_eq!(store.get().unwrap().values, [7]);
        assert_eq!(SidecarStore::<Sample>::open(data_dir, "sample.json").get().unwrap().values, [7]);
        // No temporary file stays behind.
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_damaged_file_is_reported_and_never_written_over() {
        for damaged in ["{ not json", "[]", r#"{"values":[],"more":1}"#, r#"{"values":"x"}"#, ""] {
            let dir = tempfile::tempdir().unwrap();
            let data_dir = dir.path().to_str().unwrap();
            let path = dir.path().join("sample.json");
            std::fs::write(&path, damaged).unwrap();
            let store = SidecarStore::<Sample>::open(data_dir, "sample.json");
            assert!(matches!(store.get(), Err(SidecarError::Unreadable(_))), "{damaged}");
            assert!(matches!(store.update(|sample| sample.values.push(1)), Err(SidecarError::Unreadable(_))));
            assert_eq!(std::fs::read(&path).unwrap(), damaged.as_bytes());
            // Repaired by hand: the next change reads it again.
            std::fs::write(&path, r#"{"values":[3]}"#).unwrap();
            store.update(|sample| sample.values.push(4)).unwrap();
            assert_eq!(store.get().unwrap().values, [3, 4]);
        }
    }

    #[test]
    fn starting_again_keeps_the_damaged_file_and_leaves_a_good_one_alone() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_str().unwrap();
        let path = dir.path().join("sample.json");
        std::fs::write(&path, "damaged").unwrap();
        let store = SidecarStore::<Sample>::open(data_dir, "sample.json");
        assert!(store.replace_unreadable(Sample { values: vec![9] }).unwrap());
        assert_eq!(store.get().unwrap().values, [9]);
        assert_eq!(SidecarStore::<Sample>::open(data_dir, "sample.json").get().unwrap().values, [9]);
        let kept = std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().path())
            .find(|path| path.to_string_lossy().contains("sample.json.bad-")).unwrap();
        assert_eq!(std::fs::read(kept).unwrap(), b"damaged");
        assert!(!store.replace_unreadable(Sample::default()).unwrap());
        assert_eq!(store.get().unwrap().values, [9]);
    }

    #[test]
    fn a_damaged_file_is_put_aside_when_the_whole_content_is_set_again() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("sample.json"), "damaged").unwrap();
        let store = SidecarStore::<Sample>::open(dir.path().to_str().unwrap(), "sample.json");
        store.update_or_replace(|sample| sample.values = vec![5]).unwrap();
        assert_eq!(store.get().unwrap().values, [5]);
        let kept: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().path())
            .filter(|path| path.to_string_lossy().contains(".damaged-")).collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read(&kept[0]).unwrap(), b"damaged");
        // A good file is changed in place.
        store.update_or_replace(|sample| sample.values.push(6)).unwrap();
        assert_eq!(store.get().unwrap().values, [5, 6]);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn a_repair_that_cannot_be_saved_leaves_the_damaged_file_where_it_was() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.json");
        std::fs::write(&path, "damaged").unwrap();
        let store = SidecarStore::<Sample>::open(dir.path().to_str().unwrap(), "sample.json");
        // More than a settings file may hold, so the save is refused.
        let refused = store.update_or_replace(|sample| sample.values = vec![1; MAX_BYTES as usize]);
        assert!(matches!(refused, Err(SidecarError::NotSaved(_))));
        assert_eq!(std::fs::read(&path).unwrap(), b"damaged");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "no half repair stays behind");
        assert!(SidecarStore::<Sample>::open(dir.path().to_str().unwrap(), "sample.json").get().is_err());
        // The default is written too: the file must not stay damaged.
        store.update_or_replace(|_| ()).unwrap();
        assert_eq!(SidecarStore::<Sample>::open(dir.path().to_str().unwrap(), "sample.json").get().unwrap().values, Vec::<u32>::new());
    }

    #[test]
    fn damage_while_running_refuses_changes_and_keeps_what_was_known() {
        let dir = tempfile::tempdir().unwrap();
        let store = SidecarStore::<Sample>::open(dir.path().to_str().unwrap(), "sample.json");
        store.update(|sample| sample.values.push(1)).unwrap();
        std::fs::write(dir.path().join("sample.json"), "damaged").unwrap();
        assert!(store.update(|sample| sample.values.clear()).is_err());
        assert_eq!(store.get().unwrap().values, [1]);
    }
}
