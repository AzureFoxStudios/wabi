// Voice policy adds entry defaults and capacity to current durable channel admission.

/// The timeout that keeps this person out of a voice room, not even to listen.
/// `Err` when restrictions cannot be read, which callers refuse.
async fn voice_timeout(state: &SioState, channel_id: &str, user_id: i64) -> Result<Option<crate::channel_access::ActiveTimeout>, ()> {
    crate::channel_access::active_timeout(&state.app, channel_id, user_id).await.map_err(|error| {
        warn!("[sio] timeout of user {user_id} in {channel_id} could not be read: {error}");
    })
}

/// Refuses a timed-out person who asks to enter a voice room. True: refused.
async fn refuse_timed_out_entry(socket: &SocketRef, state: &SioState, channel_id: &str, user_id: i64, request: Option<&Value>) -> bool {
    let refusal = match voice_timeout(state, channel_id, user_id).await {
        Ok(None) => return false,
        Ok(Some(timeout)) => json!({ "channelId": channel_id, "requestId": request, "code": "timed_out", "error": timeout.voice_text(), "until": timeout.until_rfc3339() }),
        Err(()) => json!({ "channelId": channel_id, "requestId": request, "error": "Channel restrictions could not be checked" }),
    };
    let _ = socket.emit("voice-channel-error", &refusal);
    true
}

/// What a person chose for themselves on this device: what the app says with its
/// request, else what the server still holds for this device in this room (a
/// move put it there). An app that joins again after a move, or after a dropped
/// connection, is therefore never unmuted on the way.
fn own_voice_state(channel_id: &str, socket_id: &str, data: &Value) -> crate::api::voice_self_state::SelfVoiceState {
    let kept = crate::api::voice_self_state::get(channel_id, socket_id).own();
    crate::api::voice_self_state::SelfVoiceState {
        muted: data.get("muted").and_then(Value::as_bool).unwrap_or(kept.muted),
        deafened: data.get("deafened").and_then(Value::as_bool).unwrap_or(kept.deafened),
        ..kept
    }
}

/// The parts of `voice-channel-admitted` that say why somebody cannot speak or hear.
async fn add_voice_reasons(state: &SioState, channel_id: &str, user_id: i64, reply: &mut Value) {
    if reply["serverMuted"] != true && reply["serverDeafened"] != true { return; }
    if let Ok((muted_in, deafened_in)) = crate::api::voice_policy::restriction_places(&state.app, user_id, channel_id, user_id).await {
        reply["mutedIn"] = muted_in;
        reply["deafenedIn"] = deafened_in;
    }
}

/// Everybody else in the room, as `[account, device, can it lock]`. With it an app knows what it is in before it
/// says a word there. A server that leaves it out knows nothing of keys.
fn others_in_room(members: &[VoiceParticipant], device: &str) -> Vec<Value> {
    members.iter().filter(|p| p.socket_id != device).map(|p| json!([p.stable_id, p.socket_id, can_lock(&p.lock)])).collect()
}

/// An older app came into a room that everybody else there can keep encrypted. While it is there they speak openly,
/// and an older app says nothing of that. So it is told here, in the one way such an app shows a line of ours.
fn tell_older_app(socket: &SocketRef, card: &Value, with: &[Value]) {
    if !card.is_null() || with.is_empty() || with.iter().any(|other| other[2] != true) { return; }
    let _ = socket.emit("join-error", &json!({
        "error": "This room is only encrypted (experimental) while everybody in it has a newer Wabi. Reload or update yours, and it is again.",
    }));
}

/// Devices in one `voice-channel-cards`.
const MOST_CALL_CARDS: usize = 32;

