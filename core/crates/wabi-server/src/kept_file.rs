//! One JSON file beside the database that is asked for all the time and changed now and then: the
//! encryption registry and the shared notes. What was read or saved last stays in memory and is
//! used until the file is another one, so an operator can put an older one back while the server
//! runs. (`sidecar_store` is for settings, which are read once when the server starts.)
//!
//! A missing file is the default. A damaged one is an error for every reader and never written over.

use serde::{de::DeserializeOwned, Serialize};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::SystemTime,
};

use crate::error::{AppError, Result};

/// Which file it is: when it was changed, its length and its number on the disk.
type Stamp = (SystemTime, u64, u64);

fn stamp(file: &std::fs::Metadata) -> std::io::Result<Stamp> {
    #[cfg(unix)]
    let number = std::os::unix::fs::MetadataExt::ino(file);
    #[cfg(not(unix))]
    let number = 0;
    Ok((file.modified()?, file.len(), number))
}

pub struct KeptFile<T> {
    /// What is said while the file is damaged.
    unreadable: &'static str,
    kept: Mutex<Option<(PathBuf, Stamp, Arc<T>)>>,
    writer: Mutex<()>,
}

fn locked<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(PoisonError::into_inner)
}

impl<T: Default + Clone + PartialEq + Serialize + DeserializeOwned> KeptFile<T> {
    pub const fn new(unreadable: &'static str) -> Self {
        Self { unreadable, kept: Mutex::new(None), writer: Mutex::new(()) }
    }

    /// Nobody who reads waits for a change that is being saved.
    pub fn read(&self, path: &Path) -> Result<Arc<T>> {
        let mut kept = locked(&self.kept);
        // Taken before the reading, so what is kept is never older than its stamp.
        let now = std::fs::metadata(path).and_then(|file| stamp(&file)).ok();
        if let (Some((read, then, data)), Some(now)) = (&*kept, &now) {
            if read == path && then == now {
                return Ok(data.clone());
            }
        }
        let unreadable = || AppError::Internal(self.unreadable.into());
        let data: Arc<T> = match std::fs::read(path) {
            Ok(bytes) => Arc::new(crate::sidecar_store::from_object(&bytes).map_err(|_| unreadable())?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Arc::default()),
            Err(_) => return Err(unreadable()),
        };
        if let Some(now) = now {
            *kept = Some((path.to_owned(), now, data.clone()));
        }
        Ok(data)
    }

    /// Save a change. Without one, and when `change` refuses, the file stays as it is.
    pub fn change<R>(&self, path: &Path, change: impl FnOnce(&mut T) -> Result<R>) -> Result<R> {
        beside_the_answers(|| {
            let _writer = locked(&self.writer);
            let before = self.read(path)?;
            let mut after = T::clone(&before);
            let answer = change(&mut after)?;
            if after != *before {
                let stamp = save(path, &after).map_err(|error| AppError::Internal(format!("{} could not be saved: {error}", path.display())))?;
                *locked(&self.kept) = Some((path.to_owned(), stamp, Arc::new(after)));
            }
            Ok(answer)
        })
    }
}

/// Waiting for the disk holds up no request of somebody else.
fn beside_the_answers<R>(work: impl FnOnce() -> R) -> R {
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) if runtime.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => tokio::task::block_in_place(work),
        _ => work(),
    }
}

fn save<T: Serialize>(path: &Path, data: &T) -> std::io::Result<Stamp> {
    let folder = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    std::fs::create_dir_all(folder)?;
    let bytes = serde_json::to_vec(data)?;
    let temporary = folder.join(format!(".{}-{}.tmp", path.file_stem().unwrap_or_default().to_string_lossy(), uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&temporary)?;
    let saved = (|| {
        file.write_all(&bytes)?;
        file.sync_all()?;
        let stamp = stamp(&file.metadata()?)?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        // The mode of a new private chat is saved before the database shows the chat. Without this
        // a power cut could leave the chat without it.
        #[cfg(unix)]
        std::fs::File::open(folder)?.sync_all()?;
        Ok(stamp)
    })();
    if saved.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    saved
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    type Names = BTreeMap<String, u32>;

    #[test]
    fn it_is_read_again_only_when_the_file_is_another_one() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("names.json");
        let file = KeptFile::<Names>::new("damaged");
        file.change(&path, |names| Ok(names.insert("one".into(), 1))).unwrap();
        // What was saved is what is kept.
        let kept = file.read(&path).unwrap();
        assert!(Arc::ptr_eq(&kept, &file.read(&path).unwrap()));
        assert!(Arc::ptr_eq(&kept, &locked(&file.kept).as_ref().unwrap().2));
        let before = std::fs::read(&path).unwrap();
        file.change(&path, |names| Ok(names.insert("two".into(), 2))).unwrap();
        assert_eq!(file.read(&path).unwrap().len(), 2);
        // An operator puts an older file back, or takes it away.
        std::fs::write(&path, before).unwrap();
        assert_eq!(file.read(&path).unwrap().len(), 1);
        std::fs::remove_file(&path).unwrap();
        assert!(file.read(&path).unwrap().is_empty());
    }

    #[test]
    fn only_a_change_is_saved() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("names.json");
        let file = KeptFile::<Names>::new("damaged");
        file.change(&path, |_| Ok(())).unwrap();
        assert!(!path.exists());
        file.change(&path, |names| Ok(names.insert("one".into(), 1))).unwrap();
        let first = stamp(&std::fs::metadata(&path).unwrap()).unwrap();
        file.change(&path, |names| Ok(names.insert("one".into(), 1))).unwrap();
        assert!(file.change(&path, |names| { names.clear(); Err::<(), _>(AppError::BadRequest("no".into())) }).is_err());
        assert_eq!(stamp(&std::fs::metadata(&path).unwrap()).unwrap(), first);
        assert_eq!(file.read(&path).unwrap().len(), 1);
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);
        // A damaged file is never written over.
        std::fs::write(&path, "{").unwrap();
        assert!(file.change(&path, |names| Ok(names.insert("two".into(), 2))).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"{");
    }

    #[test]
    fn nobody_who_reads_waits_for_a_change() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("names.json");
        let file = KeptFile::<Names>::new("damaged");
        file.change(&path, |names| Ok(names.insert("one".into(), 1))).unwrap();
        file.change(&path, |names| {
            names.insert("two".into(), 2);
            // Another thread, because a lock that is held would wait for itself here.
            let read = std::thread::scope(|threads| threads.spawn(|| file.kept.try_lock().is_ok()).join().unwrap());
            assert!(read);
            assert_eq!(file.read(&path).unwrap().len(), 1);
            Ok(())
        }).unwrap();
        assert_eq!(file.read(&path).unwrap().len(), 2);
    }
}
