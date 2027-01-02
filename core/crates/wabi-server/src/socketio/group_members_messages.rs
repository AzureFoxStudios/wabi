// Avatar storage is still unsupported; it must not rewrite the group aggregate.
async fn unavailable_group_operation(socket: SocketRef, data: Value, state: SioState, error_event: &str) {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str) else { return; };
    if require_socket_channel(&socket, &state, channel_id, error_event).await.is_none() { return; }
    let _ = socket.emit(error_event, &json!({
        "channelId": channel_id, "code": "NOT_IMPLEMENTED",
        "error": "Group avatar changes are not yet supported; nothing was changed"
    }));
}

#[allow(dead_code)]
async fn on_kick_group_member(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    on_group_membership(socket, data, state, io, "kick").await;
}

#[allow(dead_code)]
async fn on_leave_group(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    on_group_membership(socket, data, state, io, "leave").await;
}

#[allow(dead_code)]
async fn on_add_group_member(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    on_group_membership(socket, data, state, io, "add").await;
}

#[allow(dead_code)]
async fn on_update_group_avatar(socket: SocketRef, data: Value, state: SioState, _io: SocketIo) {
    unavailable_group_operation(socket, data, state, "avatar-error").await;
}

#[allow(dead_code)]
async fn on_edit_message(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let message_id = match data.get("messageId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let new_text = match data.get("newText").and_then(|v| v.as_str()) {
        Some(t) => crate::upload_uses::plain_upload_text(t),
        None => return,
    };
    if let Some((code, error)) = crate::message_content::text_refusal(&new_text) {
        let _ = socket.emit("edit-error", &json!({"messageId": message_id, "code": code, "error": error}));
        return;
    }

    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "edit-error").await else { return; };
    if let Err(error) = state.app.wdb.require_local_room_owner(&channel_id, "edit_message") {
        warn!("[sio] local room edit refused: {error}");
        let _ = socket.emit("edit-error", &json!({"messageId": message_id, "code": "room_not_local", "error": "This room cannot be changed through this node."}));
        return;
    }
    if let Some(missing) = message_missing(&state, identity.user_id, &channel_id, &message_id).await {
        let _ = socket.emit("edit-error", &missing);
        return;
    }
    let my_user_id = identity.user_id;
    let channel = match crate::channel_access::require_participation(&state.app, my_user_id, &channel_id).await {
        Ok(channel) => channel,
        // A timeout or a channel mute stops edits as it stops new sends.
        Err(crate::error::AppError::Restricted { code, message, until }) => {
            let _ = socket.emit("edit-error", &json!({ "messageId": message_id, "code": code, "error": message, "until": until }));
            return;
        }
        Err(error) => {
            let _ = socket.emit("edit-error", &json!({ "messageId": message_id, "error": error.to_string() }));
            return;
        }
    };
    // Staff rank gives no edit power inside a DM or group, as with delete.
    let is_private_conversation = crate::channel_access::is_conversation(channel.channel_kind);

    // Keep edits ordered with encryption mode changes just like new sends, and
    // with everything else that is written in this room until it was told.
    let encryption_policy_guard = state.app.retention_policy_lock.read().await;
    let _turn = crate::channel_access::message_turn(&state.app, &channel_id).await;
    // Again after the wait: a ban, timeout or mute may have come in between.
    if require_socket_channel(&socket, &state, &channel_id, "edit-error").await.is_none() { return; }
    if let Err(error) = crate::channel_access::require_unrestricted(&state.app, my_user_id, &channel_id).await {
        let _ = socket.emit("edit-error", &match error {
            crate::error::AppError::Restricted { code, message, until } =>
                json!({ "messageId": message_id, "code": code, "error": message, "until": until }),
            _ => json!({ "messageId": message_id, "code": "authorization_unavailable", "error": "Channel permissions could not be checked. The message was not changed." }),
        });
        return;
    }
    // An E2EE edit is a fresh signed ciphertext envelope for the current room
    // epoch. Plaintext/stale epochs are rejected exactly like a new message.
    let e2ee = match crate::api::e2ee::validate_outbound_message(
        &state.app, &channel_id, my_user_id, &new_text,
    ).await {
        Ok(value) => value,
        Err(error) => {
            let _ = socket.emit("edit-error", &json!({ "messageId": message_id, "error": error }));
            return;
        }
    };
    // Answer 14: only moderators and above post, or edit, in Announcement channels.
    match crate::channel_access::require_announcement_poster(&state.app, my_user_id, channel.channel_kind).await {
        Ok(()) => {}
        Err(crate::error::AppError::Forbidden(_)) => {
            let _ = socket.emit("edit-error", &json!({ "messageId": message_id, "code": "announcement_staff_only", "error": "Only moderators and above can post in announcement channels." }));
            return;
        }
        Err(_) => {
            let _ = socket.emit("edit-error", &json!({ "messageId": message_id, "code": "authorization_unavailable", "error": "Channel permissions could not be checked. The message was not changed." }));
            return;
        }
    }

    let is_admin = my_user_id > 0 && !is_private_conversation && state.app.is_admin(my_user_id).await;
    let mut owns_message = false;
    let mut author: Option<i64> = None;
    // What the new words would do to votes on it (poll_rules.rs). Nobody here can read encrypted ones.
    let breaks_votes = |before: &str| if e2ee { None } else { crate::api::ai_polls::edit_breaks_votes(before, &new_text) };
    let mut breaks = None;

    // Session cache identity check covers live messages. Authorship is the
    // account id only (`user-<id>` or bare); display names are reusable and
    // never prove authorship.
    {
        let session = state.app.session_messages.read().await;
        if let Some(msgs) = session.get(&channel_id) {
            if let Some(m) = msgs.iter().find(|m| m.get("id").and_then(|v| v.as_str()) == Some(message_id.as_str())) {
                let author_uid = m.get("userId").and_then(|v| v.as_str()).unwrap_or("");
                author = author_uid.strip_prefix("user-").unwrap_or(author_uid).parse::<i64>().ok();
                breaks = m.get("text").and_then(Value::as_str).and_then(breaks_votes);
                if my_user_id > 0
                    && (author_uid == format!("user-{}", my_user_id) || author_uid == my_user_id.to_string())
                {
                    owns_message = true;
                }
            }
        }
    }
    if !owns_message && my_user_id > 0 {
        match state.app.wdb.get_message_typed(&message_id).await {
            Ok(Some(m)) => {
                owns_message = m.author_user_id == my_user_id as u64;
                author = Some(m.author_user_id as i64);
                breaks = breaks_votes(&m.content);
            }
            Ok(None) => {}
            Err(e) => warn!("Failed to check message ownership: {}", e),
        }
    }

    // Server staff never rewrite another participant's encrypted plaintext.
    // For server-readable rooms, retain the established admin edit behavior.
    if (e2ee && !owns_message) || (!e2ee && !is_admin && !owns_message) {
        warn!("[sio] edit-message: user {} not authorized to edit message {}", my_user_id, message_id);
        let _ = socket.emit(
            "edit-error",
            &json!({ "messageId": message_id, "error": "Cannot edit others' messages" }),
        );
        return;
    }
    // A staff edit reaches only an author the editor strictly outranks. An
    // author that cannot be resolved is left to the owner.
    if !owns_message {
        let allowed = match author {
            // Its words are the AI's own; deleting them is another matter.
            Some(author) => crate::member_ai::staff_refusal(&state.app, my_user_id, author).await.is_none() && state.app.outranks(my_user_id, author).await,
            None => state.app.is_owner(my_user_id).await,
        };
        if !allowed {
            let _ = socket.emit("edit-error", &json!({"messageId": message_id, "code": "rank", "error": "You can only edit messages of members of lower rank"}));
            return;
        }
    }

    if let Some(breaks) = breaks {
        if let Some(refusal) = votes_hold(&state, &message_id, breaks).await {
            let _ = socket.emit("edit-error", &refusal);
            return;
        }
    }

    // New server-readable text meets the same safety rules as a new send,
    // whether the author or staff wrote it. Any restriction a rule applies
    // falls on the editor, never on the message's author.
    let mut safety_flag = None;
    if !e2ee && !state.app.is_owner(my_user_id).await {
        let Some(blacklist) = state.app.get_blacklist().await else {
            let _ = socket.emit("edit-error", &json!({ "messageId": message_id, "code": "authorization_unavailable", "error": "Channel restrictions could not be checked." }));
            return;
        };
        match apply_safety_rules(&state, &blacklist, &channel_id, my_user_id, &new_text, is_private_conversation, owns_message).await {
            Ok(rule) => safety_flag = rule,
            Err((code, error)) => {
                let _ = socket.emit("edit-error", &json!({ "messageId": message_id, "code": code, "error": error }));
                return;
            }
        }
    }

    if let Err(crate::error::AppError::TooMuch { code, message, .. }) = crate::writing_limits::admit_message_change(&state.app, my_user_id, &message_id, Some(&new_text)).await {
        let _ = socket.emit("edit-error", &json!({ "messageId": message_id, "code": code, "error": message }));
        return;
    }
    // Saved first: the copy in memory and what the room is told follow what is
    // stored. A Live message is only in memory, and the store lets it pass.
    if let Err(error) = state.app.wdb.edit_message(&message_id, my_user_id as u64, &new_text).await {
        warn!("[sio] edit of message {message_id} not saved: {error}");
        let refusal = match error {
            wabidb::error::WabiError::NotFound { .. } => json!({ "messageId": message_id, "error": "Message not found" }),
            _ => json!({ "messageId": message_id, "code": "persistence_unconfirmed", "error": "The change could not be saved. Try again." }),
        };
        let _ = socket.emit("edit-error", &refusal);
        return;
    }
    {
        let mut session = state.app.session_messages.write().await;
        if let Some(m) = session.get_mut(&channel_id)
            .and_then(|msgs| msgs.iter_mut().find(|m| m.get("id").and_then(Value::as_str) == Some(message_id.as_str())))
        {
            m["text"] = json!(new_text);
            m["isEdited"] = json!(true);
            if let Some(message) = m.as_object_mut() { message.remove("entities"); }
            if e2ee { m["encrypted"] = json!(true); }
            let bytes = crate::event_budget::Weight::bytes(&*m);
            state.app.latest_bytes.added(&mut session, &channel_id, bytes);
        }
    }

    drop(encryption_policy_guard);
    if let Some(rule) = safety_flag {
        if let Err(error) = crate::api::server_center::record_safety_flag(&state.app, &channel_id, &message_id, my_user_id, &identity.username, &rule).await {
            warn!("[safety] message {} edited but flag case could not be recorded: {}", message_id, error);
            let _ = socket.emit("edit-error", &json!({ "messageId": message_id, "code": "safety_flag_unconfirmed", "error": format!("Message {message_id} may be changed, but its safety flag could not be recorded. Check history before retrying.") }));
            return;
        }
    }
    emit_about_message(
        &io, &state, &channel_id, &message_id, "message-edited",
        &json!({ "channelId": channel_id, "messageId": message_id, "newText": new_text, "encrypted": e2ee }),
    ).await;
}