/// `voice-channel-cards {channelId, of: [device, ...]}`: who speaks in an encrypted room seals its key for each device
/// there, and needs the card of each for that. Cards are far longer than the list of people, which goes to everybody
/// who sees the room. So it only says who has one, and somebody in the room asks here for those they need.
async fn on_voice_channel_cards(socket: SocketRef, data: Value, state: SioState) {
    if resolve_identity(&socket, &state).await.is_none() { return; }
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str) else { return; };
    let Some(of) = data.get("of").and_then(Value::as_array).filter(|of| of.len() <= MOST_CALL_CARDS) else { return; };
    let me = socket.id.to_string();
    let voice = state.voice_channels.read().await;
    let Some(members) = voice.get(channel_id).filter(|members| members.iter().any(|p| p.socket_id == me)) else { return; };
    let cards: serde_json::Map<String, Value> = members.iter()
        .filter(|p| p.lock.is_string() && of.iter().any(|device| device == p.socket_id.as_str()))
        .map(|p| (p.socket_id.clone(), p.lock.clone()))
        .collect();
    let _ = socket.emit("voice-channel-cards", &json!({ "channelId": channel_id, "cards": cards }));
}

#[allow(dead_code)]
async fn on_voice_channel_join(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };

    let epoch = advance_voice_intent(&socket, &channel_id, false);
    let Some(identity) = require_call_channel(&socket, &state, &channel_id,
        wabidb::domain::ChannelKind::Voice, "voice-channel-error", data.get("requestId")).await else { return; };
    let user_id_num = identity.user_id;
    let _channel = crate::channel_access::publication_gate(&state.app, &channel_id).lock().await;
    if require_call_channel(&socket, &state, &channel_id, wabidb::domain::ChannelKind::Voice, "voice-channel-error", data.get("requestId")).await.is_none() { return; }
    let policy = match crate::api::voice_policy::get(&state.app.config.data_dir, &channel_id) {
        Ok(policy) => policy,
        Err(_) => { let _ = socket.emit("voice-channel-error", &json!({ "channelId": channel_id, "requestId": data.get("requestId"), "error": "Channel voice policy unavailable" })); return; }
    };
    // Under the gate: `remove_timed_out_from_voice` waits for it, so this either
    // sees the timeout or is finished before the person is taken out.
    if refuse_timed_out_entry(&socket, &state, &channel_id, user_id_num, data.get("requestId")).await { return; }
    let policy_listen_only = crate::api::voice_policy::listens_by_policy(&state.app, &policy, user_id_num, identity.is_guest).await;
    let forced_listen_only = policy_listen_only;
    let muted_on_entry = matches!(policy.entry_mode, crate::api::voice_policy::VoiceEntryMode::Muted);

    // Server mute is a publication restriction, not an eviction. Keep the
    // participant present so they can hear, see moderation state and later be
    // unmuted without rejoining the room.
    let server_muted = if user_id_num > 0 {
        match state.app.wdb.is_user_muted(&channel_id, user_id_num as u64).await { Ok(value) => value, Err(_) => { let _ = socket.emit("voice-channel-error", &json!({ "channelId": channel_id, "requestId": data.get("requestId"), "error": "Channel moderation state unavailable" })); return; } }
    } else {
        false
    };
    let server_deafened = if user_id_num > 0 {
        match state.app.wdb.is_user_deafened(&channel_id, user_id_num as u64).await { Ok(value) => value, Err(_) => { let _ = socket.emit("voice-channel-error", &json!({ "channelId": channel_id, "requestId": data.get("requestId"), "error": "Channel moderation state unavailable" })); return; } }
    } else {
        false
    };

    let stable_id = if user_id_num > 0 {
        format!("user-{}", user_id_num)
    } else {
        socket.id.to_string()
    };
    let socket_id = socket.id.to_string();

    let (username, color) = {
        let connected = state.connected_users.read().await;
        match connected.get(&socket_id) {
            Some(u) => (u.username.clone(), u.color.clone()),
            None => (identity.username.clone(), "#98D8C8".to_string()),
        }
    };

    let profile_picture = if user_id_num > 0 {
        match state.app.wdb.get_user(user_id_num as u64).await {
            Ok(Some(db_user)) if db_user.password_hash.is_empty() =>
                state.app.guest_media_policy().await.picture(db_user.profile_picture),
            Ok(Some(db_user)) => db_user.profile_picture,
            _ => None,
        }
    } else {
        None
    };

    let own = own_voice_state(&channel_id, &socket_id, &data).entering(muted_on_entry);
    let participant = VoiceParticipant {
        socket_id: socket_id.clone(),
        stable_id: stable_id.clone(),
        username: username.clone(),
        color: color.clone(),
        is_muted: server_muted || own.muted,
        is_deafened: server_deafened || own.deafened,
        transmit_mode: if forced_listen_only { "listening" } else { "primary" }.to_string(),
        is_listening_only: forced_listen_only,
        profile_picture,
        lock: group_call_card(&data),
    };

    let (current_members, with): (Vec<Value>, Vec<Value>) = {
        let mut voice = state.voice_channels.write().await;
        if !voice_intent_current(&socket, &channel_id, false, epoch) { return; }
        let members = voice.entry(channel_id.clone()).or_default();

        // Capacity is an Authority decision. Count stable users under the same
        // roster lock used for insertion so concurrent joins cannot over-admit.
        if let Some(limit) = policy.user_limit {
            let already_present = members.iter().any(|p| p.stable_id == stable_id);
            let unique_count = members
                .iter()
                .map(|p| p.stable_id.as_str())
                .collect::<std::collections::HashSet<_>>()
                .len();
            if !already_present && unique_count >= limit as usize {
                drop(voice);
                let _ = socket.emit("voice-channel-error", &json!({
                    "channelId": channel_id,
                    "requestId": data.get("requestId"),
                    "code": "voice_full",
                    "error": format!("Voice channel is full ({limit}/{limit})"),
                }));
                return;
            }
        }

        members.retain(|p| p.socket_id != socket_id);
        members.push(participant.clone());
        (members.iter().map(voice_participant_to_view).collect(), others_in_room(members, &socket_id))
    };

    // Exact-device admission is the bridge from Socket.IO control-plane consent
    // to SFU/relay authorization. HTTP media-token requests must match this
    // user+channel+socket tuple; another tab cannot borrow this permission.
    crate::api::voice_policy::record_admission(&state.app.config.data_dir, &channel_id, crate::api::voice_policy::VoiceAdmission {
        user_id: user_id_num,
        channel_id: channel_id.clone(),
        socket_id: socket_id.clone(),
        listening_only: participant.is_listening_only,
        policy_listening_only: policy_listen_only,
        muted_on_entry,
        server_muted,
        server_deafened,
    });
    crate::api::voice_self_state::set(&channel_id, &socket_id, own);

    let mut reply = json!({
        "channelId": channel_id,
        "requestId": data.get("requestId"),
        "listeningOnly": participant.is_listening_only,
        "mutedOnEntry": muted_on_entry,
        "serverMuted": server_muted,
        "serverDeafened": server_deafened,
        "with": with,
    });
    if policy_listen_only {
        reply["listenOnlyReason"] = json!("room");
        reply["listenOnlySpeakers"] = json!(crate::api::voice_policy::effective_speakers(&policy));
    }
    add_voice_reasons(&state, &channel_id, user_id_num, &mut reply).await;
    let _ = socket.emit("voice-channel-admitted", &reply);
    tell_older_app(&socket, &participant.lock, &with);
    let _ = socket.emit(
        "voice-channel-state",
        &json!({
            "channelId": channel_id,
            "members": current_members,
        }),
    );
    tell_who_records(&io, &channel_id, &socket_id, &stable_id).await;

    // Its breakouts are shown only to people who were let in, so whoever comes
    // in while they are open learns of them now.
    let breakouts = state.breakout_rooms.read().await.get(&channel_id).cloned().unwrap_or_default();
    if !breakouts.is_empty() {
        let views = open_breakout_views(&state.app, &breakouts).await;
        let seen = rooms_seen(&state.app, &io, Some(user_id_num), breakouts.iter().map(|room| room.id.clone()).collect()).await;
        emit_breakout_rooms(&io, &seen, None, &channel_id, "breakout-rooms-created", &views, view_id);
    }

    let participant_view = voice_participant_to_view(&participant);
    emit_voice_roster(&io, &state.app, &[channel_id.as_str()], Some(socket_id.as_str()), "voice-channel-joined", &json!({
        "channelId": channel_id,
        "user": participant_view,
    })).await;

    emit_voice_roster(&io, &state.app, &[channel_id.as_str()], Some(socket_id.as_str()), "voice-channel-user-joined", &json!({
        "channelId": channel_id,
        "userId": stable_id,
        "socketId": socket_id,
        "username": username,
    })).await;
}

