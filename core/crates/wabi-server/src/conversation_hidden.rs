//! Who deleted which DM (owner's answer to question 24).
//!
//! Deleting a DM is for the person's own list. While it is deleted they have
//! no access to it (`channel_access::require_access`). When they open it again
//! nothing from before the delete is there for them (`history_cutoff`). When
//! everyone in it deleted it, `conversation_erase` erases it.
//!
//! `<data_dir>/conversation_hidden.json`. Missing: nobody deleted anything.
//! Unreadable: every DM is closed to everyone until it is repaired. Only DMs
//! are in it; a person leaves a group instead.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

use crate::sidecar_store::{SidecarError, SidecarStore};

pub const FILE: &str = "conversation_hidden.json";

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Mark {
    /// The person does not see what was made before this moment.
    pub hidden_before_micros: i64,
    /// True from the delete until the person opens the chat again.
    pub deleted: bool,
    /// Whiteboards that existed at the delete. One is a single drawing, so its
    /// old and new parts cannot be told apart.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub closed_boards: BTreeSet<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Hidden {
    /// DM id -> account id -> mark.
    #[serde(default)]
    pub channels: BTreeMap<String, BTreeMap<u64, Mark>>,
}

pub struct ConversationHidden(SidecarStore<Hidden>);

impl ConversationHidden {
    pub fn open(data_dir: &str) -> Self {
        Self(SidecarStore::open(data_dir, FILE))
    }

    /// For Admin › Rules overview.
    pub fn file_is_damaged(&self) -> bool {
        self.0.is_damaged()
    }

    pub fn mark(&self, channel_id: &str, user_id: i64) -> Result<Option<Mark>, SidecarError> {
        let hidden = self.0.get()?;
        Ok(u64::try_from(user_id).ok().and_then(|user| hidden.channels.get(channel_id)?.get(&user).cloned()))
    }

    pub fn is_deleted(&self, channel_id: &str, user_id: i64) -> Result<bool, SidecarError> {
        Ok(self.mark(channel_id, user_id)?.is_some_and(|mark| mark.deleted))
    }

    /// Every mark of one DM.
    pub fn marks(&self, channel_id: &str) -> Result<BTreeMap<u64, Mark>, SidecarError> {
        Ok(self.0.get()?.channels.get(channel_id).cloned().unwrap_or_default())
    }

    /// The first moment that is after every mark of this DM, on a whole
    /// millisecond; 0 without marks. It lies in the future only when the clock
    /// was ahead at a delete and was put back since. What is written then must
    /// not be dated before it, or it would count as deleted.
    pub fn first_free_micros(&self, channel_id: &str) -> i64 {
        let Ok(hidden) = self.0.get() else { return 0 };
        hidden.channels.get(channel_id).and_then(|marks| marks.values().map(|mark| mark.hidden_before_micros).max())
            .map_or(0, |micros| micros.div_euclid(1000).saturating_add(1).saturating_mul(1000))
    }

    pub fn channel_ids(&self) -> Result<Vec<String>, SidecarError> {
        Ok(self.0.get()?.channels.keys().cloned().collect())
    }

    /// Save the delete for `users`, all in one write.
    pub fn delete_for(
        &self,
        channel_id: &str,
        users: &[u64],
        before: i64,
        boards: &BTreeSet<String>,
    ) -> Result<(), SidecarError> {
        self.0.update(|hidden| {
            let marks = hidden.channels.entry(channel_id.to_owned()).or_default();
            for user in users {
                let mark = marks.entry(*user).or_default();
                // Never earlier than before: a clock that went back brings nothing back.
                mark.hidden_before_micros = mark.hidden_before_micros.max(before);
                mark.deleted = true;
                mark.closed_boards.extend(boards.iter().cloned());
            }
        })
    }

    /// The person opens the chat again. What was hidden stays hidden.
    pub fn reopen_for(&self, channel_id: &str, user_id: i64) -> Result<(), SidecarError> {
        self.0.update(|hidden| {
            let mark = u64::try_from(user_id).ok()
                .and_then(|user| hidden.channels.get_mut(channel_id)?.get_mut(&user));
            if let Some(mark) = mark {
                mark.deleted = false;
            }
        })
    }

    /// The DM was erased.
    pub fn forget(&self, channel_id: &str) -> Result<(), SidecarError> {
        self.0.update(|hidden| {
            hidden.channels.remove(channel_id);
        })
    }
}

/// True when all of `people` have the DM deleted right now. An account that is
/// gone counts for nobody.
pub fn all_deleted(marks: &BTreeMap<u64, Mark>, people: &[u64]) -> bool {
    people.iter().all(|user| marks.get(user).is_some_and(|mark| mark.deleted))
}

/// What nobody in `people` can see any more, if all of them have a mark.
pub fn unseen_before(marks: &BTreeMap<u64, Mark>, people: &[u64]) -> Option<i64> {
    people.iter()
        .map(|user| marks.get(user).map(|mark| mark.hidden_before_micros))
        .collect::<Option<Vec<_>>>()?
        .into_iter()
        .min()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mark_never_moves_back_and_reopening_keeps_it() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_str().unwrap();
        let store = ConversationHidden::open(data_dir);
        let boards = BTreeSet::from(["channel:dm-1".to_string()]);
        store.delete_for("dm-1", &[1], 100, &boards).unwrap();
        assert!(store.is_deleted("dm-1", 1).unwrap());
        assert!(!store.is_deleted("dm-1", 2).unwrap());
        store.reopen_for("dm-1", 1).unwrap();
        store.delete_for("dm-1", &[1], 50, &BTreeSet::new()).unwrap();
        store.reopen_for("dm-1", 1).unwrap();
        let again = ConversationHidden::open(data_dir).mark("dm-1", 1).unwrap().unwrap();
        assert_eq!(again, Mark { hidden_before_micros: 100, deleted: false, closed_boards: boards });
        store.forget("dm-1").unwrap();
        assert_eq!(store.mark("dm-1", 1).unwrap(), None);
        // A guest or a missing account has no mark to look up.
        assert_eq!(store.mark("dm-1", -1).unwrap(), None);
    }

    #[test]
    fn erasing_needs_everyone_to_have_it_deleted_now() {
        let mark = |before, deleted| Mark { hidden_before_micros: before, deleted, ..Default::default() };
        let marks = BTreeMap::from([(1, mark(10, true)), (2, mark(20, false))]);
        assert!(!all_deleted(&marks, &[1, 2]), "2 opened it again");
        assert!(all_deleted(&marks, &[1]), "2 is no longer here");
        assert_eq!(unseen_before(&marks, &[1, 2]), Some(10));
        assert_eq!(unseen_before(&marks, &[1, 3]), None, "3 still sees everything");
    }
}
