// Durable restrictions remain independent of each device's self mute/deafen.
// The caller already holds the membership writer through accepted completion.
// A restriction also holds in the voice rooms under the one it was put in, so
// their lists follow, and the person's own devices in each are told why.
async fn synchronize_voice_moderation_roster(state: &SioState, io: &SocketIo, channel_id: &str, user_id: i64) {
    for room in voice_rooms_under(state, channel_id).await {
        synchronize_voice_room(state, io, &room, user_id).await;
    }
}

/// `channel_id` and the voice rooms under it. Read from the saved rooms: the
/// list of breakout rooms in memory is empty after a restart.
async fn voice_rooms_under(state: &SioState, channel_id: &str) -> Vec<String> {
    let mut rooms = vec![channel_id.to_string()];
    match state.app.wdb.voice_descendants(channel_id).await {
        Ok(below) => rooms.extend(below),
        Err(error) => warn!("[sio] voice moderation: rooms under {channel_id} could not be read: {error}"),
    }
    rooms
}

async fn synchronize_voice_room(state: &SioState, io: &SocketIo, channel_id: &str, user_id: i64) {
    let muted = state.app.wdb.is_user_muted(channel_id, user_id as u64).await.unwrap_or(true);
    let deafened = state.app.wdb.is_user_deafened(channel_id, user_id as u64).await.unwrap_or(true);
    let stable_id = format!("user-{user_id}");
    let members = {
        let mut voice = state.voice_channels.write().await;
        voice.get_mut(channel_id).map(|members| {
            for participant in members.iter_mut().filter(|p| p.stable_id == stable_id) {
                let own = crate::api::voice_self_state::get(channel_id, &participant.socket_id);
                participant.is_muted = muted || own.muted;
                participant.is_deafened = deafened || own.deafened;
            }
            members.clone()
        })
    };
    if let Some(members) = &members {
        let views: Vec<Value> = members.iter().map(voice_participant_to_view).collect();
        emit_voice_roster(io, &state.app, &[channel_id], None, "voice-channel-state", &json!({"channelId":channel_id,"members":views})).await;
    }

    // Only the person's own devices that are in this call hear where it was put.
    // A mute takes them off the list of the room it was put in; the admission stays.
    let devices = crate::api::voice_policy::account_admissions(&state.app.config.data_dir, channel_id, user_id);
    if devices.is_empty() || !can_access_channel(state, user_id, channel_id).await { return; }
    let (muted_in, deafened_in) = crate::api::voice_policy::restriction_places(&state.app, user_id, channel_id, user_id).await.unwrap_or_default();
    for socket in io.sockets() {
        let socket_id = socket.id.to_string();
        if !devices.iter().any(|device| device.socket_id == socket_id)
            || !socket.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id) { continue; }
        let _ = socket.emit("voice-self-restrictions", &json!({
            "channelId": channel_id,
            "serverMuted": muted,
            "serverDeafened": deafened,
            "mutedIn": muted_in,
            "deafenedIn": deafened_in,
            // False: join again to keep listening.
            "listed": members.iter().flatten().any(|p| p.socket_id == socket_id),
        }));
    }
}

/// A room that was moved under, or out from under, another voice room: the
/// restrictions above it changed for everybody in it and in the rooms below.
async fn refresh_voice_after_relink(state: &SioState, io: &SocketIo, channel_id: &str) {
    for room in voice_rooms_under(state, channel_id).await {
        let mut people: HashSet<i64> = state.voice_channels.read().await.get(&room).into_iter().flatten()
            .filter_map(|p| p.stable_id.strip_prefix("user-")?.parse().ok()).collect();
        people.extend(crate::api::voice_policy::admitted_accounts(&state.app.config.data_dir, &room));
        for user_id in people {
            synchronize_voice_room(state, io, &room, user_id).await;
            if let Err(error) = crate::api::media_permissions::refresh_room_permissions(&state.app, &room, user_id).await {
                warn!("[sio] voice room moved: LiveKit permissions in {room} were not refreshed: {error}");
            }
        }
    }
}

/// Tell everybody else in this room and the rooms under it that `target` no
/// longer shares a screen.
async fn stop_peer_shares(state: &SioState, io: &SocketIo, channel_id: &str, target: &str) {
    for room in voice_rooms_under(state, channel_id).await {
        stop_shares_of(io, &state.app, &room, target).await;
    }
}

/// Whether a mute (or deafen) in a voice room above this one holds here. Lifting
/// it here would change nothing, so the lift is refused and says where to go.
async fn ancestor_restriction(state: &SioState, channel_id: &str, target: i64, deafen: bool) -> Result<bool, ()> {
    let lineage = state.app.wdb.voice_lineage(channel_id).await.map_err(|_| ())?;
    let above = &lineage[1..];
    if deafen { state.app.wdb.is_user_deafened_in_lineage(above, target as u64) }
    else { state.app.wdb.is_user_muted_in_lineage(above, target as u64) }.map_err(|_| ())
}

