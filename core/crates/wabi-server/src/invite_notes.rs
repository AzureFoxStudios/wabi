//! What the owner sees about an invitation and what admission does not need: who
//! it is for, when it was made, how often it was opened and who joined with it.
//!
//! It is a file of its own because an older version refuses the list of
//! invitations (`api/invites.rs`) when it holds a field it does not know, and
//! then nobody would get in. Nothing here decides who gets in: when this file
//! cannot be read, invitations go on working and the list says what it lacks.

use crate::sidecar_store::{SidecarError, SidecarStore};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
};

pub(crate) const FILE: &str = "join-invites-notes.json";
/// The longest name of who a link is for, in characters.
pub(crate) const LONGEST_NAME: usize = 80;
/// A link without a limit may stand on a web page for years. Past this many the
/// list names the first ones; the number of people stays right.
const MOST_NAMES: usize = 2000;
/// How often one home may ask about links in an hour. A whole class sits behind one address.
const LOOKS_AN_HOUR: u32 = 300;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Notes {
    links: BTreeMap<String, Note>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Note {
    /// Who it is for, as the owner typed it.
    #[serde(rename = "for", skip_serializing_if = "String::is_empty")]
    pub for_whom: String,
    /// The number the page gave its wish for this link.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub once: Option<String>,
    pub made_at: i64,
    /// A number and a time. Never who opened it, or from where.
    pub opened: u32,
    pub last_opened_at: i64,
    pub joined: Vec<Joined>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Joined {
    pub user_id: i64,
    pub at: i64,
}

pub(crate) struct InviteNotes {
    store: SidecarStore<Notes>,
    /// Looks per home: how many, and since when.
    looks: Mutex<HashMap<String, (u32, i64)>>,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

impl InviteNotes {
    pub(crate) fn open(data_dir: &str) -> Self {
        Self { store: SidecarStore::open(data_dir, FILE), looks: Mutex::default() }
    }

    pub(crate) fn file_is_damaged(&self) -> bool {
        self.store.is_damaged()
    }

    /// `None`: it cannot be read.
    pub(crate) fn all(&self) -> Option<Arc<Notes>> {
        self.store.get().ok()
    }

    /// The link that was made for this wish of the page.
    pub(crate) fn made_for(&self, once: &str) -> Option<String> {
        self.all()?.links.iter().find(|(_, note)| note.once.as_deref() == Some(once)).map(|(id, _)| id.clone())
    }

    /// A new link. `listed` says which links there are; notes about others go.
    /// A damaged file is kept under another name and a new one begins here.
    pub(crate) fn made(&self, id: &str, for_whom: &str, once: Option<&str>, listed: impl Fn(&str) -> bool) {
        self.noted(self.store.update_or_replace(|notes| {
            notes.links.retain(|id, _| listed(id));
            notes.links.insert(id.into(), Note { for_whom: for_whom.into(), once: once.map(Into::into), made_at: now(), ..Note::default() });
        }));
    }

    pub(crate) fn is_for(&self, id: &str, for_whom: &str) -> Result<(), SidecarError> {
        self.store.update(|notes| notes.links.entry(id.into()).or_default().for_whom = for_whom.into())
    }

    pub(crate) fn opened(&self, id: &str) {
        self.noted(self.store.update(|notes| {
            let note = notes.links.entry(id.into()).or_default();
            note.opened = note.opened.saturating_add(1);
            note.last_opened_at = now();
        }));
    }

    pub(crate) fn joined(&self, id: &str, user_id: i64) {
        self.noted(self.store.update(|notes| {
            let joined = &mut notes.links.entry(id.into()).or_default().joined;
            if joined.len() < MOST_NAMES {
                joined.push(Joined { user_id, at: now() });
            }
        }));
    }

    pub(crate) fn removed(&self, id: &str) {
        self.noted(self.store.update(|notes| {
            notes.links.remove(id);
        }));
    }

    /// Never fails the caller: nobody is kept out because a note could not be saved.
    fn noted(&self, saved: Result<(), SidecarError>) {
        if let Err(error) = saved {
            tracing::warn!(%error, "a note about an invitation could not be saved; the invitation itself is not touched");
        }
    }

    /// Whether this home may ask about a link once more.
    pub(crate) fn may_look(&self, home: String) -> bool {
        let now = now();
        let mut looks = self.looks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        looks.retain(|_, (_, since)| now.saturating_sub(*since) < 3600);
        if looks.len() >= 10_000 && !looks.contains_key(&home) {
            return false;
        }
        let (count, _) = looks.entry(home).or_insert((0, now));
        *count = count.saturating_add(1);
        *count <= LOOKS_AN_HOUR
    }
}

impl Notes {
    pub(crate) fn of(&self, id: &str) -> Option<&Note> {
        self.links.get(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_damaged_file_stays_until_the_next_link_and_is_kept_then() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::write(dir.path().join(FILE), "broken").unwrap();
        let notes = InviteNotes::open(root);
        notes.opened("a");
        notes.joined("a", 7);
        assert!(notes.all().is_none() && notes.file_is_damaged());
        assert_eq!(std::fs::read_to_string(dir.path().join(FILE)).unwrap(), "broken", "a mere note never writes over it");
        notes.made("b", "Mia", None, |_| true);
        assert_eq!(notes.all().unwrap().of("b").unwrap().for_whom, "Mia");
        let kept = std::fs::read_dir(dir.path()).unwrap().filter(|file| file.as_ref().unwrap().file_name().to_string_lossy().contains(".damaged-")).count();
        assert_eq!(kept, 1);
    }

    #[test]
    fn notes_about_links_that_are_gone_go_with_the_next_one() {
        let dir = tempfile::tempdir().unwrap();
        let notes = InviteNotes::open(dir.path().to_str().unwrap());
        notes.made("a", "", None, |_| true);
        notes.joined("a", 7);
        notes.opened("a");
        notes.made("b", "", None, |id| id == "a");
        let all = notes.all().unwrap();
        assert_eq!((all.of("a").unwrap().joined.len(), all.of("a").unwrap().opened), (1, 1));
        notes.made("c", "", None, |id| id == "b");
        assert!(notes.all().unwrap().of("a").is_none());
    }

    #[test]
    fn one_home_asks_so_often_and_another_is_not_held_up() {
        let dir = tempfile::tempdir().unwrap();
        let notes = InviteNotes::open(dir.path().to_str().unwrap());
        for _ in 0..LOOKS_AN_HOUR {
            assert!(notes.may_look("a".into()));
        }
        assert!(!notes.may_look("a".into()) && notes.may_look("b".into()));
    }
}