#[allow(dead_code)]
async fn on_voice_channel_subscribe(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };

    let epoch = advance_voice_intent(&socket, &channel_id, true);
    let Some(identity) = require_call_channel(&socket, &state, &channel_id,
        wabidb::domain::ChannelKind::Voice, "voice-channel-error", data.get("requestId")).await else { return; };
    let user_id_num = identity.user_id;
    let _channel = crate::channel_access::publication_gate(&state.app, &channel_id).lock().await;
    if require_call_channel(&socket, &state, &channel_id, wabidb::domain::ChannelKind::Voice, "voice-channel-error", data.get("requestId")).await.is_none() { return; }
    let policy = match crate::api::voice_policy::get(&state.app.config.data_dir, &channel_id) {
        Ok(policy) => policy,
        Err(_) => { let _ = socket.emit("voice-channel-error", &json!({ "channelId": channel_id, "requestId": data.get("requestId"), "error": "Channel voice policy unavailable" })); return; }
    };
    // A timed-out person does not listen either.
    if refuse_timed_out_entry(&socket, &state, &channel_id, user_id_num, data.get("requestId")).await { return; }
    let forced_listen_only = crate::api::voice_policy::listens_by_policy(&state.app, &policy, user_id_num, identity.is_guest).await;

    let stable_id = if user_id_num > 0 {
        format!("user-{}", user_id_num)
    } else {
        socket.id.to_string()
    };
    let socket_id = socket.id.to_string();

    let (username, color) = {
        let connected = state.connected_users.read().await;
        match connected.get(&socket_id) {
            Some(u) => (u.username.clone(), u.color.clone()),
            None => (identity.username.clone(), "#98D8C8".to_string()),
        }
    };

    let profile_picture = if user_id_num > 0 {
        match state.app.wdb.get_user(user_id_num as u64).await {
            Ok(Some(db_user)) if db_user.password_hash.is_empty() =>
                state.app.guest_media_policy().await.picture(db_user.profile_picture),
            Ok(Some(db_user)) => db_user.profile_picture,
            _ => None,
        }
    } else {
        None
    };
    let server_muted = if user_id_num > 0 {
        match state.app.wdb.is_user_muted(&channel_id, user_id_num as u64).await { Ok(value) => value, Err(_) => { let _ = socket.emit("voice-channel-error", &json!({ "channelId": channel_id, "requestId": data.get("requestId"), "error": "Channel moderation state unavailable" })); return; } }
    } else {
        false
    };
    let server_deafened = if user_id_num > 0 {
        match state.app.wdb.is_user_deafened(&channel_id, user_id_num as u64).await { Ok(value) => value, Err(_) => { let _ = socket.emit("voice-channel-error", &json!({ "channelId": channel_id, "requestId": data.get("requestId"), "error": "Channel moderation state unavailable" })); return; } }
    } else {
        false
    };

    let own = own_voice_state(&channel_id, &socket_id, &data);
    let card = group_call_card(&data);
    let mut actual_listening_only = true;
    let (current_members, with): (Vec<Value>, Vec<Value>) = {
        let mut voice = state.voice_channels.write().await;
        if !voice_intent_current(&socket, &channel_id, true, epoch) { return; }
        let members = voice.entry(channel_id.clone()).or_default();
        // If this socket is already a primary participant in the channel, a
        // redundant subscribe must not demote its media admission.
        let already_primary = members
            .iter_mut()
            .find(|p| p.socket_id == socket_id && !p.is_listening_only);
        if let Some(already) = already_primary {
            actual_listening_only = false;
            already.lock = card.clone();
        } else {
            if let Some(limit) = policy.user_limit {
                let already_present = members.iter().any(|p| p.stable_id == stable_id);
                let unique_count = members
                    .iter()
                    .map(|p| p.stable_id.as_str())
                    .collect::<std::collections::HashSet<_>>()
                    .len();
                if !already_present && unique_count >= limit as usize {
                    drop(voice);
                    let _ = socket.emit("voice-channel-error", &json!({
                        "channelId": channel_id,
                        "requestId": data.get("requestId"),
                        "code": "voice_full",
                        "error": format!("Voice channel is full ({limit}/{limit})"),
                    }));
                    return;
                }
            }
            members.retain(|p| p.socket_id != socket_id);
            members.push(VoiceParticipant {
                socket_id: socket_id.clone(),
                stable_id: stable_id.clone(),
                username: username.clone(),
                color: color.clone(),
                is_muted: server_muted || own.muted,
                is_deafened: server_deafened || own.deafened,
                transmit_mode: "listening".to_string(),
                is_listening_only: true,
                profile_picture: profile_picture.clone(),
                lock: card.clone(),
            });
        }
        (members.iter().map(voice_participant_to_view).collect(), others_in_room(members, &socket_id))
    };

    // Preserve a primary admission when a legacy/redundant subscribe arrives.
    // Otherwise this is an exact receive-only admission for this socket.
    if actual_listening_only || crate::api::voice_policy::admission_for(&state.app.config.data_dir, &channel_id, user_id_num, &socket_id).is_none() {
        crate::api::voice_policy::record_admission(&state.app.config.data_dir, &channel_id, crate::api::voice_policy::VoiceAdmission {
            user_id: user_id_num,
            channel_id: channel_id.clone(),
            socket_id: socket_id.clone(),
            listening_only: actual_listening_only,
            policy_listening_only: forced_listen_only,
            muted_on_entry: false,
            server_muted,
            server_deafened,
        });
    }
    if actual_listening_only {
        crate::api::voice_self_state::set(&channel_id, &socket_id, own);
    }

    let mut reply = json!({
        "channelId": channel_id,
        "requestId": data.get("requestId"),
        "listeningOnly": actual_listening_only,
        "serverMuted": server_muted,
        "serverDeafened": server_deafened,
        "with": with,
    });
    add_voice_reasons(&state, &channel_id, user_id_num, &mut reply).await;
    let _ = socket.emit("voice-channel-admitted", &reply);
    tell_older_app(&socket, &card, &with);
    tell_who_records(&io, &channel_id, &socket_id, &stable_id).await;
    emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-state", &json!({
        "channelId": channel_id,
        "members": current_members,
    })).await;
}