/// Why an admin may not take this voice room out from under the one above it:
/// a mute or deafen up there would end for whoever is in this room. `None` for
/// the owner, for a room under no voice room, and when nobody is restricted.
const UNLINK_REFUSAL: &str = "A mute or deafen in the voice room above still applies; lift it before unlinking this room, or ask the server owner";
async fn unlink_refusal(state: &SioState, caller: i64, channel_id: &str) -> Option<&'static str> {
    if state.app.is_owner(caller).await { return None; }
    let parent = match state.app.wdb.get_channel(channel_id).await {
        Ok(Some(channel)) => channel.parent_id?,
        _ => return Some(UNLINK_REFUSAL),
    };
    if matches!(state.app.wdb.get_channel(&parent).await, Ok(Some(p)) if p.channel_kind != wabidb::domain::ChannelKind::Voice) { return None; }
    let live = match state.app.wdb.voice_lineage(&parent).await {
        Ok(lineage) => state.app.wdb.voice_restrictions_live_on(&lineage).await,
        Err(error) => Err(error),
    };
    (!matches!(live, Ok(false))).then_some(UNLINK_REFUSAL)
}

// Voice mute, deafen and kick reach only a target of lower rank (owner above
// admin above moderator above member), using the same owner/admin predicates
// as admin-ban-user plus the moderator role. A bot holds no staff rank there.
// Acting on yourself is not a rank question and stays allowed. With
// `Some(PeerAction::VoiceModeration)` an admin also reaches a different admin
// while the owner's staff_peer_actions switch is on; every caller is
// Voice-kind only (require_call_channel / breakout_moderator), so this never
// applies in a DM or group. `None` keeps the strict rank rule.
async fn voice_moderator_outranks(state: &SioState, actor: i64, target: i64, peer: Option<crate::state::PeerAction>) -> bool {
    actor == target || crate::member_ai::staff_refusal(&state.app, actor, target).await.is_none() && match peer {
        Some(action) => state.app.outranks_or_peer(action, actor, target).await,
        None => state.app.outranks(actor, target).await,
    }
}

// A peer admin may lift a voice restriction on a different admin only when
// the stored record names who placed it and that is not the current owner:
// a restriction the owner placed stays the owner's to lift. A record that is
// missing, unreadable or unattributed (0) refuses.
fn voice_restriction_placed_by_non_owner(placed_by: Option<u64>, owner: Option<i64>) -> bool {
    matches!(placed_by, Some(by) if by > 0 && Some(by as i64) != owner)
}

// Why a peer lift of a voice restriction refuses, given that the actor may
// otherwise act on the target: rank is not the reason, the placer is.
fn voice_peer_lift_refusal(placed_by: Option<u64>, owner: Option<i64>, owner_placed: &'static str, unattributed: &'static str) -> Option<&'static str> {
    if voice_restriction_placed_by_non_owner(placed_by, owner) {
        None
    } else if matches!(placed_by, Some(by) if by > 0 && Some(by as i64) == owner) {
        Some(owner_placed)
    } else {
        Some(unattributed)
    }
}

