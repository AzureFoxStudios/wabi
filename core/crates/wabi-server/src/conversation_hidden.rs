//! Who deleted which DM (owner's answer to question 24).
//!
//! Deleting a DM is for the person's own list. While it is deleted they have
//! no access to it (`channel_access::require_access`). When they open it again
//! nothing from before the delete is there for them (`history_cutoff`). When
//! everyone in it deleted it, `conversation_erase` erases it.
//!
//! The marks are in the database, one document for each DM
//! (`server_notes::DELETED_CHATS`). When they cannot be read the DM is closed to
//! everyone. Only DMs are in it; a person leaves a group instead.

use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use wabidb::{error::Result, projections::server_notes::{self, DELETED_CHATS}, store::ProjectionState};

use crate::{adapter::WdbAdapter, moved_files::MovedFile};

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

/// The marks of one DM, by account.
pub type Marks = BTreeMap<u64, Mark>;

/// What versions before layout 3 of the database kept in a file.
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Hidden {
    #[serde(default)]
    channels: BTreeMap<String, Marks>,
}

pub(crate) const OLD_FILE: MovedFile = MovedFile {
    name: "conversation_hidden.json",
    lists: &[DELETED_CHATS],
    read: |bytes| {
        let hidden: Hidden = crate::sidecar_store::from_object(bytes)?;
        Ok(hidden.channels.into_iter().map(|(channel, marks)| ((DELETED_CHATS, channel), json!(marks))).collect())
    },
    write: |tables| Ok(serde_json::to_vec_pretty(&Hidden { channels: server_notes::all(tables, DELETED_CHATS)? }).expect("JSON")),
    is_missed: |_| Ok(false),
    right_when: "nobody ever deleted a private chat for themselves",
    complete: |_, _, _| Ok(None),
};

pub struct ConversationHidden {
    wdb: Arc<WdbAdapter>,
    /// Reading the marks of a DM and saving them again is one step.
    change: tokio::sync::Mutex<()>,
}

fn marks_in(tables: &ProjectionState, channel_id: &str) -> Result<Marks> {
    Ok(server_notes::get(tables, DELETED_CHATS, channel_id)?.unwrap_or_default())
}

/// The first moment that is after every mark of this DM, on a whole
/// millisecond; 0 without marks. It lies in the future only when the clock
/// was ahead at a delete and was put back since. What is written then must
/// not be dated before it, or it would count as deleted.
pub(crate) fn first_free_micros(tables: &ProjectionState, channel_id: &str) -> i64 {
    let marks = marks_in(tables, channel_id).unwrap_or_default();
    marks.values().map(|mark| mark.hidden_before_micros).max()
        .map_or(0, |micros| micros.div_euclid(1000).saturating_add(1).saturating_mul(1000))
}

impl ConversationHidden {
    pub(crate) fn new(wdb: Arc<WdbAdapter>) -> Self {
        Self { wdb, change: Default::default() }
    }

    fn tables(&self) -> &ProjectionState {
        self.wdb.engine().projection_state()
    }

    pub fn mark(&self, channel_id: &str, user_id: i64) -> Result<Option<Mark>> {
        let mut marks = self.marks(channel_id)?;
        Ok(u64::try_from(user_id).ok().and_then(|user| marks.remove(&user)))
    }

    pub fn is_deleted(&self, channel_id: &str, user_id: i64) -> Result<bool> {
        Ok(self.mark(channel_id, user_id)?.is_some_and(|mark| mark.deleted))
    }

    /// Every mark of one DM.
    pub fn marks(&self, channel_id: &str) -> Result<Marks> {
        marks_in(self.tables(), channel_id)
    }

    pub fn channel_ids(&self) -> Result<Vec<String>> {
        server_notes::keys(self.tables(), DELETED_CHATS)
    }

