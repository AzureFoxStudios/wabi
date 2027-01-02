use super::{now_micros, WdbAdapter};
use crate::channel_access::gate_of;
use wabidb::command::{CommandCommit, EventToWrite};
use wabidb::domain::Message;
use wabidb::engine::wabi_store::WabiStore;
use wabidb::error::{Result, WabiError};
use wabidb::projections::messages::{encode_record, FileAttachmentRecord, MessageExtras, MessageRecord};

impl WdbAdapter {
    /// A stored message to change, with its room's turn. A change reads the
    /// whole message and writes it back, and nobody of that room may do the same
    /// in between; the other rooms do not wait.
    async fn to_rewrite(&self, message_id: &str) -> Result<Option<(tokio::sync::MutexGuard<'_, ()>, Message)>> {
        let Some(message) = self.get_message_typed(message_id).await? else { return Ok(None) };
        let turn = gate_of(&self.message_rewrite, &message.channel_id).lock().await;
        // It can have changed while this waited. Its room never does.
        Ok(self.get_message_typed(message_id).await?.map(|message| (turn, message)))
    }

    /// Give a stored message a new text. A deleted one stays deleted.
    pub(super) async fn rewrite_text(&self, message_id: &str, actor_user_id: u64, text: &str) -> Result<()> {
        let Some((_turn, mut message)) = self.to_rewrite(message_id).await? else { return Ok(()) };
        if message.is_deleted {
            // Rewriting the record would bring a deleted message back.
            return Err(WabiError::NotFound { what: format!("message {message_id}") });
        }
        message.content = text.to_string();
        // Marked places and pages are positions in the old text.
        message.extras.entities_json = None;
        message.edited_at_micros = Some(now_micros());
        self.save_rewritten(message, actor_user_id, "edit_message").await
    }

    async fn save_rewritten(&self, message: Message, actor_user_id: u64, command: &str) -> Result<()> {
        let record = MessageRecord::from(message);
        self.run_room(
            &record.channel_id,
            actor_user_id,
            command,
            record.channel_id.clone(),
            "message_edited",
            encode_record(&record),
            true,
        )
        .await?;
        Ok(())
    }

    /// Empty messages of one room, all of them in one save: either all are
    /// deleted or none is. A message that is not there is passed over.
    pub async fn erase_messages(&self, channel_id: &str, message_ids: &[String], actor_user_id: u64) -> Result<()> {
        let _turn = gate_of(&self.message_rewrite, channel_id).lock().await;
        let mut events = Vec::with_capacity(message_ids.len());
        for message_id in message_ids {
            let Some(mut message) = self.get_message_typed(message_id).await? else { continue };
            message.is_deleted = true;
            message.edited_at_micros = Some(now_micros());
            let mut record = MessageRecord::from(message);
            // The change itself must not carry the deleted text once more.
            record.erase_content();
            events.push(EventToWrite {
                payload: encode_record(&record),
                stream_id: record.channel_id,
                event_type: "message_deleted".into(),
            });
        }
        if events.is_empty() {
            return Ok(());
        }
        self.engine
            .run_command(CommandCommit {
                room_owner_precondition: Some(self.room_owner_precondition(channel_id, "delete_message")?),
                caller_user_id: actor_user_id,
                command_name: "delete_message".into(),
                idempotency_key: None,
                events,
                essential: true,
            })
            .await?;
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
        self.require_local_room_owner(channel_id, "send_message")?;
        let content = &crate::upload_uses::plain_upload_text(content);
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
            idempotency_key: None,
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
            encode_record(&record),
            true,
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
        let Some((_turn, mut message)) = self.to_rewrite(message_id).await? else { return Ok(None) };
        if message.is_deleted {
            return Ok(None);
        }
        message.extras.is_pinned = !message.extras.is_pinned;
        let (pinned, channel_id) = (message.extras.is_pinned, message.channel_id.clone());
        self.save_rewritten(message, actor_user_id, "toggle_pin").await?;
        if pinned { self.note_pinned(&channel_id, message_id); }
        Ok(Some(pinned))
    }
}
