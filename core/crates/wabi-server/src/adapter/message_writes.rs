//! Every change of a stored message. Each says only what changes, so two of
//! them at the same moment cannot undo each other.

use super::{now_micros, Saving, WdbAdapter};
use wabidb::command::EventToWrite;
use wabidb::engine::wabi_store::WabiStore;
use wabidb::error::{Result, WabiError};
use wabidb::projections::messages::{self, FileAttachmentRecord, MessageExtras, MessageRecord};

/// A new message id: `msg_` and 32 hex digits, of which the first twelve say when
/// it was made. So the ids of new messages come after all others, and the list of
/// ids in the database grows at its end instead of all over. `message_repeats.rs`
/// makes them in the same order.
pub(crate) fn new_message_id() -> String {
    format!("msg_{}", uuid::Uuid::now_v7().simple())
}

impl WdbAdapter {
    /// Save a change of one room's messages.
    async fn change_messages(&self, actor_user_id: u64, command: &str, change: EventToWrite) -> Result<()> {
        let EventToWrite { stream_id: room, event_type, payload } = change;
        self.run_room(&room, actor_user_id, command, room.clone(), &event_type, payload, true).await.map(drop)
    }

    /// Give a stored message a new text. A deleted one stays deleted.
    pub(super) async fn rewrite_text(&self, message_id: &str, actor_user_id: u64, text: &str) -> Result<()> {
        // Nothing is stored of a Live one.
        let Some(message) = self.get_message_typed(message_id).await? else { return Ok(()) };
        let change = messages::edited(&message.channel_id, message_id, text, now_micros());
        self.change_messages(actor_user_id, "edit_message", change).await
    }

    /// Delete messages of one room, all of them in one save: either all are
    /// deleted or none is. A message that is not there is passed over.
    /// `actor_user_id` 0: the server itself, because their time was over.
    pub async fn erase_messages(&self, channel_id: &str, message_ids: &[String], actor_user_id: u64) -> Result<()> {
        if message_ids.is_empty() {
            return Ok(());
        }
        let change = messages::deleted(channel_id, message_ids, now_micros(), actor_user_id);
        self.change_messages(actor_user_id, "delete_message", change).await
    }

    /// Delete the oldest messages of a room, as many as one save takes. True when it
    /// has more.
    pub(crate) async fn erase_oldest_messages(&self, channel_id: &str, actor_user_id: u64) -> Result<bool> {
        self.require_local_room_owner(channel_id, "clear_channel_messages")?;
        if self.last_message_made(channel_id)?.is_none() {
            return Ok(false);
        }
        let change = messages::cleared(channel_id, now_micros());
        self.change_messages(actor_user_id, "clear_channel_messages", change).await?;
        Ok(self.last_message_made(channel_id)?.is_some())
    }

    /// Delete every message of a room. When a save fails, the oldest are deleted and
    /// the others are still there.
    pub(super) async fn erase_all_messages(&self, channel_id: &str, actor_user_id: u64) -> Result<()> {
        while self.erase_oldest_messages(channel_id, actor_user_id).await? {}
        Ok(())
    }

    /// Store a message with everything a reader sees: text, files and the
    /// reply, GIF, emoji and marked references in `extras`. `message_id` is
    /// a new one from the caller (`message_repeats.rs`). Returns it with the
    /// time that was stored, in microseconds.
    pub async fn send_message_with_extras(
        &self,
        channel_id: &str,
        user_id: u64,
        content: &str,
        is_spoiler: bool,
        files: &[FileAttachmentRecord],
        extras: MessageExtras,
        message_id: String,
    ) -> Result<(String, i64)> {
        let (message_id, created_at_micros, saving) = self.hand_over_message(channel_id, user_id, content, is_spoiler, files, extras, message_id).await?;
        saving.saved().await?;
        Ok((message_id, created_at_micros))
    }

    /// Whether a new message of this room gets a time after the last stored one
    /// instead of the time it is. Then the last one has to be stored already.
    pub(crate) fn is_ahead_of_the_clock(&self, channel_id: &str) -> bool {
        self.now_in(channel_id) > now_micros()
    }

    /// `send_message_with_extras`, but back as soon as the message has its place in
    /// the line. The messages of a room are stored in the order they get it.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn hand_over_message(
        &self,
        channel_id: &str,
        user_id: u64,
        content: &str,
        is_spoiler: bool,
        files: &[FileAttachmentRecord],
        extras: MessageExtras,
        message_id: String,
    ) -> Result<(String, i64, Saving<'_>)> {
        self.require_local_room_owner(channel_id, "send_message")?;
        // Ahead of the clock only in a DM deleted while the clock was wrong
        // (`now_in`); there each message still comes after the last.
        let mut created_at_micros = self.now_in(channel_id);
        if created_at_micros > now_micros() {
            let last = self.last_message_made(channel_id)?.unwrap_or(0);
            created_at_micros = created_at_micros.max(last.saturating_add(1000));
        }
        let message = MessageRecord {
            message_id,
            channel_id: channel_id.to_string(),
            author_user_id: user_id,
            created_at_micros,
            encrypted_body_ref: crate::upload_uses::plain_upload_text(content),
            is_spoiler,
            files: files.to_vec(),
            extras,
            ..Default::default()
        };
        let EventToWrite { stream_id: room, event_type, payload } = messages::created(&message);
        let owner = self.room_owner_precondition(&room, "send_message")?;
        let saving = self.hand_over(user_id, "send_message", room, &event_type, payload, true, Some(owner)).await?;
        Ok((message.message_id, created_at_micros, saving))
    }

    /// Pin a stored message, or take its pin off. Returns the new state, or
    /// `None` when there is no such stored message (a Live one, or deleted).
    pub async fn toggle_message_pin(&self, message_id: &str, actor_user_id: u64) -> Result<Option<bool>> {
        let Some(message) = self.get_message_typed(message_id).await?.filter(|message| !message.is_deleted) else {
            return Ok(None);
        };
        let pinned = !message.extras.is_pinned;
        let change = messages::pinned(&message.channel_id, message_id, pinned);
        match self.change_messages(actor_user_id, "toggle_pin", change).await {
            Ok(()) => Ok(Some(pinned)),
            // Deleted between the look and the change.
            Err(WabiError::NotFound { .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }
}
