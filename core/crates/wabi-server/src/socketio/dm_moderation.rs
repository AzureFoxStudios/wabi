// WDB-compat shim: this file calls `state.app.wdb.X(...)` for
// methods the WDB doesn't have equivalents for yet
// (is_user_muted, mute_user, etc.).
// The compat WdbClient in `db/` returns no-op defaults for all
// of these. When WDB has the corresponding engine methods, this
// file can be migrated to use `state.app.wdb.X(...)` instead.
// The compat shim itself is a temporary layer and will be removed
// once the last socketio file is migrated.

#[allow(dead_code)]
async fn on_create_dm(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let target_user_id = match data.get("targetUserId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };

    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let my_user_id = identity.user_id;

    // Auth check — guests cannot create DMs
    if my_user_id <= 0 || identity.is_guest {
        let _ = socket.emit("dm-error", &json!({ "error": "Guests cannot create DMs" }));
        return;
    }

    // Build stable DM channel id: dm-user-{a}-user-{b}
    // Ensure targetUserId is a clean numeric ID, stripping "user-" prefix if present
    let clean_target_user_id = target_user_id.strip_prefix("user-").unwrap_or(&target_user_id);
    let parsed_target_user_id = match clean_target_user_id.parse::<i64>() {
        Ok(id) => id,
        Err(_) => {
            let _ = socket.emit("dm-error", &json!({"error": "Choose a valid member"}));
            return;
        }
    };
    if parsed_target_user_id <= 0 || parsed_target_user_id == my_user_id {
        let _ = socket.emit("dm-error", &json!({"error": "Target must be an active registered user"}));
        return;
    }
    // Account identity exists independently of whether the recipient is connected.
    // Reuse the validated record for the display name instead of a presence lookup.
    let target_username = match state.app.wdb.get_user(parsed_target_user_id as u64).await {
        Ok(Some(user)) if user.is_active && !user.password_hash.is_empty() => user.username,
        _ => {
            let _ = socket.emit("dm-error", &json!({"error": "Target must be an active registered user"}));
            return;
        }
    };

    if let Some(refusal) = crate::member_ai::private_chat_refusal(&state.app, my_user_id as u64, parsed_target_user_id as u64).await {
        let _ = socket.emit("dm-error", &json!({"error": refusal}));
        return;
    }

    let my_stable_id = format!("user-{}", my_user_id);
    let target_stable_id = format!("user-{}", parsed_target_user_id);

    // Sort the two IDs to get a canonical channel id regardless of who initiates
    let member_ids = [my_stable_id.clone(), target_stable_id.clone()];
    let mut sorted = member_ids.to_vec();
    sorted.sort();
    let channel_id = format!("dm-{}", sorted.join("-"));

    // An erase that was cut short ends before anything new is made. Almost
    // always `finish_before_opening` has done it all by now.
    match crate::conversation_erase::finish_part(&state.app, &channel_id, None).await {
        Ok(true) => {}
        Ok(false) => {
            // Without the id: apps open the chat an error names, and show no words then.
            let _ = socket.emit("dm-error", &json!({ "error": "This chat is still being cleared. Try again in a moment." }));
            return;
        }
        Err(error) => {
            warn!("[sio] create-dm: {}: {}", channel_id, error);
            let _ = socket.emit("dm-error", &json!({ "error": "Failed to open DM", "channelId": channel_id }));
            return;
        }
    }

    // Repeat creation is an open-conversation command. A valid existing pair
    // returns the same success shape so a reconnect cannot strand the UI.
    let existing = match state.app.wdb.get_channel(&channel_id).await {
        Ok(Some(channel)) if channel.channel_kind == wabidb::domain::ChannelKind::Dm => {
            match state.app.wdb.list_channel_members(&channel_id).await {
                Ok(members) if members.len() == 2 && members.iter().any(|m| m.user_id == my_user_id as u64)
                    && members.iter().any(|m| m.user_id == parsed_target_user_id as u64) => true,
                _ => {
                    let _ = socket.emit("dm-error", &json!({ "error": "DM membership is unavailable", "channelId": channel_id }));
                    return;
                }
            }
        }
        Ok(Some(_)) => {
            let _ = socket.emit("dm-error", &json!({ "error": "Conversation ID is unavailable", "channelId": channel_id }));
            return;
        }
        Ok(None) => false,
        Err(error) => {
            warn!("[sio] create-dm: failed to read channel {}: {}", channel_id, error);
            let _ = socket.emit("dm-error", &json!({ "error": "Failed to open DM", "channelId": channel_id }));
            return;
        }
    };

    // Opening a DM they deleted brings it back into their list, and nothing
    // that was in it. The other person is not told.
    let mut reopened = false;
    if existing {
        let answer = match state.app.conversation_hidden.is_deleted(&channel_id, my_user_id) {
            Ok(true) => { reopened = true; state.app.conversation_hidden.reopen_for(&channel_id, my_user_id) }
            Ok(false) => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = answer {
            warn!("[sio] create-dm: {}: {}", channel_id, error);
            let _ = socket.emit("dm-error", &json!({ "error": "Failed to open DM", "channelId": channel_id }));
            return;
        }
    }

    // Register the encrypted-by-default boundary before the new channel can
    // accept messages. Reopening an older DM preserves its existing policy.
    if !existing {
        // A deleted DM keeps its messages; re-creating it must not serve the
        // ones whose retention ran out. If expiry cannot be checked, refuse.
        let now_micros = chrono::Utc::now().timestamp_micros();
        if let Err(error) = crate::api::retention_policy::sweep_expired_channel(&state.app, &channel_id, now_micros, crate::api::retention_policy::TOGETHER).await {
            warn!("[sio] create-dm: retention sweep failed for {}: {}", channel_id, error);
            let _ = socket.emit("dm-error", &json!({ "error": "Failed to open DM", "channelId": channel_id }));
            return;
        }
        // A new chat starts with bots switched off. An unreadable file says
        // that already.
        if let Err(crate::sidecar_store::SidecarError::NotSaved(error)) = state.app.conversation_bots.forget(&channel_id) {
            warn!("[sio] create-dm: bot switch of {}: {}", channel_id, error);
            let _ = socket.emit("dm-error", &json!({ "error": "Could not prepare private conversation", "channelId": channel_id }));
            return;
        }
        // An AI has no device to encrypt with. The member agreed on the Allow page
        // that the server reads the chat with their own AI; with any other bot
        // they choose that here, as before.
        let data_dir = &state.app.config.data_dir;
        let prepared = if crate::api::ai_private_chat::is_own_ai(&state.app, my_user_id, parsed_target_user_id).await {
            crate::api::e2ee::mark_new_room_readable(data_dir, &channel_id, my_user_id).map(|_| ())
        } else {
            crate::api::e2ee::mark_new_room_pending(data_dir, &channel_id)
        };
        if let Err(error) = prepared {
            warn!("[e2ee] failed to prepare new DM {}: {}", channel_id, error);
            let _ = socket.emit("dm-error", &json!({ "error": "Could not prepare private conversation", "channelId": channel_id }));
            return;
        }
    }

    // Persist DM channel to WDB
    if !existing { if let Err(e) = state
        .app
        .wdb
        .create_dm_channel(&channel_id, &format!("DM with {}", target_username), Some(&sorted), my_user_id)
        .await
    {
        // The other side, or the member's AI, may have made it at this moment.
        if !matches!(state.app.wdb.get_channel(&channel_id).await, Ok(Some(channel)) if channel.channel_kind == wabidb::domain::ChannelKind::Dm) {
            warn!("[sio] create-dm: failed to create channel {}: {}", channel_id, e);
            let _ = socket.emit("dm-error", &json!({ "error": "Failed to create DM", "channelId": channel_id }));
            return;
        }
    }}

    let mut dm_channel = json!({
        "id": channel_id,
        "name": format!("DM with {}", target_username),
        "type": "dm",
        "createdAt": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
        "members": sorted,
        "otherUser": {
            "id": target_stable_id,
            "username": target_username,
            "color": "#98D8C8",
            "status": "offline",
        },
        "minRole": "member",
    });
    crate::api::channels::tell_retention(&state.app, &mut dm_channel).await;
    let dm_event = json!({
        "channelId": channel_id,
        "channel": dm_channel,
        "otherUser": {
            "id": target_stable_id,
            "username": target_username,
            "color": "#98D8C8",
            "status": "offline",
        }
    });

    // The initiator can send before its client processes dm-created/join.
    socket.join(channel_id.clone());
    // Emit dm-created to the initiating socket
    let _ = socket.emit("dm-created", &dm_event);
    if existing && !reopened { return; }
    // Emit dm-channel-added to the two participants only — never broadcast
    // to all clients (that leaks DM existence to non-participants).
    let _ = io
        .to(format!("user-{}", my_user_id))
        .emit("dm-channel-added", &dm_event)
        .await;
    if reopened { return; }
    // The recipient's "other user" is the initiator, not the recipient themself.
    let mut recipient_event = dm_event.clone();
    let initiator = json!({
        "id": my_stable_id, "username": identity.username,
        "color": "#98D8C8", "status": "offline",
    });
    recipient_event["otherUser"] = initiator.clone();
    recipient_event["channel"]["otherUser"] = initiator;
    recipient_event["channel"]["name"] = json!(format!("DM with {}", identity.username));
    let _ = io
        .to(target_stable_id)
        .emit("dm-channel-added", &recipient_event)
        .await;
}


/// Called with the membership gate held for writing. The chat that was deleted:
/// what is left of it is erased when the gate and the sign-in check are gone.
#[allow(dead_code)]
async fn on_delete_dm(socket: SocketRef, data: Value, state: SioState, io: SocketIo, looked: Option<&crate::upload_uses::ChatFiles<'_>>) -> Option<String> {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return None,
    };

    // Auth check first: a missing DM id answers like someone else's DM.
    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "dm-error").await else { return None; };

    if state.app.wdb.get_channel_kind(&channel_id).await.as_deref() != Some("dm") {
        let _ = socket.emit("dm-error", &json!({ "error": "Not a DM channel", "channelId": channel_id }));
        return None;
    }

    let my_user_id = identity.user_id;
    if my_user_id <= 0 || identity.is_guest {
        let _ = socket.emit("dm-error", &json!({ "error": "Guests cannot delete DMs", "channelId": channel_id }));
        return None;
    }
    // When both have deleted it, it is erased with its shared notes: a
    // timed-out participant cannot, as they cannot delete one note.
    if let Err(error) = crate::channel_access::require_participation(&state.app, my_user_id, &channel_id).await {
        let _ = socket.emit("dm-error", &json!({ "error": error.to_string(), "channelId": channel_id }));
        return None;
    }

    if let Err(error) = delete_dm_for(&state, &io, my_user_id, &channel_id, looked).await {
        warn!("[sio] delete-dm: {}: {}", channel_id, error);
        let _ = socket.emit("dm-error", &json!({ "error": "Failed to delete DM", "channelId": channel_id }));
        return None;
    }
    // Only this person is told, on each of their devices.
    let _ = socket.emit("dm-deleted", &json!({ "channelId": channel_id }));
    let _ = io.to(format!("user-{my_user_id}")).except(socket.id.clone()).emit("dm-deleted", &json!({ "channelId": channel_id })).await;
    Some(channel_id)
}