#[allow(dead_code)]
async fn on_voice_channel_unsubscribe(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };

    advance_voice_intent(&socket, &channel_id, true);
    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let user_id_num = identity.user_id;
    let _channel = crate::channel_access::publication_gate(&state.app, &channel_id).lock().await;
    let _stable_id = if user_id_num > 0 {
        format!("user-{}", user_id_num)
    } else {
        socket.id.to_string()
    };

    let removed = {
        let mut voice = state.voice_channels.write().await;
        if let Some(members) = voice.get_mut(&channel_id) {
            // Only remove this socket if it is a listen-only participant. Never
            // kick a primary (transmitting) joiner via an unsubscribe.
            let was_listen_only = members
                .iter()
                .any(|p| p.socket_id == socket.id.to_string() && p.is_listening_only);
            if was_listen_only {
                members.retain(|p| p.socket_id != socket.id.to_string());
                true
            } else {
                false
            }
        } else {
            false
        }
    };

    if removed {
        crate::api::voice_policy::remove_admission(&state.app.config.data_dir, &channel_id, &socket.id.to_string());
        crate::api::voice_self_state::remove(&channel_id, &socket.id.to_string());
        let members: Vec<Value> = {
            let voice = state.voice_channels.read().await;
            voice
                .get(&channel_id)
                .map(|m| m.iter().map(voice_participant_to_view).collect())
                .unwrap_or_default()
        };
        emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-state", &json!({
            "channelId": channel_id,
            "members":   members,
        })).await;
        // Round 5 hot-mic fix: a listen-only departure must also drop the
        // wabidb media room membership (guarded — a primary member sending a
        // stray unsubscribe keeps its room).
        leave_wabidb_channel_room_if_unrostered(&io, &socket, &state, &channel_id).await;
    }
}

