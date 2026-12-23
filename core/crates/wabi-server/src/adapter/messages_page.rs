use super::WdbAdapter;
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
    pub async fn pinned_messages(&self, channel_id: &str) -> Result<Vec<Message>> {
        const MOST: usize = 100;
        let mut known = self.pinned_ids.lock().await;
        if !known.contains_key(channel_id) {
            let (engine, room) = (self.engine.clone(), channel_id.to_owned());
            let ids = tokio::task::spawn_blocking(move || MessagesProjection::pinned_message_ids(&engine.projection_state(), &room))
                .await
                .map_err(|error| wabidb::error::WabiError::Io(std::io::Error::other(error)))??;
            known.insert(channel_id.to_owned(), ids);
        }
        let ids = known.get_mut(channel_id).expect("just put there");
        let mut messages = Vec::new();
        for id in ids.iter() {
            if let Some(message) = self.get_message_typed(id).await? {
                if message.channel_id == channel_id && message.extras.is_pinned && !message.is_deleted {
                    messages.push(message);
                }
            }
        }
        *ids = messages.iter().map(|message| message.message_id.clone()).collect();
        messages.sort_by_key(|message| (message.created_at_micros, message.commit_seq));
        messages.drain(..messages.len().saturating_sub(MOST));
        Ok(messages)
    }

    /// Called after a pin is stored. A room nobody asked about yet needs nothing.
    pub(super) async fn note_pinned(&self, channel_id: &str, message_id: &str) {
        if let Some(ids) = self.pinned_ids.lock().await.get_mut(channel_id) {
            if !ids.iter().any(|id| id == message_id) {
                ids.push(message_id.to_owned());
            }
        }
    }
}
