use super::{now_micros, WdbAdapter};
use wabidb::engine::wabi_store::WabiStore;
use wabidb::error::Result;
use wabidb::projections::messages::{encode_record, FileAttachmentRecord, MessageExtras, MessageRecord};

impl WdbAdapter {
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
        self.require_local_room_owner(channel_id, "send_message")?;
        let content = &crate::upload_uses::plain_upload_text(content);
        let idem = format!("send_message:{}:{}", channel_id, uuid::Uuid::new_v4());
        // Canonical wire/DB id. Must be stamped into the record BEFORE
        // commit so projection, session_messages, and socket emits agree.
        // Using only commit_seq caused client keyed {#each} collapses when
        // ids collided ("new message eats old").
        // Ahead of the clock only in a DM deleted while the clock was wrong
        // (`now_in`); there each message still comes after the last.
        let mut created_at_micros = self.now_in(channel_id);
        if created_at_micros > now_micros() {
            let newest = self.list_messages_typed(channel_id, 1).await?.last().map_or(0, |last| last.created_at_micros);
            created_at_micros = created_at_micros.max(newest.saturating_add(1000));
        }
        let record = MessageRecord {
            message_id: message_id.clone(),
            channel_id: channel_id.to_string(),
            author_user_id: user_id,
            author_device_id: String::new(),
            created_at_micros,
            encrypted_body_ref: content.to_string(),
            idempotency_key: Some(idem.clone()),
            edit_history: vec![],
            edited_at_micros: None,
            is_deleted: false,
            is_spoiler,
            files: files.to_vec(),
            extras,
        };
        self.run_room(
            channel_id,
            user_id,
            "send_message",
            channel_id.to_string(),
            "message_created",
            1, // 1 = channel
            encode_record(&record),
            true,
            Some(idem),
        )
        .await?;
        Ok((message_id, created_at_micros))
    }

    /// Pin a stored message, or take its pin off. Returns the new state, or
    /// `None` when there is no such stored message (a Live one, or deleted).
    ///
    /// Stored as a `message_edited` event: it carries the whole record, and
    /// the edit time stays as it was, so a pin never reads as an edit.
    pub async fn toggle_message_pin(&self, message_id: &str, actor_user_id: u64) -> Result<Option<bool>> {
        let _rewrite = self.message_rewrite.lock().await;
        let Some(mut message) = self.get_message_typed(message_id).await? else { return Ok(None) };
        if message.is_deleted {
            return Ok(None);
        }
        self.require_local_room_owner(&message.channel_id, "toggle_pin")?;
        message.extras.is_pinned = !message.extras.is_pinned;
        let pinned = message.extras.is_pinned;
        let record = MessageRecord::from(message);
        self.run_room(
            &record.channel_id,
            actor_user_id,
            "toggle_pin",
            record.channel_id.clone(),
            "message_edited",
            1,
            encode_record(&record),
            true,
            None,
        )
        .await?;
        if pinned { self.note_pinned(&record.channel_id, message_id); }
        Ok(Some(pinned))
    }
}