/// The delete itself. The caller holds the membership gate for writing, so
/// everything that was let into the DM before has landed. An error means that
/// nothing changed.
async fn delete_dm_for(state: &SioState, io: &SocketIo, user_id: i64, channel_id: &str, looked: Option<&crate::upload_uses::ChatFiles<'_>>) -> crate::error::Result<()> {
    let app = &state.app;
    app.wdb.require_local_room_owner(channel_id, "delete_channel")?;
    // A bot has no copy of its own to keep. It is marked in the same write, so
    // it cannot read in the moment before the erase.
    let mut leaving = vec![user_id as u64];
    for member in app.wdb.list_channel_members(channel_id).await? {
        if member.user_id != user_id as u64 && app.is_bot_user(member.user_id).await {
            leaving.push(member.user_id);
        }
    }
    let mut boards = crate::api::whiteboard_policy::boards_in_use(app, channel_id).await?;
    boards.extend(boards_open_for_others(io, channel_id, user_id));
    {
        let _publication = crate::channel_access::publication_gate(app, channel_id).lock().await;
        // After everything written so far, also when the clock went back.
        let newest = app.wdb.list_messages_typed(channel_id, 1).await?.iter().map(|message| message.created_at_micros).max();
        let before = chrono::Utc::now().timestamp_micros().max(newest.map_or(0, |micros| micros.saturating_add(1)));
        app.conversation_hidden.delete_for(channel_id, &leaving, before, &boards)
            .map_err(crate::channel_access::marks_unreadable)?;
    }
    close_channel_for_user(io, app, channel_id, user_id, false, false).await;
    // The delete is done. If the erase stops halfway, the minute sweep or the
    // next start ends it, and nobody can open the chat meanwhile.
    if let Err(error) = crate::conversation_erase::finish_part(app, channel_id, looked).await {
        warn!("[sio] delete-dm: {} is not completely erased yet: {}", channel_id, error);
    }
    Ok(())
}

#[allow(dead_code)]
async fn on_ban_user(socket: SocketRef, data: Value, state: SioState, _io: SocketIo) {
    let target_user_id = match data.get("targetUserId").and_then(|v| v.as_i64()) {
        Some(id) => id,
        None => {
            let _ = socket.emit("ban-error", &json!({ "error": "Invalid targetUserId" }));
            return;
        }
    };

    // Auth check — must be admin
    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let my_user_id = identity.user_id;
    if identity.is_guest || !state.app.is_admin(my_user_id).await {
        let _ = socket.emit("ban-error", &json!({ "error": "Only admins can ban users" }));
        return;
    }

    // Keep a rejection for old clients, but never announce an access revocation
    // that was not persisted or enforced. There is no durable account-ban command.
    let _ = socket.emit("ban-error", &json!({
        "code": "unsupported",
        "error": "Server-wide bans are not available. No account access was changed.",
        "targetUserId": target_user_id,
        "requestId": data.get("requestId").and_then(|v| v.as_str()),
    }));
}
