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
//!   meanwhile only the owner gets in, and says when to go on without it. The
//!   others are waited for too when they could not be put back.
//!
//! Without the list (an older version, a new server, a restore of an older
//! backup) everything is as if there were none of this. Whoever removes one of
//! the files on purpose removes this list too.

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError, Weak},
};

pub const FILE: &str = "seen_files.json";
const BANS: &str = "blacklist.txt";
const PUT_BACK: &[&str] = &["admin_policies.json", "ai_spaces.json", "upload_links.json", "voice_policies.json", "voice_listen_only_speakers.json"];
const WAITED_FOR: &[&str] = &["server_center.json"];
/// Files of older versions that move into the database. Such a one is waited for
/// too, until that is done (`taken_over`).
const MOVES: &[&str] = &["channel_retention.json", "conversation_hidden.json", "e2ee_state.json"];
/// Of `MOVES`: the versions before did not wait for these. With such a name in `seen` or
/// `waiting` they let nobody in but the owner, and nobody could end that there.
const NEW_TO_WAIT_FOR: &[&str] = &["conversation_hidden.json", "e2ee_state.json"];
pub const NOBODY_JOINS: &str = "Nobody can join right now: the server misses a settings file, and its owner has to see to that first";
const PLACEHOLDER: &str = "This file was missing when the server started. Put it back from a backup and restart the server. See docs/deployment/BACKUP_AND_RECOVERY.md.\n";

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct List {
    #[serde(default)]
    seen: BTreeSet<String>,
    /// Gone at a start, and the owner has not said yet how to go on. True once
    /// this server wrote a new one meanwhile, which is not the old one put back.
    #[serde(default)]
    waiting: BTreeMap<String, bool>,
    /// Of `MOVES`: what was in it is in the database now, so nobody misses it here.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    moved: BTreeSet<String>,
}

impl List {
    /// This file is there, so it is missed when it is gone.
    fn note(&mut self, name: &str) {
        if !NEW_TO_WAIT_FOR.contains(&name) {
            self.seen.insert(name.into());
        }
    }
}

pub struct SeenFiles {
    data_dir: PathBuf,
    blacklist: PathBuf,
    list: Mutex<List>,
    /// The start before this one waited for a file, and this one does not.
    pub(crate) wait_is_over: bool,
    /// There was a list before this start: a version of December 2026 or newer ran here.
    pub(crate) is_from_before: bool,
}

pub fn can_be_missed(name: &str) -> bool {
    name == BANS || PUT_BACK.contains(&name) || is_waited_for(name)
}

fn is_waited_for(name: &str) -> bool {
    WAITED_FOR.contains(&name) || MOVES.contains(&name)
}

/// The list of each data directory that is open in this process, for
/// `before_a_save`: who saves these files knows the directory and no more.
static OPEN: Mutex<BTreeMap<PathBuf, Weak<SeenFiles>>> = Mutex::new(BTreeMap::new());

/// Before the server writes one of `WAITED_FOR`: say in the list that the new
/// file is its own, so that no start takes it for the old one put back. Refused
/// when that cannot be said, or when somebody did put the file back: it has not
/// been read, and the save would replace it.
pub fn before_a_save(path: &Path) -> anyhow::Result<()> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name().and_then(|name| name.to_str())) else { return Ok(()) };
    let seen = OPEN.lock().unwrap_or_else(PoisonError::into_inner).get(dir).and_then(Weak::upgrade);
    let Some(seen) = seen else { return Ok(()) };
    let (put_back, saved) = seen.change(|list| match list.waiting.get_mut(name) {
        Some(false) if seen.is_there(name) => true,
        Some(ours) => { *ours = true; false }
        None => false,
    });
    anyhow::ensure!(!put_back, "{name} was put back while the server runs; restart the server so that it is read");
    // Only a file that is waited for depends on the list.
    anyhow::ensure!(saved || !seen.waits_for(name), "{FILE} could not be saved");
    Ok(())
}

/// For a version from before that gets this data folder again: write the list into `folder`
/// without what that version cannot end. `false` when it can use the one that is there.
pub fn write_for_older(data_dir: &Path, folder: &Path) -> anyhow::Result<bool> {
    let Ok(mut list) = crate::sidecar_store::read::<List>(&data_dir.join(FILE)) else { return Ok(false) };
    let before = list.waiting.len();
    list.waiting.retain(|name, _| !NEW_TO_WAIT_FOR.contains(&name.as_str()));
    let is_another = list.waiting.len() < before;
    if is_another {
        crate::sidecar_store::write_whole(&folder.join(FILE), &serde_json::to_vec_pretty(&list)?)?;
    }
    Ok(is_another)
}

impl SeenFiles {
    /// Before any of the files is read.
    pub fn open(data_dir: &Path, blacklist: &Path) -> Arc<Self> {
        let list = crate::sidecar_store::read::<List>(&data_dir.join(FILE)).unwrap_or_else(|reason| {
            tracing::error!(file = FILE, %reason, "the list of files this server has had cannot be read; a missing file is not noticed at this start");
            List::default()
        });
        let waited = !list.waiting.is_empty();
        let mut this = Self {
            data_dir: data_dir.to_owned(), blacklist: blacklist.to_owned(), list: Mutex::new(list),
            wait_is_over: false, is_from_before: data_dir.join(FILE).is_file(),
        };
        this.change(|list| {
            // Put back while the server was stopped. Of the others nobody can say
            // that: the server makes an empty one itself when there is none.
            list.waiting.retain(|name, ours| *ours || !is_waited_for(name) || !this.is_there(name));
            for name in list.seen.iter().filter(|name| !this.is_there(name) && !list.moved.contains(*name)) {
                let text = if name == BANS { "" } else { PLACEHOLDER };
                let put_back = (PUT_BACK.contains(&name.as_str()) || name == BANS)
                    && crate::sidecar_store::write_whole(&this.path(name), text.as_bytes()).is_ok();
                if put_back {
                    list.waiting.remove(name);
                    tracing::error!(file = %this.path(name).display(), "this file was there before and is missing. Its strict side holds, as if it were damaged. Put it back from a backup and restart the server, or see Admin › Rules overview");
                } else {
                    list.waiting.insert(name.clone(), false);
                }
            }
            list.waiting.keys().for_each(|name| this.tell_the_operator(name));
        });
        this.wait_is_over = waited && !this.is_waiting();
        let this = Arc::new(this);
        OPEN.lock().unwrap_or_else(PoisonError::into_inner).insert(data_dir.to_owned(), Arc::downgrade(&this));
        this.note();
        this
    }

