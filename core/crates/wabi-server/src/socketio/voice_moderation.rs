// Durable restrictions remain independent of each device's self mute/deafen.
// The caller already holds the membership writer through accepted completion.
async fn synchronize_voice_moderation_roster(state: &SioState, io: &SocketIo, channel_id: &str, user_id: i64) {
    let muted = state.app.wdb.is_user_muted(channel_id, user_id as u64).await.unwrap_or(true);
    let deafened = state.app.wdb.is_user_deafened(channel_id, user_id as u64).await.unwrap_or(true);
    let members = {
        let mut voice = state.voice_channels.write().await;
        let Some(members) = voice.get_mut(channel_id) else { return; };
        for participant in members.iter_mut().filter(|p| p.stable_id == format!("user-{user_id}")) {
            let own = crate::api::voice_self_state::get(channel_id, &participant.socket_id);
            participant.is_muted = muted || own.muted;
            participant.is_deafened = deafened || own.deafened;
        }
        members.iter().map(voice_participant_to_view).collect::<Vec<Value>>()
    };
    emit_voice_roster(io, &state.app, &[channel_id], None, "voice-channel-state", &json!({"channelId":channel_id,"members":members})).await;
}

// Voice mute, deafen and kick reach only a target of lower rank (owner above
// admin above moderator above member), using the same owner/admin predicates
// as admin-ban-user plus the moderator role. A bot holds no staff rank there.
// Acting on yourself is not a rank question and stays allowed.
async fn voice_moderator_outranks(state: &SioState, actor: i64, target: i64) -> bool {
    actor == target || state.app.outranks(actor, target).await
}

// Commit canonical WabiDB restrictions before updating local voice state and
// queueing optional LiveKit permission refreshes. Queueing is not a helper
// enforcement receipt; failures preserve the saved restriction and report it.

#[allow(dead_code)]
async fn on_voice_mute(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let target_user_id = match data.get("targetUserId").and_then(|v| v.as_i64()) {
        Some(id) if id > 0 => id,
        _ => {
            let _ = socket.emit("voice-mute-error", &json!({ "error": "Invalid targetUserId" }));
            return;
        }
    };

    // Auth check — must be admin
    let Some(identity) = require_call_channel(&socket, &state, &channel_id,
        wabidb::domain::ChannelKind::Voice, "voice-mute-error", None).await else { return; };
    let my_user_id = identity.user_id;
    if identity.is_guest || !state.app.is_admin(my_user_id).await {
        let _ = socket.emit("voice-mute-error", &json!({ "error": "Only admins can mute users" }));
        return;
    }
    if !voice_moderator_outranks(&state, my_user_id, target_user_id).await {
        let _ = socket.emit("voice-mute-error", &json!({ "error": "You can only mute members of lower rank" }));
        return;
    }

    // Mute the user on this channel
    if let Err(e) = state.app.wdb.mute_user(&channel_id, my_user_id as u64, target_user_id as u64, i64::MAX).await {
        warn!("[sio] voice-mute: failed to mute user {}: {}", target_user_id, e);
        let _ = socket.emit("voice-mute-error", &json!({ "error": "Failed to mute user" }));
        return;
    }

    // Kick the user from the voice channel if connected
    let target_stable_id = format!("user-{}", target_user_id);
    {
        let mut voice = state.voice_channels.write().await;
        if let Some(members) = voice.get_mut(&channel_id) {
            members.retain(|p| p.stable_id != target_stable_id);
        }
    }

    synchronize_voice_moderation_roster(&state, &io, &channel_id, target_user_id).await;

    if crate::api::media_permissions::refresh_participant_permissions(&state.app, &channel_id, target_user_id).await.is_err() {
        let _ = socket.emit("voice-mute-error", &json!({ "channelId": channel_id, "error": "Mute saved, but media permission refresh failed" }));
        return;
    }

    // Broadcast voice-user-muted event
    emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-user-muted", &json!({
        "channelId": channel_id,
        "userId": target_stable_id,
        "dbUserId": target_user_id,
    })).await;
}

