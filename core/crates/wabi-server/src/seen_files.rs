//! Which of the small files that close something this server has had.
//!
//! A missing file reads as "nothing was ever set", which is right for a new
//! server and wrong for one that lost it: closed rooms would be open, banned
//! people would come in. `seen_files.json` holds the names of those files that
//! were there. At a start, one that is named and gone is
//!
//! - put back as a file that cannot be read, where that has a strict side the
//!   owner or operator can end (`PUT_BACK`, and an empty `blacklist.txt`), or
//! - waited for (`WAITED_FOR`), where a damaged file would stop the start:
//!   meanwhile only the owner gets in, and says when to go on without it.
//!
//! Without the list (an older version, a new server, a restore of an older
//! backup) everything is as if there were none of this. Whoever removes one of
//! the files on purpose removes this list too.

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{Mutex, PoisonError},
};

pub const FILE: &str = "seen_files.json";
const BANS: &str = "blacklist.txt";
const PUT_BACK: &[&str] = &["admin_policies.json", "ai_spaces.json", "voice_policies.json", "voice_listen_only_speakers.json"];
pub const WAITED_FOR: &[&str] = &["server_center.json", "channel_retention.json"];
const PLACEHOLDER: &str = "This file was missing when the server started. Put it back from a backup and restart the server. See docs/deployment/BACKUP_AND_RECOVERY.md.\n";

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct List {
    #[serde(default)]
    seen: BTreeSet<String>,
    /// Gone at a start, and the owner has not said yet how to go on. True once
    /// this server wrote a new one meanwhile, which is not the old one put back.
    #[serde(default)]
    waiting: BTreeMap<String, bool>,
}

pub struct SeenFiles {
    data_dir: PathBuf,
    blacklist: PathBuf,
    list: Mutex<List>,
}

impl SeenFiles {
    /// Before any of the files is read.
    pub fn open(data_dir: &Path, blacklist: &Path) -> Self {
        let list = crate::sidecar_store::read::<List>(&data_dir.join(FILE)).unwrap_or_else(|reason| {
            tracing::error!(file = FILE, %reason, "the list of files this server has had cannot be read; a missing file is not noticed at this start");
            List::default()
        });
        let this = Self { data_dir: data_dir.to_owned(), blacklist: blacklist.to_owned(), list: Mutex::new(list.clone()) };
        let mut next = list.clone();
        next.waiting.retain(|name, written_since| *written_since || !this.is_there(name));
        for name in list.seen.iter().filter(|name| !this.is_there(name)) {
            let text = if name == BANS { "" } else { PLACEHOLDER };
            let put_back = (PUT_BACK.contains(&name.as_str()) || name == BANS)
                && crate::sidecar_store::write_whole(&this.path(name), text.as_bytes()).is_ok();
            if put_back {
                tracing::error!(file = %this.path(name).display(), "this file was there before and is missing. Its strict side holds, as if it were damaged. Put it back from a backup and restart the server, or see Admin › Rules overview");
            } else {
                next.waiting.entry(name.clone()).or_insert(false);
            }
        }
        for name in next.waiting.keys() {
            let told = format!("{} was there before and is missing. Only the owner is let in, so that nothing it closed is open. Put it back from a backup and restart the server, or let the owner say in Admin › Rules overview that the server goes on without it", this.path(name).display());
            tracing::error!("{told}");
            eprintln!("{told}");
        }
        this.save(next);
        this.note();
        this
    }

    fn path(&self, name: &str) -> PathBuf {
        if name == BANS { self.blacklist.clone() } else { self.data_dir.join(name) }
    }

    fn is_there(&self, name: &str) -> bool {
        std::fs::symlink_metadata(self.path(name)).is_ok()
    }

    /// Remember the files that are there now. Now and then while the server runs.
    pub fn note(&self) {
        let mut next = self.current();
        for name in PUT_BACK.iter().chain(WAITED_FOR).chain(&[BANS]).filter(|name| self.is_there(name)) {
            next.seen.insert(name.to_string());
        }
        for (name, written_since) in &mut next.waiting {
            *written_since |= self.is_there(name);
        }
        self.save(next);
    }

    pub fn waits_for(&self, name: &str) -> bool {
        self.current().waiting.contains_key(name)
    }

    pub fn is_waiting(&self) -> bool {
        !self.current().waiting.is_empty()
    }

    /// The owner's word to go on without the file. False when it was not saved.
    pub fn go_on_without(&self, name: &str) -> bool {
        let mut next = self.current();
        next.waiting.remove(name);
        if !self.is_there(name) {
            next.seen.remove(name);
        }
        self.save(next)
    }

    fn current(&self) -> List {
        self.list.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn save(&self, next: List) -> bool {
        let mut list = self.list.lock().unwrap_or_else(PoisonError::into_inner);
        if *list == next {
            return true;
        }
        let saved = serde_json::to_vec_pretty(&next).map_err(std::io::Error::from)
            .and_then(|bytes| crate::sidecar_store::write_whole(&self.data_dir.join(FILE), &bytes));
        match saved {
            Ok(()) => *list = next,
            Err(error) => {
                tracing::warn!(%error, file = FILE, "the list of files this server has had could not be saved");
                // What is missing now is missing, saved or not.
                next.waiting.into_iter().for_each(|(name, since)| { list.waiting.insert(name, since); });
                return false;
            }
        }
        true
    }
}
