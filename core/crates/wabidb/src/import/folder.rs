//! The files of an older version: whether they are there, and where they go when
//! their data is in the new database.

use super::KEPT;
use crate::error::{Result, WabiError};
use crate::storage::fsync::fsync_dir_sync;
use crate::store;
use std::io::Write;
use std::path::{Path, PathBuf};

pub(super) const MANIFEST: &str = "storage-manifest.json";
/// In the order in which they are put away. The older version does not start
/// without the manifest, and one that is left alone gets deleted
/// ([`forget_manifest`]), so it goes first. The index of the log is in `global`:
/// as long as it is there, a start can tell whether these are the files that the
/// database was made from.
const OLD: [&str; 4] = [MANIFEST, "projections", "streams", "global"];

/// Every folder with a database has this file. An older version looks for a folder
/// with this name; it finds a file, and does not start: it would begin an empty
/// server beside the database. And when the database is not there one day, it says
/// that there was one ([`super::database_gone`]).
const SIGN: &str = "projections";
const SIGN_TEXT: &str = "\
The data of this server is in the file wabi.sqlite3. Leave this file here: older
versions of Wabi look for a folder with the name \"projections\" and would begin
an empty server beside the data.
";

/// The files and folders of an older version that are in `data_dir`.
pub(super) fn old_files(data_dir: &Path) -> Vec<&'static str> {
    OLD.into_iter()
        .filter(|name| {
            let path = data_dir.join(name);
            if *name == MANIFEST { path.is_file() } else { path.is_dir() }
        })
        .collect()
}

/// Whether one of them is there that only holds data. An older version that
/// was started by mistake leaves a manifest and nothing else.
pub(super) fn holds_data(old: &[&str]) -> bool {
    old.iter().any(|name| *name != MANIFEST)
}

/// One of them that something is mounted on: it cannot be moved. Only Linux says so;
/// anywhere else [`put_away`] finds it out.
pub(super) fn cannot_move(data_dir: &Path) -> Option<&'static str> {
    let mounts = mounts(&std::fs::read_to_string("/proc/self/mountinfo").ok()?);
    let data_dir = data_dir.canonicalize().ok()?;
    old_files(&data_dir).into_iter().find(|name| mounts.contains(&data_dir.join(name)))
}

/// The fifth word of every line. A few signs are written as numbers there.
fn mounts(text: &str) -> Vec<PathBuf> {
    let places = text.lines().filter_map(|line| line.split(' ').nth(4));
    places
        .map(|place| {
            [("\\040", " "), ("\\011", "\t"), ("\\012", "\n"), ("\\134", "\\")]
                .into_iter()
                .fold(place.to_owned(), |place, (number, sign)| place.replace(number, sign))
                .into()
        })
        .collect()
}

/// An older version that was started beside the database by mistake left a manifest
/// and nothing else. It says nothing, and it is in the way of later checks.
pub(super) fn forget_manifest(data_dir: &Path) -> Result<()> {
    match std::fs::remove_file(data_dir.join(MANIFEST)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// Names that are taken already in the folder where the old files go.
pub(super) fn in_the_way(data_dir: &Path) -> Vec<&'static str> {
    OLD.into_iter().filter(|name| data_dir.join(KEPT).join(name).symlink_metadata().is_ok()).collect()
}

/// Put the old files into a folder of their own. When this is cut off, the next
/// start goes on with it.
pub(super) fn put_away(data_dir: &Path) -> Result<()> {
    let kept = data_dir.join(KEPT);
    std::fs::create_dir_all(&kept)?;
    for name in old_files(data_dir) {
        std::fs::rename(data_dir.join(name), free_name(&kept, name)).map_err(|error| WabiError::Corrupt {
            location: data_dir.display().to_string(),
            detail: format!(
                "the data is in wabi.sqlite3 now, but {name} from the older version could not be moved into {KEPT} \
                 ({error}). Move it there yourself, or somewhere else, and start again"
            ),
        })?;
        fsync_dir_sync(&kept)?;
        fsync_dir_sync(data_dir)?;
    }
    sign(data_dir)
}

/// A log that SQLite kept for a database that is not here any more. The new one gets
/// the name of that one, and SQLite would write the log into it.
pub(super) fn put_log_away(data_dir: &Path) -> Result<()> {
    let kept = data_dir.join(KEPT);
    for path in store::files_beside(&store::path_in(data_dir)) {
        if !path.try_exists()? {
            continue;
        }
        let name = path.file_name().and_then(std::ffi::OsStr::to_str).expect("a name of ours");
        tracing::warn!("{name} belongs to a database that is not here any more. It goes into {KEPT}");
        std::fs::create_dir_all(&kept)?;
        std::fs::rename(&path, free_name(&kept, name))?;
        fsync_dir_sync(&kept)?;
        fsync_dir_sync(data_dir)?;
    }
    Ok(())
}

pub(super) fn is_signed(data_dir: &Path) -> bool {
    data_dir.join(SIGN).is_file()
}

/// Only when the database is there: a first start that was cut off in between
/// must be able to go on.
pub(super) fn sign(data_dir: &Path) -> Result<()> {
    if is_signed(data_dir) {
        return Ok(());
    }
    let mut sign = std::fs::File::create(data_dir.join(SIGN))?;
    sign.write_all(SIGN_TEXT.as_bytes())?;
    sign.sync_all()?;
    fsync_dir_sync(data_dir)
}

/// The name itself, unless it is taken. Some disks save the two ends of a move
/// one after the other, and when the power goes in between it is in both places.
fn free_name(folder: &Path, name: &str) -> PathBuf {
    let numbered = (2..).map(|number| folder.join(format!("{name}-{number}")));
    std::iter::once(folder.join(name))
        .chain(numbered)
        .find(|path| path.symlink_metadata().is_err())
        .expect("the numbers do not end")
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_mount_is_found_by_its_place() {
        let text = "36 35 98:0 /mnt1 /srv/wabi\\040data/streams rw,noatime master:1 - ext3 /dev/root rw\n\
                    37 35 0:5 / /proc rw - proc proc rw\n";
        assert_eq!(super::mounts(text), ["/srv/wabi data/streams", "/proc"].map(std::path::PathBuf::from));
        #[cfg(target_os = "linux")]
        assert!(super::mounts(&std::fs::read_to_string("/proc/self/mountinfo").unwrap()).contains(&"/proc".into()));
    }
}