#[allow(dead_code)]
async fn on_voice_channel_leave(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };

    advance_voice_intent(&socket, &channel_id, false);
    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let user_id_num = identity.user_id;
    let _channel = crate::channel_access::publication_gate(&state.app, &channel_id).lock().await;
    let stable_id = if user_id_num > 0 {
        format!("user-{}", user_id_num)
    } else {
        socket.id.to_string()
    };

    let removed = {
        let mut voice = state.voice_channels.write().await;
        if let Some(members) = voice.get_mut(&channel_id) {
            // Only remove a primary (transmitting) participant on `leave`.
            // A listen-only subscriber must be removed via `unsubscribe`,
            // otherwise an unsubscribe-turned-leave could eject the user
            // from whichever channel it is transmitting on.
            let is_primary = members
                .iter()
                .any(|p| p.socket_id == socket.id.to_string() && (!p.is_listening_only || crate::api::voice_policy::admission_for(&state.app.config.data_dir, &channel_id, user_id_num, &p.socket_id).is_some_and(|a| a.policy_listening_only)));
            if is_primary {
                members.retain(|p| p.socket_id != socket.id.to_string());
            }
            is_primary
        } else { false }
    };
    // A stale primary leave must not announce that a surviving listener left.
    if !removed { return; }
    crate::api::voice_policy::remove_admission(&state.app.config.data_dir, &channel_id, &socket.id.to_string());
    crate::api::voice_self_state::remove(&channel_id, &socket.id.to_string());

    emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-left", &json!({
        "channelId": channel_id,
        "userId":    stable_id,
    })).await;

    emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-user-left", &json!({
        "channelId": channel_id,
        "userId":    stable_id,
        "socketId":  socket.id.to_string(),
    })).await;

    // Round 5 hot-mic fix: drop the wabidb media room membership once no
    // roster slot remains — room membership is the relay's only authorization.
    leave_wabidb_channel_room_if_unrostered(&io, &socket, &state, &channel_id).await;
}

