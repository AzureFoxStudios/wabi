use super::WdbAdapter;
use wabidb::{
    domain::Message,
    error::{Result, WabiError},
    projections::messages::{MessagePage, MessagePageCursor, MessagesProjection},
};

/// What a page of messages takes at most. A usual one has a few thousand bytes; the largest message
/// is half of this.
pub(crate) const PAGE_BYTES: usize = 2 * 1024 * 1024;

fn told(page: MessagePage) -> (Vec<Message>, bool) {
    (page.messages.into_iter().map(Message::from).collect(), page.has_more)
}

impl WdbAdapter {
    /// One page of a room in chronological order, and whether there are more messages in the
    /// direction that was asked for. The cursor must be a message of this room.
    pub async fn list_messages_page(
        &self,
        channel_id: &str,
        cursor: MessagePageCursor<'_>,
        limit: usize,
    ) -> Result<(Vec<Message>, bool)> {
        MessagesProjection::list_messages_page(self.engine.projection_state(), channel_id, cursor, limit).map(told)
    }

    /// `list_messages_page` that ends where the messages would take more than `most` bytes, but not
    /// before the first one: the ones next to the cursor are in it, and the flag says that there
    /// are more.
    pub async fn list_messages_within(&self, channel_id: &str, cursor: MessagePageCursor<'_>, limit: usize, most: usize) -> Result<(Vec<Message>, bool)> {
        MessagesProjection::list_messages_within(self.engine.projection_state(), channel_id, cursor, limit, most).map(told)
    }

    /// The newest messages of a room, oldest first, for who needs only some of each: what `keep`
    /// makes of them is in memory together, and not the messages.
    pub async fn latest_messages<T>(&self, channel_id: &str, limit: usize, mut keep: impl FnMut(Message) -> T) -> Result<Vec<T>> {
        let mut kept = Vec::new();
        let mut before: Option<String> = None;
        while kept.len() < limit {
            let cursor = before.as_deref().map_or(MessagePageCursor::Latest, MessagePageCursor::Before);
            let (page, more) = match self.list_messages_within(channel_id, cursor, limit - kept.len(), PAGE_BYTES).await {
                // The message to read on from was removed for good meanwhile.
                Err(WabiError::Validation { .. }) if before.is_some() => break,
                page => page?,
            };
            before = page.first().map(|message| message.message_id.clone());
            kept.extend(page.into_iter().rev().map(&mut keep));
            if !more || before.is_none() {
                break;
            }
        }
        kept.reverse();
        Ok(kept)
    }

    /// When the last message of a room was made. `None`: the room is empty. A message that
    /// nobody can read is on no page, and it is there all the same.
    pub fn last_message_made(&self, channel_id: &str) -> Result<Option<i64>> {
        MessagesProjection::last_made(self.engine.projection_state(), channel_id)
    }