    /// Save the delete for `users`, all in one write. The first of them asked for it.
    pub async fn delete_for(&self, channel_id: &str, users: &[u64], before: i64, boards: &BTreeSet<String>) -> Result<()> {
        self.change(channel_id, users.first().copied().unwrap_or(0), "delete_chat_for_me", |marks| {
            for user in users {
                let mark = marks.entry(*user).or_default();
                // Never earlier than before: a clock that went back brings nothing back.
                mark.hidden_before_micros = mark.hidden_before_micros.max(before);
                mark.deleted = true;
                mark.closed_boards.extend(boards.iter().cloned());
            }
        }).await
    }

    /// The person opens the chat again. What was hidden stays hidden.
    pub async fn reopen_for(&self, channel_id: &str, user_id: i64) -> Result<()> {
        let Ok(user) = u64::try_from(user_id) else { return Ok(()) };
        self.change(channel_id, user, "open_deleted_chat", |marks| {
            if let Some(mark) = marks.get_mut(&user) {
                mark.deleted = false;
            }
        }).await
    }

    /// The DM was erased.
    pub async fn forget(&self, channel_id: &str) -> Result<()> {
        self.change(channel_id, 0, "forget_deleted_chat", Marks::clear).await
    }

    async fn change(&self, channel_id: &str, actor: u64, name: &str, edit: impl FnOnce(&mut Marks)) -> Result<()> {
        let _one_at_a_time = self.change.lock().await;
        let before = self.marks(channel_id)?;
        let mut marks = before.clone();
        edit(&mut marks);
        if marks == before {
            return Ok(());
        }
        let change = if marks.is_empty() {
            server_notes::remove(DELETED_CHATS, channel_id)
        } else {
            server_notes::set(DELETED_CHATS, channel_id, json!(marks))
        };
        self.wdb.save_notes(actor, name, vec![change]).await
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

    async fn open(dir: &std::path::Path) -> ConversationHidden {
        ConversationHidden::new(Arc::new(WdbAdapter::open(dir).await.unwrap()))
    }

    #[tokio::test]
    async fn a_mark_never_moves_back_and_reopening_keeps_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path()).await;
        let boards = BTreeSet::from(["channel:dm-1".to_string()]);
        store.delete_for("dm-1", &[1], 100, &boards).await.unwrap();
        assert!(store.is_deleted("dm-1", 1).unwrap());
        assert!(!store.is_deleted("dm-1", 2).unwrap());
        store.reopen_for("dm-1", 1).await.unwrap();
        store.delete_for("dm-1", &[1], 50, &BTreeSet::new()).await.unwrap();
        store.reopen_for("dm-1", 1).await.unwrap();
        drop(store);
        let store = open(dir.path()).await;
        let again = store.mark("dm-1", 1).unwrap().unwrap();
        assert_eq!(again, Mark { hidden_before_micros: 100, deleted: false, closed_boards: boards });
        assert_eq!(store.channel_ids().unwrap(), ["dm-1"]);
        assert_eq!(first_free_micros(store.tables(), "dm-1"), 1_000);
        store.forget("dm-1").await.unwrap();
        assert_eq!(store.mark("dm-1", 1).unwrap(), None);
        assert_eq!(first_free_micros(store.tables(), "dm-1"), 0);
        // A guest or a missing account has no mark to look up.
        assert_eq!(store.mark("dm-1", -1).unwrap(), None);
    }

    #[test]
    fn the_old_file_is_read_whole_or_not_at_all() {
        let file = br#"{"channels":{"dm-user-8-user-63":{"8":{"hiddenBeforeMicros":7,"deleted":true},"63":{"hiddenBeforeMicros":5,"deleted":false,"closedBoards":["b"]}}}}"#;
        let documents = (OLD_FILE.read)(file).unwrap();
        let marks: Marks = serde_json::from_value(documents[&(DELETED_CHATS, "dm-user-8-user-63".to_string())].clone()).unwrap();
        assert_eq!((marks[&8].deleted, marks[&63].hidden_before_micros), (true, 5));
        for damaged in [b"[]".as_slice(), b"{ damaged", br#"{"channels":{"dm-1":{"8":{"deleted":true}}}}"#, br#"{"chanels":{}}"#] {
            assert!((OLD_FILE.read)(damaged).is_err());
        }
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