/// Why this person may not pin this message now, as the app is told, or `None`.
///
/// In a DM or group everyone in it may. In a community channel only the server
/// owner or an admin, and only a message of their own or of an author they
/// strictly outrank, or may act on as a peer (`peer`).
async fn pin_refusal(state: &SioState, user_id: i64, channel_id: &str, message_id: &str, peer: Option<crate::state::PeerAction>) -> Option<Value> {
    if let Some(missing) = message_missing(state, user_id, channel_id, message_id).await { return Some(missing); }
    let channel_lookup = state.app.wdb.get_channel(channel_id).await;
    let is_private_conversation = matches!(&channel_lookup, Ok(Some(channel)) if crate::channel_access::is_conversation(channel.channel_kind));
    let known_community = matches!(&channel_lookup, Ok(Some(channel)) if !crate::channel_access::is_conversation(channel.channel_kind));
    let is_owner = state.app.is_owner(user_id).await;
    let is_admin = state.app.is_admin(user_id).await;
    if user_id <= 0 || !(is_private_conversation || is_owner || is_admin) {
        return Some(json!({"messageId": message_id, "error": "Only the server owner or an admin can pin messages"}));
    }
    // Timeouts and mutes stop every write path, and a pin is stored for everyone.
    match crate::channel_access::require_unrestricted(&state.app, user_id, channel_id).await {
        Ok(()) => {}
        Err(crate::error::AppError::Restricted { code, message, until }) => {
            return Some(json!({"messageId": message_id, "code": code, "error": message, "until": until}));
        }
        Err(_) => return Some(json!({"messageId": message_id, "error": "Channel restrictions could not be checked"})),
    }
    // In a DM or group everyone in it pins any message, unless timed out or
    // muted there (owner's answer 23). Server rank gives nothing there.
    if is_private_conversation {
        return match crate::channel_access::require_chat_participation(&state.app, user_id, channel_id).await {
            Ok(_) => None,
            Err(error) => Some(json!({"messageId": message_id, "error": error.to_string()})),
        };
    }
    // In a community channel staff pin another account's message only when
    // they strictly outrank its author; an unresolved author is left to the
    // owner. With the owner's staff_peer_actions switch on, an admin also pins
    // a different admin's message, only in a channel known to be a community
    // channel (a failed lookup is not).
    let mut author: Option<i64> = None;
    {
        let session = state.app.session_messages.read().await;
        if let Some(m) = session.get(channel_id).and_then(|msgs| msgs.iter().find(|m| m.get("id").and_then(|v| v.as_str()) == Some(message_id))) {
            let author_uid = m.get("userId").and_then(|v| v.as_str()).unwrap_or("");
            author = author_uid.strip_prefix("user-").unwrap_or(author_uid).parse::<i64>().ok();
        }
    }
    if author.is_none() {
        if let Ok(Some(m)) = state.app.wdb.get_message_typed(message_id).await { author = Some(m.author_user_id as i64); }
    }
    let allowed = match (author, peer) {
        (Some(author), _) if author == user_id || state.app.outranks(user_id, author).await => true,
        (Some(author), Some(action)) if known_community => state.app.outranks_or_peer(action, user_id, author).await,
        (Some(_), _) => false,
        (None, _) => is_owner,
    };
    (!allowed).then(|| json!({"messageId": message_id, "code": "rank", "error": "You can only pin messages of members of lower rank"}))
}

