//! Looks at the database folder before a start makes a key or anything else in it.
//!
//! An empty folder, or one with only what a first start leaves when it is cut off,
//! may become a new server. A folder with something else in it may not: a server
//! whose data is not complete would start as a new, empty one, and the first person
//! to sign up would own it. Nothing here changes or removes a file.
use std::{ffi::OsStr, fs, io, path::Path};

/// Runtime coordination is not durable community content. Only exact regular
/// files qualify; symlinks and directories must still fail closed.
pub(crate) fn is_first_boot_coordination_file(name: &OsStr, kind: &fs::FileType) -> bool {
    if !kind.is_file() {
        return false;
    }
    match name.to_str() {
        Some(".wabi-secret-publication.lock" | ".lock") => true,
        Some(name) => name.starts_with(".wabi-secret-") && name.ends_with(".tmp"),
        None => false,
    }
}

/// What is in the folder, without what a first start leaves when it is cut off.
#[derive(Default)]
struct Inside {
    key: bool,
    manifest: bool,
    others: Vec<String>,
}

impl Inside {
    fn of(data: &Path) -> io::Result<Self> {
        let entries = match fs::read_dir(data) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(error) => return Err(error),
        };
        let mut inside = Self::default();
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name();
            let kind = entry.file_type()?;
            if is_first_boot_coordination_file(&name, &kind) {
                continue;
            }
            match name.to_str() {
                // A first start that was cut off leaves an empty one.
                Some("wabi.sqlite3") if kind.is_file() && entry.metadata()?.len() == 0 => {}
                Some("root_key") if kind.is_file() => inside.key = true,
                Some("storage-manifest.json") if kind.is_file() => inside.manifest = true,
                _ => inside.others.push(name.to_string_lossy().into_owned()),
            }
        }
        Ok(inside)
    }

    fn may_become_a_new_server(&self) -> bool {
        !self.manifest && self.others.is_empty()
    }
}

/// Before `check`: a folder that may become a new server must not lie beside files that
/// name accounts (`named_accounts`). A copy that broke off looks like that, and so does a
/// disk that is not there.
pub fn check_beside(data: &Path, accounts: impl FnOnce() -> usize) -> io::Result<()> {
    if !Inside::of(data)?.may_become_a_new_server() {
        return Ok(());
    }
    let accounts = accounts();
    if accounts == 0 {
        return Ok(());
    }
    Err(incomplete(format!(
        "there is no database of a server in {}, but the files beside that folder name {accounts} account(s) of one. \
         Either a copy broke off before it was complete, or the disk with the database is not there. Put the complete \
         folder back. If you want to begin a new server, take an empty data folder for it. No database was made.",
        data.display(),
    )))
}

/// `external_key`: the root key comes from the settings. `accept_lost_key`: the
/// operator said that it is lost for good, so a new one may be made.
pub fn check(data: &Path, external_key: bool, accept_lost_key: bool) -> io::Result<()> {
    let inside = Inside::of(data)?;
    if inside.may_become_a_new_server() {
        return Ok(());
    }
    let Inside { key, manifest, mut others } = inside;
    let key = key || external_key;
    if let Some(gone) = wabidb::inspect::database_gone(data) {
        return Err(incomplete(gone.to_string()));
    }
    let database = wabidb::inspect::has_database(data);
    if !database && !manifest {
        others.sort();
        return Err(incomplete(format!(
            "{} is no new folder ({}), and there is no database of a server in it (wabi.sqlite3, or storage-manifest.json \
             of an older version). Put the complete folder back from a backup. Nothing was changed.",
            data.display(),
            others.join(", ")
        )));
    }
    if key || accept_lost_key {
        return Ok(());
    }
    let needed_for = if database {
        "The data can be read without it, but the apps of the members and older backups know this server by it"
    } else {
        "This data was written by an older version and can only be read with it"
    };
    Err(incomplete(format!(
        "the file {} is missing. {needed_for}. It is in every full backup; put it back. If this server used to have a line \
         {} in .env, put that line back. Only if the key is lost for good: make a copy of the whole data folder, then start \
         once with {}=yes, and Wabi makes a new key. No key was made now, and nothing was changed.",
        data.join("root_key").display(),
        crate::secrets::ROOT_KEY,
        crate::secrets::ACCEPT_LOST_ROOT_KEY,
    )))
}

