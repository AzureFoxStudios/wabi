// WDB-compat shim.

#[allow(dead_code)]
async fn on_retry_message(socket: SocketRef, data: Value, _state: SioState, _io: SocketIo) {
    // No persisted original command or restart-safe deduplication contract
    // exists for this legacy action. An echo was never a persistence retry.
    let _ = socket.emit("retry-message-error", &json!({
        "channelId": data.get("channelId").and_then(Value::as_str),
        "messageId": data.get("messageId").and_then(Value::as_str),
        "code": "unsupported",
        "error": "Persistence retry is unavailable. Check history before sending again.",
    }));
}

#[allow(dead_code)]
async fn on_mark_messages_as_read(socket: SocketRef, _data: Value, _state: SioState) {
    let _ = socket.emit("messages-read-ack", &json!({}));
}

#[allow(dead_code)]
async fn on_mark_channel_as_read(socket: SocketRef, data: Value, _state: SioState) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let _ = socket.emit("channel-read-ack", &json!({"channelId": channel_id}));
}

/// How many of a room's last messages `sync-newer` answers with.
const SYNCED: u64 = 100;

#[allow(dead_code)]
async fn on_sync_newer(socket: SocketRef, data: Value, state: SioState) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "sync-error").await else { return; };
    let read = async {
        let cutoff = dm_cutoff(&state, identity.user_id, &channel_id).await?;
        let msgs = if state.app.wdb.room_is_live(&channel_id)? {
            state.app.session_messages.read().await.get(&channel_id).cloned().unwrap_or_default()
        } else {
            let mut stored = state.app.wdb.list_messages_typed(&channel_id, SYNCED).await?;
            stored.retain(|message| !crate::ai_spaces::is_hidden(cutoff, message.created_at_micros));
            stored_views(&state, stored).await
        };
        crate::message_content::views_since(&state.app, cutoff, &channel_id, msgs).await
    };
    let mut msgs = match read.await {
        Ok(msgs) => msgs,
        Err(error) => {
            warn!("[sio] sync of {} refused: {}", channel_id, error);
            let _ = socket.emit("sync-error", &json!({"channelId": channel_id, "error": "Messages could not be loaded"}));
            return;
        }
    };
    msgs = crate::latest_messages::newest_to_send(msgs, PAGE_BYTES);
    attach_reactions(&state, &socket, &mut msgs).await;
    answered(&socket, &msgs);
    let _ = socket.emit("sync-newer-result", &json!({
        "channelId": channel_id,
        "messages": msgs,
    }));
}