/// Toggle the pinned state of a message (`pin_refusal` says who may).
async fn on_toggle_pin(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let message_id = match data.get("messageId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };

    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "pin-error").await else { return; };
    if let Err(error) = state.app.wdb.require_local_room_owner(&channel_id, "toggle_pin") {
        warn!("[sio] local room pin refused: {error}");
        let _ = socket.emit("pin-error", &json!({"messageId": message_id, "code": "room_not_local", "error": "This room cannot be changed through this node."}));
        return;
    }
    // Asked before the wait, so that nobody waits in the queue of a room they may not
    // pin in, and again after it: a ban, a timeout or another rank may have come.
    let user_id = identity.user_id;
    let peer = Some(crate::state::PeerAction::CommunityContent);
    if let Some(refusal) = pin_refusal(&state, user_id, &channel_id, &message_id, peer).await {
        let _ = socket.emit("pin-error", &refusal);
        return;
    }

    // Same boundary as sends and clears: a pin never rewrites a message that a
    // history clear is removing. Two pins of one room are told in the order
    // they were saved.
    let _retention_guard = state.app.retention_policy_lock.read().await;
    let _turn = crate::channel_access::message_turn(&state.app, &channel_id).await;
    if require_socket_channel(&socket, &state, &channel_id, "pin-error").await.is_none() { return; }
    if let Some(refusal) = pin_refusal(&state, user_id, &channel_id, &message_id, peer).await {
        let _ = socket.emit("pin-error", &refusal);
        return;
    }
    if let Err(crate::error::AppError::TooMuch { code, message, .. }) = crate::writing_limits::admit_message_change(&state.app, user_id, &message_id, None).await {
        let _ = socket.emit("pin-error", &json!({"messageId": message_id, "code": code, "error": message}));
        return;
    }
    // The stored pin is the truth. Only a Live message, which is never stored,
    // keeps its pin in memory.
    let stored = match state.app.wdb.toggle_message_pin(&message_id, user_id as u64).await {
        Ok(stored) => stored,
        Err(error) => {
            warn!("[sio] pin of message {message_id} not confirmed: {error}");
            let _ = socket.emit("pin-error", &json!({"messageId": message_id, "code": "persistence_unconfirmed", "error": "The pin could not be saved. Try again."}));
            return;
        }
    };
    let mut new_pinned = stored;
    {
        let mut session = state.app.session_messages.write().await;
        if let Some(m) = session.get_mut(&channel_id)
            .and_then(|msgs| msgs.iter_mut().find(|m| m.get("id").and_then(Value::as_str) == Some(message_id.as_str())))
        {
            let live = !m.get("isPinned").and_then(Value::as_bool).unwrap_or(false);
            let pinned = *new_pinned.get_or_insert(live);
            m["isPinned"] = json!(pinned);
        }
    }
    let Some(new_pinned) = new_pinned else {
        let _ = socket.emit("pin-error", &json!({"messageId": message_id, "error": "Message not found in channel"}));
        return;
    };

    emit_about_message(
        &io, &state, &channel_id, &message_id, "message-pinned",
        &json!({ "channelId": channel_id, "messageId": message_id, "isPinned": new_pinned }),
    ).await;
}