fn incomplete(text: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Temp(std::path::PathBuf);
    impl Temp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "wabi-bootstrap-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn file(&self, name: &str) {
            fs::write(self.0.join(name), b"unchanged").unwrap();
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn accepts_fresh_or_key_only_directory() {
        let t = Temp::new();
        check(&t.0.join("missing"), false, false).unwrap();
        check(&t.0, false, false).unwrap();
        t.file("root_key");
        check(&t.0, false, false).unwrap();
    }
    #[test]
    fn a_folder_beside_files_that_name_accounts_does_not_become_a_new_server() {
        let t = Temp::new();
        for data in [t.0.join("missing"), t.0.clone()] {
            check_beside(&data, || 0).unwrap();
            let told = check_beside(&data, || 3).unwrap_err().to_string();
            for part in ["name 3 account(s)", "Put the complete folder back", "take an empty data folder"] {
                assert!(told.contains(part), "{part} is missing in: {told}");
            }
        }
        // Another process, or a first start that was cut off.
        t.file("root_key");
        t.file(".lock");
        check_beside(&t.0, || 3).unwrap_err();
        // What `check` looks at.
        t.file("wabi.sqlite3");
        check_beside(&t.0, || unreachable!()).unwrap();
    }
    #[test]
    fn missing_key_in_existing_database_never_creates_one() {
        for file in ["wabi.sqlite3", "storage-manifest.json"] {
            let t = Temp::new();
            t.file(file);
            fs::create_dir(t.0.join("streams")).unwrap();
            let told = check(&t.0, false, false).unwrap_err().to_string();
            for part in ["root_key", "backup", "WABIDB_ROOT_KEY", "WABIDB_ACCEPT_LOST_ROOT_KEY=yes"] {
                assert!(told.contains(part), "{file}: {part} is missing in: {told}");
            }
            assert_eq!(told.contains("can be read without it"), file == "wabi.sqlite3", "{told}");
            check(&t.0, true, false).unwrap();
            check(&t.0, false, true).unwrap();
        }
        let t = Temp::new();
        t.file("storage-manifest.json");
        assert!(check(&t.0, false, false).is_err());
        assert!(!t.0.join("root_key").exists());
        assert_eq!(
            fs::read(t.0.join("storage-manifest.json")).unwrap(),
            b"unchanged"
        );
    }
    #[test]
    fn a_database_that_is_gone_is_not_a_first_boot() {
        // The file that every folder with a database has.
        let t = Temp::new();
        t.file("root_key");
        t.file("projections");
        for empty in [false, true] {
            if empty {
                fs::write(t.0.join("wabi.sqlite3"), "").unwrap();
            }
            let told = check(&t.0, true, true).unwrap_err().to_string();
            assert!(told.contains("wabi.sqlite3 is missing or empty") && told.contains("backup"), "{told}");
        }
        t.file("wabi.sqlite3");
        check(&t.0, false, false).unwrap();

        // The files it was made from are still there.
        let t = Temp::new();
        t.file("root_key");
        fs::create_dir_all(t.0.join("before-sqlite/streams")).unwrap();
        let told = check(&t.0, false, false).unwrap_err().to_string();
        assert!(told.contains("before-sqlite"), "{told}");

        // An older version kept data here, and its folders are gone. The number in its file is
        // no help: it stays 0 as long as the first run of a server goes on.
        let t = Temp::new();
        t.file("root_key");
        for manifest in [r#"{"highest_commit_seq": 51}"#, r#"{"highest_commit_seq": 0}"#, "{}", "{"] {
            fs::write(t.0.join("storage-manifest.json"), manifest).unwrap();
            let told = check(&t.0, true, true).unwrap_err().to_string();
            for part in ["a part of the folder is missing", "from a backup", "delete storage-manifest.json"] {
                assert!(told.contains(part), "{manifest}: {part} is missing in: {told}");
            }
        }

        // Nobody knows where these come from.
        for name in ["copies", "wabi.sqlite3-wal", "wabi.sqlite3.new"] {
            let t = Temp::new();
            t.file("root_key");
            t.file(name);
            assert!(check(&t.0, true, true).is_err(), "{name}");
        }
    }
    #[test]
    fn a_first_start_that_was_cut_off_may_go_on() {
        let t = Temp::new();
        fs::write(t.0.join("wabi.sqlite3"), "").unwrap();
        check(&t.0, false, false).unwrap();
        t.file("root_key");
        check(&t.0, false, false).unwrap();
        // Something that belongs to a server is there as well.
        t.file("wabi.sqlite3-wal");
        assert!(check(&t.0, true, true).is_err());
    }
    #[test]
    fn missing_manifest_with_storage_is_not_first_boot() {
        let t = Temp::new();
        t.file("root_key");
        fs::create_dir(t.0.join("streams")).unwrap();
        assert!(check(&t.0, false, false).is_err());
        assert!(check(&t.0, true, false).is_err());
        assert!(!t.0.join("storage-manifest.json").exists());
    }
    #[test]
    fn persistent_runtime_locks_are_allowed_but_unknown_files_still_fail_closed() {
        let t = Temp::new();
        t.file(".lock");
        t.file(".wabi-secret-publication.lock");
        check(&t.0, false, false).unwrap();
        t.file("root_key");
        check(&t.0, false, false).unwrap();
        t.file("unknown-state");
        assert!(check(&t.0, false, false).is_err());
        assert_eq!(fs::read(t.0.join(".lock")).unwrap(), b"unchanged");
    }
    #[test]
    fn concurrent_first_boot_temporary_file_is_allowed() {
        let t = Temp::new();
        t.file(".wabi-secret-unpublished.tmp");
        check(&t.0, false, false).unwrap();
    }
}
