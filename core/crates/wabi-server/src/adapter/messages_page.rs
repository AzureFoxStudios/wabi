use super::WdbAdapter;
use std::{collections::{HashMap, HashSet}, sync::Arc};
use wabidb::{
    engine::wabi_store::WabiStore,
    domain::Message,
    error::Result,
    projections::messages::{MessagePageCursor, MessagesProjection},
};

impl WdbAdapter {
    /// One durable page in chronological order, with a directional continuation
    /// flag. The projection verifies that any cursor belongs to this channel.
    pub async fn list_messages_page(
        &self,
        channel_id: &str,
        cursor: MessagePageCursor<'_>,
        limit: usize,
    ) -> Result<(Vec<Message>, bool)> {
        let page = MessagesProjection::list_messages_page(
            &self.engine.projection_state(),
            channel_id,
            cursor,
            limit,
        )?;
        Ok((page.messages.into_iter().map(Message::from).collect(), page.has_more))
    }

    /// The pinned messages of a room, oldest first, the newest hundred of them.
    ///
    /// Nothing stored lists pins, so the first question about a room reads the
    /// whole room once. After that only ids are kept in memory: each answer
    /// looks its messages up again, so one unpinned or removed since is left out.
    /// That read takes a while in a long room; only questions about the same
    /// room wait for it, and pinning never does (`note_pinned`).
    pub async fn pinned_messages(&self, channel_id: &str) -> Result<Vec<Message>> {
        const MOST: usize = 100;
        // From here on `note_pinned` is heard for this room, so nothing pinned
        // while the room is read can be missed.
        let reading = self.pin_lists().entry(channel_id.to_owned()).or_default().reading.clone();
        {
            let _reading = reading.lock().await;
            if !self.pin_lists().get(channel_id).is_some_and(|list| list.complete) {
                let (engine, room) = (self.engine.clone(), channel_id.to_owned());
                let found = tokio::task::spawn_blocking(move || MessagesProjection::pinned_message_ids(&engine.projection_state(), &room))
                    .await
                    .map_err(|error| wabidb::error::WabiError::Io(std::io::Error::other(error)))??;
                let mut lists = self.pin_lists();
                let list = lists.entry(channel_id.to_owned()).or_default();
                list.ids.extend(found);
                list.complete = true;
            }
        }
        let ids = self.pin_lists().get(channel_id).map(|list| list.ids.clone()).unwrap_or_default();
        let mut messages = Vec::new();
        for id in &ids {
            if let Some(message) = self.get_message_typed(id).await? {
                if message.channel_id == channel_id && message.extras.is_pinned && !message.is_deleted {
                    messages.push(message);
                }
            }
        }
        messages.sort_by_key(|message| (message.created_at_micros, message.commit_seq));
        messages.drain(..messages.len().saturating_sub(MOST));
        Ok(messages)
    }

    /// Called after a pin is stored, under locks that sending and editing need:
    /// it must not wait. A room nobody asked about yet needs nothing.
    pub(super) fn note_pinned(&self, channel_id: &str, message_id: &str) {
        if let Some(list) = self.pin_lists().get_mut(channel_id) {
            list.ids.insert(message_id.to_owned());
        }
    }

    fn pin_lists(&self) -> std::sync::MutexGuard<'_, HashMap<String, PinList>> {
        self.pin_lists.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// The messages of one room that may be pinned.
#[derive(Default)]
pub(super) struct PinList {
    ids: HashSet<String>,
    /// The whole room was read; until then `ids` holds only what was pinned since.
    complete: bool,
    reading: Arc<tokio::sync::Mutex<()>>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use wabidb::domain::ChannelKind;

    /// The engine keeps only some files open. Taking a reaction back and deleting the
    /// message work on the ones it had closed, and all of it is there after a restart.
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
        wabidb::engine::locks::ProjectionState::remove_saved_projections_for_tests(folder.path());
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

    #[tokio::test]
    async fn reading_one_long_room_for_its_pins_holds_up_nobody_else() {
        let folder = tempfile::tempdir().unwrap();
        let store = WdbAdapter::open(folder.path()).await.unwrap();
        let user = store.create_user("one", None, "hash").await.unwrap();
        let long = store.create_channel("long", ChannelKind::Text, user, false).await.unwrap();
        let other = store.create_channel("other", ChannelKind::Text, user, false).await.unwrap();
        let before = store.send_message(&long, user, "before", false, &[]).await.unwrap();
        let meanwhile = store.send_message(&long, user, "meanwhile", false, &[]).await.unwrap();
        let elsewhere = store.send_message(&other, user, "elsewhere", false, &[]).await.unwrap();
        store.toggle_message_pin(&before, user).await.unwrap();
        // Somebody's first question about the long room is being answered.
        let reading = store.pin_lists().entry(long.clone()).or_default().reading.clone();
        let busy = reading.lock().await;
        let ids = |messages: Vec<Message>| messages.into_iter().map(|message| message.message_id).collect::<Vec<_>>();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            store.toggle_message_pin(&meanwhile, user).await.unwrap();
            store.toggle_message_pin(&elsewhere, user).await.unwrap();
            assert_eq!(ids(store.pinned_messages(&other).await.unwrap()), [elsewhere]);
        }).await.expect("others wait for the long room");
        drop(busy);
        assert_eq!(ids(store.pinned_messages(&long).await.unwrap()), [before, meanwhile]);
    }
}