    fn path(&self, name: &str) -> PathBuf {
        if name == BANS { self.blacklist.clone() } else { self.data_dir.join(name) }
    }

    fn is_there(&self, name: &str) -> bool {
        std::fs::symlink_metadata(self.path(name)).is_ok()
    }

    fn tell_the_operator(&self, name: &str) {
        let told = format!("{} was there before and is missing. Only the owner is let in, so that nothing it closed is open. Put it back from a backup and restart the server, or let the owner say in Admin › Rules overview that the server goes on without it", self.path(name).display());
        tracing::error!("{told}");
        eprintln!("{told}");
    }

    /// Remember the files that are there now. Now and then while the server runs.
    pub fn note(&self) {
        self.change(|list| for name in PUT_BACK.iter().chain(WAITED_FOR).chain(&[BANS]).filter(|name| self.is_there(name)) {
            list.seen.insert(name.to_string());
        });
    }

    /// The database shows that this file was there, and it is not. It is waited for.
    pub(crate) fn misses(&self, name: &str) {
        self.change(|list| list.waiting.insert(name.to_owned(), false));
        self.tell_the_operator(name);
    }

    /// What was in this file is in the database now, so this version does not miss it.
    pub fn taken_over(&self, name: &str) {
        self.change(|list| {
            list.waiting.remove(name);
            let there = self.is_there(name);
            if there {
                // It stays in the list: an older version still needs it, and would take
                // a missing one for "nothing was ever set".
                list.note(name);
            }
            if there || list.seen.contains(name) {
                list.moved.insert(name.into());
            }
        });
    }

    /// The database does not have it: an older version ran in between, or an older copy
    /// of the database was put back. When the file is gone by now, it is missed after all.
    pub fn not_taken_over(&self, name: &str) {
        self.change(|list| if list.moved.remove(name) && !self.is_there(name) {
            list.waiting.insert(name.into(), false);
            self.tell_the_operator(name);
        });
    }

    /// The owner's word is saved, and what comes with it is not: they have to say it again.
    pub(crate) fn wait_again(&self, name: &str) {
        self.change(|list| {
            list.note(name);
            list.waiting.insert(name.into(), self.is_there(name));
        });
    }

    /// The files whose content is in the database now and that are still there.
    pub(crate) fn moved_and_still_there(&self) -> Vec<PathBuf> {
        let list = self.list.lock().unwrap_or_else(PoisonError::into_inner);
        list.moved.iter().map(|name| self.path(name)).filter(|path| path.is_file()).collect()
    }

    pub fn waits_for(&self, name: &str) -> bool {
        self.list.lock().unwrap_or_else(PoisonError::into_inner).waiting.contains_key(name)
    }

    /// Waited for, and there again: it was not read yet.
    pub(crate) fn is_put_back(&self, name: &str) -> bool {
        self.list.lock().unwrap_or_else(PoisonError::into_inner).waiting.get(name) == Some(&false) && is_waited_for(name) && self.is_there(name)
    }

    /// Only the owner is let in, and nobody joins.
    pub fn is_waiting(&self) -> bool {
        !self.list.lock().unwrap_or_else(PoisonError::into_inner).waiting.is_empty()
    }

    /// The owner's word to go on without the file. Refused when it could not be
    /// saved, or when the file was put back: it has to be read first.
    pub fn go_on_without(&self, name: &str) -> anyhow::Result<()> {
        let (put_back, saved) = self.change(|list| {
            let there = self.is_there(name);
            if there && is_waited_for(name) && list.waiting.get(name) == Some(&false) {
                return true;
            }
            list.waiting.remove(name);
            if !there {
                list.seen.remove(name);
            }
            false
        });
        anyhow::ensure!(!put_back, "{name} was put back while the server runs; restart the server so that it is read");
        anyhow::ensure!(saved, "{FILE} could not be saved");
        Ok(())
    }

    /// One change at a time, from reading the list to the disk. Also whether it
    /// was saved; one that was not has not happened.
    fn change<T>(&self, edit: impl FnOnce(&mut List) -> T) -> (T, bool) {
        let mut list = self.list.lock().unwrap_or_else(PoisonError::into_inner);
        let mut next = list.clone();
        let told = edit(&mut next);
        if *list == next {
            return (told, true);
        }
        let saved = serde_json::to_vec_pretty(&next).map_err(std::io::Error::from)
            .and_then(|bytes| crate::sidecar_store::write_whole(&self.data_dir.join(FILE), &bytes));
        if let Err(error) = saved {
            tracing::warn!(%error, file = FILE, "the list of files this server has had could not be saved");
            // What is missing now is missing, saved or not.
            next.waiting.into_iter().for_each(|(name, ours)| { list.waiting.entry(name).or_insert(ours); });
            return (told, false);
        }
        *list = next;
        (told, true)
    }
}