// Placing a voice mute or deafen over an existing one re-attributes it to the
// caller, so a caller without a strictly higher rank may replace only what it
// could lift: on itself, a restriction it placed; on a peer admin, one not
// placed by the current owner. A missing, unreadable or unattributed placer
// refuses. Returns the refusal, if any.
fn voice_restriction_replace_refusal(actor: i64, target: i64, placed_by: Option<u64>, owner: Option<i64>) -> Option<&'static str> {
    let by_non_owner = voice_restriction_placed_by_non_owner(placed_by, owner);
    let replaceable = if actor == target { placed_by == Some(actor as u64) } else { by_non_owner };
    match (replaceable, by_non_owner) {
        (true, _) => None,
        (false, true) => Some("A restriction someone else placed on you is changed only by a higher rank"),
        (false, false) => Some("A restriction the owner placed is changed only by the owner"),
    }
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
    if !voice_moderator_outranks(&state, my_user_id, target_user_id, Some(crate::state::PeerAction::VoiceModeration)).await {
        let _ = socket.emit("voice-mute-error", &json!({ "error": "You can only mute members of lower rank" }));
        return;
    }
    // Without a strictly higher rank (a peer admin, or the target itself),
    // placing a new mute must not replace one the caller could not lift:
    // that would re-attribute it and let it be lifted without its placer.
    if !state.app.is_owner(my_user_id).await && !state.app.outranks(my_user_id, target_user_id).await {
        use wabidb::projections::voice_restrictions;
        let Ok(existing) = state.app.wdb.engine().projection_state()
            .get(voice_restrictions::MUTES, &voice_restrictions::encode_key(&channel_id, target_user_id as u64))
        else {
            let _ = socket.emit("voice-mute-error", &json!({ "channelId": channel_id, "error": "The mute could not be checked" }));
            return;
        };
        if let Some(bytes) = existing {
            let placed_by = voice_restrictions::decode_mute(&bytes).ok().map(|record| record.muted_by_user_id);
            if let Some(error) = voice_restriction_replace_refusal(my_user_id, target_user_id, placed_by, *state.app.owner_user_id.read().await) {
                let _ = socket.emit("voice-mute-error", &json!({ "channelId": channel_id, "error": error }));
                return;
            }
        }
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

    stop_peer_shares(&state, &io, &channel_id, &target_stable_id).await;
    synchronize_voice_moderation_roster(&state, &io, &channel_id, target_user_id).await;

    if crate::api::media_permissions::refresh_participant_permissions(&state.app, &channel_id, target_user_id).await.is_err() {
        let _ = socket.emit("voice-mute-error", &json!({ "channelId": channel_id, "error": "Mute saved, but media permission refresh failed" }));
        return;
    }

    // Broadcast voice-user-muted event
    emit_voice_staff_action(&io, &state.app, &channel_id, target_user_id, "voice-user-muted", &json!({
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
    match ancestor_restriction(&state, &channel_id, target_user_id, false).await {
        Ok(false) => {}
        above => {
            let error = if above.is_ok() { "This mute was placed in the main voice room; lift it there" } else { "The mute could not be checked" };
            let _ = socket.emit("voice-unmute-error", &json!({ "channelId": channel_id, "error": error }));
            return;
        }
    }
    if let Some(refusal) = crate::member_ai::staff_refusal(&state.app, my_user_id, target_user_id).await {
        let _ = socket.emit("voice-unmute-error", &json!({ "channelId": channel_id, "error": refusal.text() }));
        return;
    }
    // Lifting is a staff power on the restricted account: it needs a higher
    // rank, except that an account lifts a mute it placed on itself. While the
    // owner's staff_peer_actions switch is on, an admin also lifts a mute on a
    // different admin that the current owner did not place.
    if target_user_id != my_user_id && !state.app.outranks(my_user_id, target_user_id).await {
        use wabidb::projections::voice_restrictions;
        if !state.app.outranks_or_peer(crate::state::PeerAction::VoiceModeration, my_user_id, target_user_id).await {
            let _ = socket.emit("voice-unmute-error", &json!({ "channelId": channel_id, "error": "You can only unmute members of lower rank" }));
            return;
        }
        if let Some(error) = voice_peer_lift_refusal(
            state.app.wdb.engine().projection_state()
                .get(voice_restrictions::MUTES, &voice_restrictions::encode_key(&channel_id, target_user_id as u64))
                .ok()
                .flatten()
                .and_then(|bytes| voice_restrictions::decode_mute(&bytes).ok())
                .map(|record| record.muted_by_user_id),
            *state.app.owner_user_id.read().await,
            "The server owner placed this mute; only the owner can lift it",
            "This mute has no recorded placer; only the server owner can lift it",
        ) {
            let _ = socket.emit("voice-unmute-error", &json!({ "channelId": channel_id, "error": error }));
            return;
        }
    }
    // Nobody outranks the owner, so a restriction on the owner, attributed or
    // not, is lifted by the owner.
    if target_user_id == my_user_id && !state.app.is_owner(my_user_id).await {
        use wabidb::projections::voice_restrictions;
        let placed_by_other = match state.app.wdb.is_user_muted(&channel_id, my_user_id as u64).await {
            Ok(false) => Ok(false),
            Ok(true) => state.app.wdb.engine().projection_state()
                .get(voice_restrictions::MUTES, &voice_restrictions::encode_key(&channel_id, my_user_id as u64))
                .and_then(|row| row.map(|bytes| voice_restrictions::decode_mute(&bytes)).transpose())
                .map(|row| row.is_some_and(|record| record.muted_by_user_id != my_user_id as u64))
                .map_err(|_| ()),
            Err(_) => Err(()),
        };
        match placed_by_other {
            Ok(false) => {}
            Ok(true) => {
                let _ = socket.emit("voice-unmute-error", &json!({ "channelId": channel_id, "error": "A mute someone else placed on you is not yours to lift, whatever your rank; staff who may act on you can lift it" }));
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
    emit_voice_staff_action(&io, &state.app, &channel_id, target_user_id, "voice-user-unmuted", &json!({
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
    if !voice_moderator_outranks(&state, my_user_id, target_user_id, Some(crate::state::PeerAction::VoiceModeration)).await {
        let _ = socket.emit("voice-deafen-error", &json!({ "error": "You can only deafen members of lower rank" }));
        return;
    }
    // Without a strictly higher rank (a peer admin, or the target itself),
    // placing a new deafen must not replace one the caller could not lift:
    // that would re-attribute it and let it be lifted without its placer.
    if !state.app.is_owner(my_user_id).await && !state.app.outranks(my_user_id, target_user_id).await {
        use wabidb::projections::voice_restrictions;
        let Ok(existing) = state.app.wdb.engine().projection_state()
            .get(voice_restrictions::DEAFENS, &voice_restrictions::encode_key(&channel_id, target_user_id as u64))
        else {
            let _ = socket.emit("voice-deafen-error", &json!({ "channelId": channel_id, "error": "The deafen could not be checked" }));
            return;
        };
        if let Some(bytes) = existing {
            let placed_by = voice_restrictions::decode_deafen(&bytes).ok().map(|record| record.deafened_by_user_id);
            if let Some(error) = voice_restriction_replace_refusal(my_user_id, target_user_id, placed_by, *state.app.owner_user_id.read().await) {
                let _ = socket.emit("voice-deafen-error", &json!({ "channelId": channel_id, "error": error }));
                return;
            }
        }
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
    emit_voice_staff_action(&io, &state.app, &channel_id, target_user_id, "voice-user-deafened", &json!({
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
    match ancestor_restriction(&state, &channel_id, target_user_id, true).await {
        Ok(false) => {}
        above => {
            let error = if above.is_ok() { "This deafen was placed in the main voice room; lift it there" } else { "The deafen could not be checked" };
            let _ = socket.emit("voice-undeafen-error", &json!({ "channelId": channel_id, "error": error }));
            return;
        }
    }
    if let Some(refusal) = crate::member_ai::staff_refusal(&state.app, my_user_id, target_user_id).await {
        let _ = socket.emit("voice-undeafen-error", &json!({ "channelId": channel_id, "error": refusal.text() }));
        return;
    }
    // Lifting is a staff power on the restricted account: it needs a higher
    // rank, except that an account lifts a deafen it placed on itself. While
    // the owner's staff_peer_actions switch is on, an admin also lifts a
    // deafen on a different admin that the current owner did not place.
    if target_user_id != my_user_id && !state.app.outranks(my_user_id, target_user_id).await {
        use wabidb::projections::voice_restrictions;
        if !state.app.outranks_or_peer(crate::state::PeerAction::VoiceModeration, my_user_id, target_user_id).await {
            let _ = socket.emit("voice-undeafen-error", &json!({ "channelId": channel_id, "error": "You can only undeafen members of lower rank" }));
            return;
        }
        if let Some(error) = voice_peer_lift_refusal(
            state.app.wdb.engine().projection_state()
                .get(voice_restrictions::DEAFENS, &voice_restrictions::encode_key(&channel_id, target_user_id as u64))
                .ok()
                .flatten()
                .and_then(|bytes| voice_restrictions::decode_deafen(&bytes).ok())
                .map(|record| record.deafened_by_user_id),
            *state.app.owner_user_id.read().await,
            "The server owner placed this deafen; only the owner can lift it",
            "This deafen has no recorded placer; only the server owner can lift it",
        ) {
            let _ = socket.emit("voice-undeafen-error", &json!({ "channelId": channel_id, "error": error }));
            return;
        }
    }
    // Nobody outranks the owner, so a restriction on the owner, attributed or
    // not, is lifted by the owner.
    if target_user_id == my_user_id && !state.app.is_owner(my_user_id).await {
        use wabidb::projections::voice_restrictions;
        let placed_by_other = match state.app.wdb.is_user_deafened(&channel_id, my_user_id as u64).await {
            Ok(false) => Ok(false),
            Ok(true) => state.app.wdb.engine().projection_state()
                .get(voice_restrictions::DEAFENS, &voice_restrictions::encode_key(&channel_id, my_user_id as u64))
                .and_then(|row| row.map(|bytes| voice_restrictions::decode_deafen(&bytes)).transpose())
                .map(|row| row.is_some_and(|record| record.deafened_by_user_id != my_user_id as u64))
                .map_err(|_| ()),
            Err(_) => Err(()),
        };
        match placed_by_other {
            Ok(false) => {}
            Ok(true) => {
                let _ = socket.emit("voice-undeafen-error", &json!({ "channelId": channel_id, "error": "A deafen someone else placed on you is not yours to lift, whatever your rank; staff who may act on you can lift it" }));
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
    emit_voice_staff_action(&io, &state.app, &channel_id, target_user_id, "voice-user-undeafened", &json!({
        "channelId": channel_id,
        "userId": target_stable_id,
        "dbUserId": target_user_id,
    })).await;
}