#[allow(dead_code)]
async fn on_voice_unmute(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let target_user_id = match data.get("targetUserId").and_then(|v| v.as_i64()) {
        Some(id) if id > 0 => id,
        _ => {
            let _ = socket.emit("voice-unmute-error", &json!({ "error": "Invalid targetUserId" }));
            return;
        }
    };

    // Auth check — must be admin
    let Some(identity) = require_call_channel(&socket, &state, &channel_id,
        wabidb::domain::ChannelKind::Voice, "voice-unmute-error", None).await else { return; };
    let my_user_id = identity.user_id;
    if identity.is_guest || !state.app.is_admin(my_user_id).await {
        let _ = socket.emit("voice-unmute-error", &json!({ "error": "Only admins can unmute users" }));
        return;
    }
    // Lifting is a staff power on the restricted account: it needs a higher
    // rank, except that an account lifts a mute it placed on itself.
    if target_user_id != my_user_id && !state.app.outranks(my_user_id, target_user_id).await {
        let _ = socket.emit("voice-unmute-error", &json!({ "channelId": channel_id, "error": "You can only unmute members of lower rank" }));
        return;
    }
    // Nobody outranks the owner, so a restriction on the owner, attributed or
    // not, is lifted by the owner.
    if target_user_id == my_user_id && !state.app.is_owner(my_user_id).await {
        use wabidb::projections::voice_restrictions;
        let placed_by_other = match state.app.wdb.is_user_muted(&channel_id, my_user_id as u64).await {
            Ok(false) => Ok(false),
            Ok(true) => state.app.wdb.engine().projection_state()
                .get(voice_restrictions::MUTES, &voice_restrictions::encode_key(&channel_id, my_user_id as u64))
                .map(|bytes| voice_restrictions::decode_mute(&bytes).map(|record| record.muted_by_user_id != my_user_id as u64).map_err(|_| ()))
                .unwrap_or(Ok(false)),
            Err(_) => Err(()),
        };
        match placed_by_other {
            Ok(false) => {}
            Ok(true) => {
                let _ = socket.emit("voice-unmute-error", &json!({ "channelId": channel_id, "error": "A mute someone else placed on you is lifted by a higher rank" }));
                return;
            }
            Err(_) => {
                let _ = socket.emit("voice-unmute-error", &json!({ "channelId": channel_id, "error": "The mute could not be checked" }));
                return;
            }
        }
    }

    // Unmute the user on this channel
    if let Err(e) = state.app.wdb.unmute_user(&channel_id, my_user_id as u64, target_user_id as u64).await {
        warn!("[sio] voice-unmute: failed to unmute user {}: {}", target_user_id, e);
        let _ = socket.emit("voice-unmute-error", &json!({ "error": "Failed to unmute user" }));
        return;
    }

    synchronize_voice_moderation_roster(&state, &io, &channel_id, target_user_id).await;

    if crate::api::media_permissions::refresh_participant_permissions(&state.app, &channel_id, target_user_id).await.is_err() {
        let _ = socket.emit("voice-unmute-error", &json!({ "channelId": channel_id, "error": "Unmute saved, but media permission refresh failed" }));
        return;
    }

    // Broadcast voice-user-unmuted event
    let target_stable_id = format!("user-{}", target_user_id);
    emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-user-unmuted", &json!({
        "channelId": channel_id,
        "userId": target_stable_id,
        "dbUserId": target_user_id,
    })).await;
}

#[allow(dead_code)]
async fn on_voice_deafen(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let target_user_id = match data.get("targetUserId").and_then(|v| v.as_i64()) {
        Some(id) if id > 0 => id,
        _ => {
            let _ = socket.emit("voice-deafen-error", &json!({ "error": "Invalid targetUserId" }));
            return;
        }
    };

    // Auth check — must be admin
    let Some(identity) = require_call_channel(&socket, &state, &channel_id,
        wabidb::domain::ChannelKind::Voice, "voice-deafen-error", None).await else { return; };
    let my_user_id = identity.user_id;
    if identity.is_guest || !state.app.is_admin(my_user_id).await {
        let _ = socket.emit("voice-deafen-error", &json!({ "error": "Only admins can deafen users" }));
        return;
    }
    if !voice_moderator_outranks(&state, my_user_id, target_user_id).await {
        let _ = socket.emit("voice-deafen-error", &json!({ "error": "You can only deafen members of lower rank" }));
        return;
    }

    // Deafen the user on this channel
    if let Err(e) = state.app.wdb.deafen_user(&channel_id, my_user_id as u64, target_user_id as u64).await {
        warn!("[sio] voice-deafen: failed to deafen user {}: {}", target_user_id, e);
        let _ = socket.emit("voice-deafen-error", &json!({ "error": "Failed to deafen user" }));
        return;
    }

    // Update the participant's is_deafened flag if they're in the voice channel
    let target_stable_id = format!("user-{}", target_user_id);
    {
        let mut voice = state.voice_channels.write().await;
        if let Some(members) = voice.get_mut(&channel_id) {
            if let Some(participant) = members.iter_mut().find(|p| p.stable_id == target_stable_id) {
                participant.is_deafened = true;
            }
        }
    }

    synchronize_voice_moderation_roster(&state, &io, &channel_id, target_user_id).await;

    if crate::api::media_permissions::refresh_participant_permissions(&state.app, &channel_id, target_user_id).await.is_err() {
        let _ = socket.emit("voice-deafen-error", &json!({ "channelId": channel_id, "error": "Deafen saved, but media permission refresh failed" }));
        return;
    }

    // Broadcast voice-user-deafened event
    emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-user-deafened", &json!({
        "channelId": channel_id,
        "userId": target_stable_id,
        "dbUserId": target_user_id,
    })).await;
}