#[allow(dead_code)]
async fn on_set_voice_transmit_mode(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let raw_mode = match data.get("mode").and_then(|v| v.as_str()) {
        Some(mode) => mode,
        None => {
            let _ = socket.emit("voice-transmit-mode-error", &json!({ "error": "mode is required" }));
            return;
        }
    };

    let mode = match raw_mode {
        "primary" | "auto" | "push-to-talk" => "primary",
        "all-listening" | "always" => "all-listening",
        _ => {
            let _ = socket.emit("voice-transmit-mode-error", &json!({
                "error": "Unsupported voice transmit mode",
                "mode": raw_mode,
            }));
            return;
        }
    }
    .to_string();

    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let user_id_num = identity.user_id;
    let stable_id = if user_id_num > 0 {
        format!("user-{}", user_id_num)
    } else {
        socket.id.to_string()
    };

    let updated_channels: Vec<(String, Vec<Value>)> = {
        let mut voice = state.voice_channels.write().await;
        let mut updated = Vec::new();
        for (channel_id, members) in voice.iter_mut() {
            let mut touched = false;
            if !members.iter().any(|p| p.socket_id == socket.id.to_string()) { continue; }
            for participant in members.iter_mut().filter(|p| p.socket_id == socket.id.to_string()) {
                let forced_listener = crate::api::voice_policy::admission_for(&state.app.config.data_dir, channel_id, user_id_num, &participant.socket_id).is_some_and(|a| a.policy_listening_only);
                participant.transmit_mode = if forced_listener { "listening".into() } else { mode.clone() };
                touched = true;
            }
            if touched {
                updated.push((
                    channel_id.clone(),
                    members.iter().map(voice_participant_to_view).collect(),
                ));
            }
        }
        updated
    };

    let payload = json!({
        "userId": stable_id,
        "socketId": socket.id.to_string(),
        "mode": mode,
    });
    let _ = socket.emit("voice-transmit-mode-updated", &payload);
    // No channel of its own: tell the accounts that can see one of the rooms
    // whose roster changed (the `voice-channel-state` below carries it too).
    let rooms: Vec<&str> = updated_channels.iter().map(|(channel_id, _)| channel_id.as_str()).collect();
    emit_voice_roster(&io, &state.app, &rooms, None, "voice-transmit-mode-updated", &payload).await;

    for (channel_id, members) in updated_channels {
        emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-state", &json!({
            "channelId": channel_id,
            "members": members,
        })).await;
    }
}