    /// The pinned messages of a room, oldest first, the newest hundred of them, or as many as two
    /// pages hold.
    pub async fn pinned_messages(&self, channel_id: &str) -> Result<Vec<Message>> {
        let found = MessagesProjection::pinned_messages(self.engine.projection_state(), channel_id, 100, 2 * PAGE_BYTES)?;
        Ok(found.into_iter().map(Message::from).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

    /// All of it is still so after a restart.
    #[tokio::test]
    async fn reactions_on_many_messages_can_be_taken_back_and_deleted_with_the_message() {
        let folder = tempfile::tempdir().unwrap();
        let store = WdbAdapter::open(folder.path()).await.unwrap();
        let user = store.create_user("one", None, "hash").await.unwrap();
        let room = store.create_channel("room", ChannelKind::Text, user, false).await.unwrap();
        let mut messages = vec![];
        for n in 0..180 {
            let id = store.send_message(&room, user, &format!("message {n}"), false, &[]).await.unwrap();
            store.add_reaction(&id, user, "👍").await.unwrap();
            messages.push(id);
        }
        let [taken_back, deleted, both, kept] = [&messages[0], &messages[1], &messages[2], &messages[3]];
        store.remove_reaction(taken_back, user, "👍").await.unwrap();
        store.delete_message(deleted, user).await.unwrap();
        store.add_reaction(both, user, "🎉").await.unwrap();
        let check = |store: WdbAdapter| {
            let (taken_back, deleted, both, kept) = (taken_back.clone(), deleted.clone(), both.clone(), kept.clone());
            async move {
                assert_eq!(store.list_reactions(&taken_back).await.unwrap().len(), 0);
                assert_eq!(store.list_reactions(&both).await.unwrap().len(), 2);
                assert_eq!(store.list_reactions(&kept).await.unwrap().len(), 1);
                assert!(store.get_message_typed(&deleted).await.unwrap().is_none_or(|message| message.is_deleted));
                assert!(store.get_message_typed(&kept).await.unwrap().is_some());
            }
        };
        check(store).await;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let again = loop {
            match WdbAdapter::open(folder.path()).await {
                Ok(store) => break store,
                Err(error) => {
                    assert!(std::time::Instant::now() < deadline, "{error}");
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            }
        };
        check(again).await;
    }

    /// Two people edit and pin the same message at the same moment.
    #[tokio::test]
    async fn an_edit_and_a_pin_at_the_same_moment_do_not_undo_each_other() {
        let folder = tempfile::tempdir().unwrap();
        let store = WdbAdapter::open(folder.path()).await.unwrap();
        let user = store.create_user("one", None, "hash").await.unwrap();
        let room = store.create_channel("room", ChannelKind::Text, user, false).await.unwrap();
        for n in 0..20 {
            let id = store.send_message(&room, user, "before", false, &[]).await.unwrap();
            let words = format!("words {n}");
            let (edited, pinned) =
                tokio::join!(store.edit_message(&id, user, &words), store.toggle_message_pin(&id, user));
            edited.unwrap();
            assert_eq!(pinned.unwrap(), Some(true));
            let now = store.get_message_typed(&id).await.unwrap().unwrap();
            assert_eq!((now.content, now.extras.is_pinned), (words, true));
        }
        assert_eq!(store.pinned_messages(&room).await.unwrap().len(), 20);
    }

    #[tokio::test]
    async fn ids_of_new_messages_come_one_after_the_other() {
        let folder = tempfile::tempdir().unwrap();
        let store = WdbAdapter::open(folder.path()).await.unwrap();
        let user = store.create_user("one", None, "hash").await.unwrap();
        let room = store.create_channel("room", ChannelKind::Text, user, false).await.unwrap();
        let mut ids = vec![];
        for _ in 0..50 {
            ids.push(store.send_message(&room, user, "words", false, &[]).await.unwrap());
        }
        assert!(ids.is_sorted());
        for id in &ids {
            let digits = id.strip_prefix("msg_").unwrap();
            assert!(digits.len() == 32 && digits.bytes().all(|digit| matches!(digit, b'0'..=b'9' | b'a'..=b'f')), "{id}");
        }
    }

    #[tokio::test]
    async fn a_room_with_more_messages_than_one_save_deletes_is_emptied() {
        let folder = tempfile::tempdir().unwrap();
        let store = WdbAdapter::open(folder.path()).await.unwrap();
        let user = store.create_user("one", None, "hash").await.unwrap();
        let room = store.create_channel("room", ChannelKind::Text, user, false).await.unwrap();
        let other = store.create_channel("other", ChannelKind::Text, user, false).await.unwrap();
        let first = store.send_message(&room, user, "first", false, &[]).await.unwrap();
        let events: Vec<_> = (0..wabidb::projections::messages::MOST_AT_ONCE)
            .map(|n| {
                wabidb::projections::messages::created(&wabidb::projections::messages::MessageRecord {
                    message_id: format!("m{n}"),
                    channel_id: room.clone(),
                    author_user_id: user,
                    created_at_micros: 1,
                    ..Default::default()
                })
            })
            .collect();
        store
            .engine()
            .run_command(wabidb::command::CommandCommit {
                room_owner_precondition: Some(store.room_owner_precondition(&room, "test").unwrap()),
                caller_user_id: user,
                command_name: "test".into(),
                idempotency_key: None,
                events,
                essential: true,
            })
            .await
            .unwrap();
        let elsewhere = store.send_message(&other, user, "elsewhere", false, &[]).await.unwrap();
        assert!(store.erase_oldest_messages(&room, user).await.unwrap(), "one is left");
        assert_eq!(store.list_messages_typed(&room, 9).await.unwrap().len(), 1);
        store.clear_channel_messages(&room, user).await.unwrap();
        assert!(store.list_messages_typed(&room, 9).await.unwrap().is_empty());
        assert!(!store.erase_oldest_messages(&room, user).await.unwrap());
        assert!(store.get_message_typed(&first).await.unwrap().unwrap().is_deleted);
        assert_eq!(store.list_messages_typed(&other, 9).await.unwrap()[0].message_id, elsewhere);
    }
}
