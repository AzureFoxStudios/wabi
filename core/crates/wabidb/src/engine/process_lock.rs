//! One process has the data folder open at a time.

use crate::error::{Result, WabiError};
use fs4::fs_std::FileExt;
use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::time::Duration;

/// How long an opening engine waits for the one before it, which may still be
/// saving its last changes.
const HANDOVER: Duration = Duration::from_millis(100);

/// The lock on a data folder, held until this is dropped.
pub(crate) struct ProcessLock(File);

impl Drop for ProcessLock {
    fn drop(&mut self) {
        // Closing the file is not enough: a program that is being started at
        // this moment has a copy of every open file until it runs, and the
        // folder would stay locked as long.
        let _ = FileExt::unlock(&self.0);
    }
}

pub(super) async fn take(path: &Path) -> Result<ProcessLock> {
    let deadline = std::time::Instant::now() + HANDOVER;
    loop {
        if let Some(lock) = try_take(path)? {
            return Ok(lock);
        }
        if std::time::Instant::now() >= deadline {
            return Err(WabiError::AlreadyRunning);
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// `None`: another one has it. The lock belongs to the file itself, and the system gives it back when the
/// process ends, also after a crash. What is written in the file is only for
/// people. Never delete it: a new file at the same place would let a second
/// writer in.
pub(crate) fn try_take(path: &Path) -> Result<Option<ProcessLock>> {
    match std::fs::symlink_metadata(path) {
        Ok(found) if !found.is_file() => {
            return Err(WabiError::Validation {
                command: "open_engine".into(),
                reason: "engine lock must be a regular file".into(),
            });
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(WabiError::Io(error)),
    }
    let mut file = File::options().read(true).write(true).create(true).truncate(false).open(path)?;
    if !FileExt::try_lock_exclusive(&file)? {
        return Ok(None);
    }
    let noted = file.set_len(0).and_then(|()| write!(file, "{}", std::process::id())).and_then(|()| file.sync_all());
    if let Err(error) = noted {
        // A full disk, for example. What is there can be read all the same.
        tracing::warn!("the number of this process could not be written into {}: {error}", path.display());
    }
    Ok(Some(ProcessLock(file)))
}