/// Client-authority self voice state. Durable moderation is deliberately kept
/// separate: a client cannot visually or transport-wise clear a server mute by
/// emitting `muted:false`, and an admin unmute does not erase the user's own
/// self-mute choice.
#[allow(dead_code)]
async fn on_voice_self_state(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let muted = data.get("muted").and_then(|v| v.as_bool());
    let deafened = data.get("deafened").and_then(|v| v.as_bool());
    if muted.is_none() && deafened.is_none() {
        return;
    }

    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let user_id_num = identity.user_id;
    if user_id_num <= 0 { return; }
    let socket_id = socket.id.to_string();

    let channel_ids: Vec<String> = {
        let voice = state.voice_channels.read().await;
        voice
            .iter()
            .filter(|(_, members)| members.iter().any(|p| p.socket_id == socket_id))
            .map(|(channel_id, _)| channel_id.clone())
            .collect()
    };

    let mut effective: HashMap<String, (bool, bool)> = HashMap::new();
    for channel_id in &channel_ids {
        let self_state = crate::api::voice_self_state::update(
            channel_id,
            &socket_id,
            muted,
            deafened,
        );
        let server_muted = state.app.wdb
            .is_user_muted(channel_id, user_id_num as u64)
            .await
            .unwrap_or(true);
        let server_deafened = state.app.wdb
            .is_user_deafened(channel_id, user_id_num as u64)
            .await
            .unwrap_or(true);
        effective.insert(
            channel_id.clone(),
            (self_state.muted || server_muted, self_state.deafened || server_deafened),
        );
        crate::api::voice_policy::update_admission(&state.app.config.data_dir, channel_id, user_id_num, &socket_id, server_muted, server_deafened);
    }

    let updated_channels: Vec<(String, Vec<Value>)> = {
        let mut voice = state.voice_channels.write().await;
        let mut updated = Vec::new();
        for (channel_id, members) in voice.iter_mut() {
            let Some((effective_muted, effective_deafened)) = effective.get(channel_id).copied() else { continue; };
            let mut touched = false;
            for participant in members.iter_mut().filter(|p| p.socket_id == socket_id) {
                participant.is_muted = effective_muted;
                participant.is_deafened = effective_deafened;
                touched = true;
            }
            if touched {
                updated.push((
                    channel_id.clone(),
                    members.iter().map(voice_participant_to_view).collect(),
                ));
            }
        }
        updated
    };

    for (channel_id, members) in updated_channels {
        emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-state", &json!({
            "channelId": channel_id,
            "members": members,
        })).await;
    }
}