#[allow(dead_code)]
async fn on_voice_undeafen(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let target_user_id = match data.get("targetUserId").and_then(|v| v.as_i64()) {
        Some(id) if id > 0 => id,
        _ => {
            let _ = socket.emit("voice-undeafen-error", &json!({ "error": "Invalid targetUserId" }));
            return;
        }
    };

    // Auth check — must be admin
    let Some(identity) = require_call_channel(&socket, &state, &channel_id,
        wabidb::domain::ChannelKind::Voice, "voice-undeafen-error", None).await else { return; };
    let my_user_id = identity.user_id;
    if identity.is_guest || !state.app.is_admin(my_user_id).await {
        let _ = socket.emit("voice-undeafen-error", &json!({ "error": "Only admins can undeafen users" }));
        return;
    }
    // Lifting is a staff power on the restricted account: it needs a higher
    // rank, except that an account lifts a deafen it placed on itself.
    if target_user_id != my_user_id && !state.app.outranks(my_user_id, target_user_id).await {
        let _ = socket.emit("voice-undeafen-error", &json!({ "channelId": channel_id, "error": "You can only undeafen members of lower rank" }));
        return;
    }
    // Nobody outranks the owner, so a restriction on the owner, attributed or
    // not, is lifted by the owner.
    if target_user_id == my_user_id && !state.app.is_owner(my_user_id).await {
        use wabidb::projections::voice_restrictions;
        let placed_by_other = match state.app.wdb.is_user_deafened(&channel_id, my_user_id as u64).await {
            Ok(false) => Ok(false),
            Ok(true) => state.app.wdb.engine().projection_state()
                .get(voice_restrictions::DEAFENS, &voice_restrictions::encode_key(&channel_id, my_user_id as u64))
                .map(|bytes| voice_restrictions::decode_deafen(&bytes).map(|record| record.deafened_by_user_id != my_user_id as u64).map_err(|_| ()))
                .unwrap_or(Ok(false)),
            Err(_) => Err(()),
        };
        match placed_by_other {
            Ok(false) => {}
            Ok(true) => {
                let _ = socket.emit("voice-undeafen-error", &json!({ "channelId": channel_id, "error": "A deafen someone else placed on you is lifted by a higher rank" }));
                return;
            }
            Err(_) => {
                let _ = socket.emit("voice-undeafen-error", &json!({ "channelId": channel_id, "error": "The deafen could not be checked" }));
                return;
            }
        }
    }

    // Undeafen the user on this channel
    if let Err(e) = state.app.wdb.undeafen_user(&channel_id, my_user_id as u64, target_user_id as u64).await {
        warn!("[sio] voice-undeafen: failed to undeafen user {}: {}", target_user_id, e);
        let _ = socket.emit("voice-undeafen-error", &json!({ "error": "Failed to undeafen user" }));
        return;
    }

    // Update the participant's is_deafened flag if they're in the voice channel
    let target_stable_id = format!("user-{}", target_user_id);
    {
        let mut voice = state.voice_channels.write().await;
        if let Some(members) = voice.get_mut(&channel_id) {
            if let Some(participant) = members.iter_mut().find(|p| p.stable_id == target_stable_id) {
                participant.is_deafened = false;
            }
        }
    }

    synchronize_voice_moderation_roster(&state, &io, &channel_id, target_user_id).await;

    if crate::api::media_permissions::refresh_participant_permissions(&state.app, &channel_id, target_user_id).await.is_err() {
        let _ = socket.emit("voice-undeafen-error", &json!({ "channelId": channel_id, "error": "Undeafen saved, but media permission refresh failed" }));
        return;
    }

    // Broadcast voice-user-undeafened event
    let target_stable_id = format!("user-{}", target_user_id);
    emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-user-undeafened", &json!({
        "channelId": channel_id,
        "userId": target_stable_id,
        "dbUserId": target_user_id,
    })).await;
}
