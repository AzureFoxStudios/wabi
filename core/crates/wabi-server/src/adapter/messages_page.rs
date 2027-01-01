use super::WdbAdapter;
use std::{collections::{HashMap, HashSet}, sync::Arc};
use wabidb::{
    engine::wabi_store::WabiStore,
    domain::Message,
    error::{Result, WabiError},
    projections::messages::{MessagePageCursor, MessagesProjection},
};

/// What a page of messages takes at most. A usual one has a few thousand bytes; the largest message
/// is half of this.
pub(crate) const PAGE_BYTES: usize = 2 * 1024 * 1024;

/// What a message takes in an answer, roughly.
fn bytes_of(message: &Message) -> usize {
    let extras = &message.extras;
    let files: usize = message.files.iter().map(|file| 100 + file.file_url.len() + file.file_name.len()).sum();
    // A control character is written as six.
    let control = message.content.bytes().filter(|byte| *byte < b' ').count();
    300 + message.content.len() + 5 * control + files + [&extras.reply_to, &extras.gif_url, &extras.emoji_url, &extras.entities_json]
        .into_iter().flatten().map(String::len).sum::<usize>()
}

impl WdbAdapter {
    /// `list_messages_page` that ends where the messages would take more than `most` bytes, but not
    /// before the first one: the ones next to the cursor are in it, and the flag says that there
    /// are more. They are read a few at a time, so very large ones are never in memory together.
    pub async fn list_messages_within(&self, channel_id: &str, cursor: MessagePageCursor<'_>, limit: usize, most: usize) -> Result<(Vec<Message>, bool)> {
        let after = matches!(cursor, MessagePageCursor::After(_));
        let latest = matches!(cursor, MessagePageCursor::Latest);
        let mut last = match cursor {
            MessagePageCursor::Latest => None,
            MessagePageCursor::Before(id) | MessagePageCursor::After(id) => Some(id.to_owned()),
        };
        let (mut taken, mut bytes, mut few) = (Vec::new(), 0, 10);
        let more = loop {
            let cursor = match last.as_deref() {
                None => MessagePageCursor::Latest,
                Some(id) if after => MessagePageCursor::After(id),
                Some(id) => MessagePageCursor::Before(id),
            };
            let (mut page, more) = match self.list_messages_page(channel_id, cursor, few.min(limit - taken.len())).await {
                // The message to read on from was removed for good meanwhile.
                Err(WabiError::Validation { .. }) if !taken.is_empty() => break true,
                // One damaged record does not close the room.
                Err(error) if latest && !matches!(error, WabiError::Validation { .. }) => {
                    tracing::warn!("a page of {channel_id} could not be read: {error}");
                    (taken, bytes) = (Vec::new(), 0);
                    let mut page = self.list_messages_typed(channel_id, limit as u64 + 1).await?;
                    let more = page.len() > limit;
                    page.drain(..page.len().saturating_sub(limit));
                    (page, more)
                }
                page => page?,
            };
            if !after {
                page.reverse();
            }
            let mut full = false;
            for message in page {
                let next = bytes + bytes_of(&message);
                full = !taken.is_empty() && next > most;
                if full {
                    break;
                }
                bytes = next;
                taken.push(message);
            }
            let Some(message) = taken.last().filter(|_| more && !full && taken.len() < limit) else { break more || full };
            last = Some(message.message_id.clone());
            few = (most.saturating_sub(bytes) / (bytes / taken.len()).max(1)).clamp(1, 100);
        };
        if !after {
            taken.reverse();
        }
        Ok((taken, more))
    }

    /// The newest messages of a room, oldest first, for who needs only some of each: what `keep`
    /// makes of them is in memory together, and not the messages.
    pub async fn latest_messages<T>(&self, channel_id: &str, limit: usize, mut keep: impl FnMut(Message) -> T) -> Result<Vec<T>> {
        let mut kept = Vec::new();
        let mut before: Option<String> = None;
        while kept.len() < limit {
            let cursor = before.as_deref().map_or(MessagePageCursor::Latest, MessagePageCursor::Before);
            let (page, more) = match self.list_messages_within(channel_id, cursor, limit - kept.len(), PAGE_BYTES).await {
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

    /// The pinned messages of a room, oldest first, the newest hundred of them, or as many as two
    /// pages hold.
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
        let here = |message: &Message| message.channel_id == channel_id && message.extras.is_pinned && !message.is_deleted;
        let mut times = Vec::new();
        for id in &ids {
            if let Some(message) = self.get_message_typed(id).await?.filter(here) {
                times.push((message.created_at_micros, message.commit_seq, id));
            }
        }
        times.sort_unstable_by(|one, other| other.cmp(one));
        let (mut messages, mut bytes) = (Vec::new(), 0);
        for (_, _, id) in times.into_iter().take(MOST) {
            let Some(message) = self.get_message_typed(id).await?.filter(here) else { continue };
            bytes += bytes_of(&message);
            if bytes > 2 * PAGE_BYTES && !messages.is_empty() {
                break;
            }
            messages.push(message);
        }
        messages.reverse();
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