/// Moderator/owner force-removes a member from a voice channel. The kicked
/// client is told to tear down its media session (`voice-self-kicked`), and
/// the roster removal is broadcast like a voluntary leave.
#[allow(dead_code)]
async fn on_voice_channel_kick(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let target_user_id = match data.get("targetUserId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };

    let Some(identity) = require_call_channel(&socket, &state, &channel_id,
        wabidb::domain::ChannelKind::Voice, "voice-channel-kick-error", None).await else { return; };
    let my_user_id = identity.user_id;
    if identity.is_guest {
        let _ = socket.emit(
            "voice-channel-kick-error",
            &json!({ "error": "Guests cannot kick voice members" }),
        );
        return;
    }

    let can_moderate = state.app.is_admin(my_user_id).await
        || state.app.has_role(my_user_id, "Moderator").await;
    if !can_moderate {
        let _ = socket.emit(
            "voice-channel-kick-error",
            &json!({ "error": "You need at least the Moderator role to kick voice members" }),
        );
        return;
    }
    let target_rank_ok = match target_user_id.strip_prefix("user-").and_then(|id| id.parse::<i64>().ok()) {
        Some(target) if target > 0 => voice_moderator_outranks(&state, my_user_id, target, Some(crate::state::PeerAction::VoiceModeration)).await,
        _ => false,
    };
    if !target_rank_ok {
        let _ = socket.emit(
            "voice-channel-kick-error",
            &json!({ "error": "You can only kick members of lower rank" }),
        );
        return;
    }

    let _channel = crate::channel_access::publication_gate(&state.app, &channel_id).lock().await;
    if require_call_channel(&socket, &state, &channel_id, wabidb::domain::ChannelKind::Voice, "voice-channel-kick-error", None).await.is_none() { return; }
    // Remove every socket of the target user from the channel roster — primary
    // and listen-only members alike.
    let removed: Vec<VoiceParticipant> = {
        let mut voice = state.voice_channels.write().await;
        if let Some(members) = voice.get_mut(&channel_id) {
            let removed: Vec<VoiceParticipant> = members
                .iter()
                .filter(|p| p.stable_id == target_user_id)
                .cloned()
                .collect();
            members.retain(|p| p.stable_id != target_user_id);
            // Revoke receive AND send rights under the roster lock used by
            // relay admission. Client teardown is advisory, not authority.
            for target in io.sockets().into_iter().filter(|s| removed.iter().any(|p| p.socket_id == s.id.to_string())) {
                advance_voice_intent(&target, &channel_id, false);
                advance_voice_intent(&target, &channel_id, true);
                target.leave(format!("wabidb-call-channel:{channel_id}"));
                wabidb_header_cache_forget_session_socket(&format!("channel:{channel_id}"), &target.id.to_string());
            }
            removed
        } else {
            Vec::new()
        }
    };

    // Also when Wabi's own list did not hold them: an altered app can leave the list
    // and stay in the LiveKit call. The admission goes first, or that app could ask
    // for a new join token without joining again.
    let data_dir = &state.app.config.data_dir;
    if let Some(target) = target_user_id.strip_prefix("user-").and_then(|id| id.parse::<i64>().ok()) {
        for device in crate::api::voice_policy::account_admissions(data_dir, &channel_id, target) {
            crate::api::voice_policy::remove_admission(data_dir, &channel_id, &device.socket_id);
        }
        crate::api::livekit_removal::kicked(&state.app, target, &channel_id);
    }

    if removed.is_empty() {
        return;
    }

    // Tell the kicked client(s) to tear down their media session.
    for participant in &removed {
        crate::api::voice_policy::remove_admission(&state.app.config.data_dir, &channel_id, &participant.socket_id);
        crate::api::voice_self_state::remove(&channel_id, &participant.socket_id);
    }
    for target in io.sockets().into_iter().filter(|s| removed.iter().any(|p| p.socket_id == s.id.to_string())) {
        // A socket ID is not automatically a room in socketioxide. Address
        // the connection directly; do not rely on a coincidentally joined room.
        let _ = target.emit(
                "voice-self-kicked",
                &json!({
                    "channelId": channel_id,
                    "userId":    target_user_id,
                }),
            );
    }

    // Broadcast the removal like the disconnect cleanup does, then a fresh
    // roster so every client converges.
    for p in &removed {
        emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-left", &json!({
            "channelId": channel_id,
            "userId":    target_user_id,
        })).await;
        emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-user-left", &json!({
            "channelId": channel_id,
            "userId":    target_user_id,
            "socketId":  p.socket_id,
        })).await;
        withdraw_channel_recording(&io, &channel_id, &p.socket_id, false).await;
    }
    stop_shares_of(&io, &state.app, &channel_id, &target_user_id).await;

    let members: Vec<Value> = {
        let voice = state.voice_channels.read().await;
        voice
            .get(&channel_id)
            .map(|m| m.iter().map(voice_participant_to_view).collect())
            .unwrap_or_default()
    };
    emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-state", &json!({
        "channelId": channel_id,
        "members":   members,
    })).await;
}

// ---------------------------------------------------------------------------
// Call lifecycle handlers
// ---------------------------------------------------------------------------
