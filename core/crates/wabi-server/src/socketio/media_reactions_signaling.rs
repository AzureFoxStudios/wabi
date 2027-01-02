// Server-authorized WabiDB relay and reactions. Durable channel/restriction
// policy and current per-device roster consent govern actual media delivery.

#[allow(dead_code)]
async fn on_join_wabidb_call(socket: SocketRef, data: Value, state: SioState, _io: SocketIo) {
    let session_id = match data.get("sessionId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let channel_id = data
        .get("channelId")
        .and_then(|v| v.as_str())
        .map(String::from);

    if resolve_identity(&socket, &state).await.is_none() { return; }
    let _channel = match session_id.strip_prefix("channel:") {
        Some(id) => Some(crate::channel_access::publication_gate(&state.app, id).lock().await),
        None => None,
    };

    // SEC-1: the room join is authorized against server-side truth — the
    // deterministic session key must match the channel roster (or group call
    // session), or the joining identity must be named in the dm key itself.
    // Guests are rejected: they have no attested id to stamp on envelopes.
    let my_stable = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let my_socket = socket.id.to_string();
    // Revalidate durable access as well as live consent. Keep the roster read
    // guards through room insertion: a concurrent kick cannot remove consent
    // between this check and joining the room again.
    // For direct calls the frontend's channelId is a UI/peer key, not a
    // persisted channel. Their deterministic two-principal session key is
    // validated below; never interpret that legacy hint as channel authority.
    let access = if let Some(channel_id) = channel_id.as_ref().filter(|_| !session_id.starts_with("dm:")) {
        match resolve_identity(&socket, &state).await {
            Some(identity) => (match crate::channel_access::require_access(&state.app, identity.user_id, channel_id).await {
                Ok(channel) if channel.channel_kind == wabidb::domain::ChannelKind::Voice =>
                    matches!(voice_timeout(&state, channel_id, identity.user_id).await, Ok(None)),
                Ok(channel) => channel.channel_kind == wabidb::domain::ChannelKind::GroupDm,
                Err(_) => false,
            })
                && matches!(state.app.wdb.is_user_deafened(channel_id, identity.user_id as u64).await, Ok(false))
                && state.app.wdb.is_user_muted(channel_id, identity.user_id as u64).await.is_ok(),
            None => false,
        }
    } else { resolve_identity(&socket, &state).await.is_some() };
    let voice = state.voice_channels.read().await;
    let groups = state.group_call_sessions.read().await;
    let verdict = if !access { Err("call channel access denied") } else {
        authorize_wabidb_session_join(
            &my_stable,
            &my_socket,
            &session_id,
            channel_id.as_deref(),
            &voice,
            &groups,
        )
    };

    match verdict {
        Ok(()) => {
            let room_id = format!("wabidb-call-{}", session_id);
            let _ = socket.join(room_id.clone());
            // A call starts with everything, also when it is joined anew.
            set_media_left_out(&socket, &session_id, Vec::new());
            info!(
                "[sio] Socket {} ({}) joined wabiDB call room {}",
                socket.id, my_stable, room_id
            );
            // Round 6 (2026-09-03): replay the session's cached Ogg header
            // envelopes to this socket. A late joiner (or a reconnector —
            // socket.io rooms do not survive reconnects) never saw the
            // senders' BOS pages and opus-recorder's decoder cannot init from
            // mid-stream pages, so without this every decode throws
            // `decoderBuffer is undefined` and the call is silently deaf.
            for envelope in wabidb_header_cache_snapshot(&session_id) {
                let _ = socket.emit("wabidb-media", &envelope);
            }
            // Capture starts only after authorization and header replay.
            // Echo a correlation id so a stale join cannot complete a newer
            // reconnect attempt on the same deterministic session key.
            let _ = socket.emit("wabidb-call-joined", &json!({
                "sessionId": session_id, "requestId": data.get("requestId")
            }));
        }
        Err(reason) => {
            warn!(
                "[sio] join-wabidb-call DENIED: socket {} ({}): {}",
                socket.id, my_stable, reason
            );
            let _ = socket.emit(
                "wabidb-call-denied",
                &json!({ "sessionId": session_id, "reason": reason, "requestId": data.get("requestId") }),
            );
        }
    }
}

// ---------------------------------------------------------------------------
// WabiDB media room eviction (2026-08-27 round 5 — hot-mic fix)
// ---------------------------------------------------------------------------

/// Evict the socket from the channel's wabidb media room when it no longer
/// holds ANY roster slot (primary or listen-only) in that channel. Room
/// membership is one relay admission proof — before this, a departed
/// socket kept both relay rights (a still-emitting client kept streaming its
/// mic to everyone remaining) and every media envelope until it fully
/// disconnected.
async fn leave_wabidb_channel_room_if_unrostered(
    io: &SocketIo,
    socket: &SocketRef,
    state: &SioState,
    channel_id: &str,
) {
    let voice = state.voice_channels.read().await;
    let groups = state.group_call_sessions.read().await;
    let still_member = voice
            .get(channel_id)
            .map(|members| members.iter().any(|p| p.socket_id == socket.id.to_string()))
            .unwrap_or(false)
        || groups.get(channel_id).is_some_and(|group| group.connected_participants.contains_socket(
            &get_my_stable_id(socket, &state.app.config.jwt_secret), &socket.id.to_string()));
    drop((voice, groups));
    if !still_member {
        // Recording ends with the call it is of.
        withdraw_channel_recording(io, channel_id, &socket.id.to_string(), true).await;
        let room = format!("wabidb-call-channel:{}", channel_id);
        let _ = socket.leave(room.clone());
        wabidb_header_cache_forget_session_socket(&format!("channel:{channel_id}"), &socket.id.to_string());
        info!(
            "[sio] Socket {} left wabiDB media room {} (unrostered)",
            socket.id, room
        );
    }
}

/// Mirror of the client's `wabidbDmSessionKey`: ids normalize digits to
/// `user-{n}`, the pair sorts lexicographically, room = `dm:{a}:{b}`.
fn dm_media_room_key(my_id: &str, peer_id: &str) -> String {
    let normalize = |id: &str| -> String {
        let trimmed = id.trim();
        if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
            format!("user-{}", trimmed)
        } else {
            trimmed.to_string()
        }
    };
    let a = normalize(my_id);
    let b = normalize(peer_id);
    let (first, second) = if a <= b { (a, b) } else { (b, a) };
    format!("dm:{}:{}", first, second)
}

#[allow(dead_code)]
async fn on_wabidb_media(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    // SEC-1: unauthenticated sockets may not relay media at all.
    let Some(identity) = resolve_identity(&socket, &state).await else {
        warn!(
            "[sio] wabidb-media from unauthenticated socket {}: dropped",
            socket.id
        );
        return;
    };
    let session_id = match data.get("sessionId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };

    // Whoever may not open the room does not wait in its queue either.
    if let Some(channel_id) = session_id.strip_prefix("channel:") {
        if !can_access_channel(&state, identity.user_id, channel_id).await { return; }
    }
    let _channel = match session_id.strip_prefix("channel:") {
        Some(id) => Some(crate::channel_access::publication_gate(&state.app, id).lock().await),
        None => None,
    };
    // This room and the voice rooms above it, read once for the whole packet: a
    // staff mute or deafen up there holds here as well.
    let mut lineage = Vec::new();
    if let Some(channel_id) = session_id.strip_prefix("channel:") {
        if !can_access_channel(&state, identity.user_id, channel_id).await { return; }
        lineage = match state.app.wdb.voice_lineage(channel_id).await { Ok(rooms) => rooms, Err(_) => return };
        // A roster slot is not permission to keep publishing after a mute.
        // Corrupt restriction reads refuse relay and replay-cache publication.
        if !matches!(state.app.wdb.is_user_muted_in_lineage(&lineage, identity.user_id as u64), Ok(false))
            || state.app.wdb.is_user_deafened_in_lineage(&lineage, identity.user_id as u64).is_err() { return; }
        // A timeout stops speaking at once, before the person is taken out of the room.
        if !matches!(voice_timeout(&state, channel_id, identity.user_id).await, Ok(None)) { return; }
    }

    let room_id = format!("wabidb-call-{}", session_id);
    // Serialize the short relay/cache enqueue with roster removal. A packet
    // already in flight before a kick must not restore evicted header state.
    let voice = state.voice_channels.read().await;
    let groups = state.group_call_sessions.read().await;
    if authorize_wabidb_session_join(&format!("user-{}", identity.user_id),
        &socket.id.to_string(), &session_id, session_id.strip_prefix("channel:"), &voice, &groups).is_err() { return; }
    if let Some(channel_id) = session_id.strip_prefix("channel:") {
        if crate::api::voice_policy::admission_for(&state.app.config.data_dir, channel_id, identity.user_id, &socket.id.to_string()).is_some_and(|admission| admission.policy_listening_only) { return; }
    }
    if let Some(channel_id) = session_id.strip_prefix("channel:") {
        if let Some(sender) = voice.get(channel_id).and_then(|members| members.iter().find(|p| p.socket_id == socket.id.to_string())) {
            if !voice_media_publish_allowed(sender, &data) { return; }
        }
    }
    // Room membership is an admission proof: only sockets that passed
    // join-wabidb-call's checks for THIS session are in the room.
    if !socket.rooms().iter().any(|r| r.as_ref() == room_id.as_str()) {
        warn!(
            "[sio] wabidb-media relay denied: socket {} not in room {}",
            socket.id, room_id
        );
        return;
    }

    // SEC-1: the envelope's userId is server-attested; the client-supplied
    // value is never trusted for stream attribution.
    let mut payload = data.clone();
    payload["userId"] = json!(identity.user_id.to_string());
    // WO-1c: stamp the sender's socket id so receivers can self-filter by
    // CONNECTION instead of account — same-account multi-device sessions
    // would otherwise drop each other's audio/video as "self-echo".
    payload["senderSocket"] = json!(socket.id.to_string());

    // Round 6: cache header envelopes (audio, seq <= 1) for late-joiner
    // replay — see wabidb_header_cache_remember for the convention. The key
    // is STREAM-qualified: screen-share audio is a second opus stream from
    // the same user and must not evict the mic stream's headers.
    if data.get("kind").and_then(|v| v.as_str()) != Some("video") {
        if let Some(seq) = data.get("seq").and_then(|v| v.as_u64()) {
            let stream = if data.get("source").and_then(|v| v.as_str()) == Some("screen") {
                "screen"
            } else {
                "mic"
            };
            let sender_stream = format!("{}:{}:{stream}", identity.user_id, socket.id);
            wabidb_header_cache_remember(&session_id, &sender_stream, seq, &payload);
        }
    }

    // Set for a picture or the sound of a screen, which some listeners do without
    // (`wabidb-pictures`). It only ever takes receivers away.
    let optional = optional_media(&data);

    // Current durable receive policy applies to every device, including idle
    // sockets already in the room when a deafen or corruption was published.
    // The outer membership reader and channel gate retain this check through
    // enqueue; voice/group guards above also retain per-device consent.
    if let Some(channel_id) = session_id.strip_prefix("channel:") {
        let mut recipients = Vec::new();
        for receiver in io.within(room_id.clone()).sockets() {
            if receiver.id == socket.id { continue; }
            if optional.is_some_and(|part| is_media_left_out(&receiver, &session_id, part)) { continue; }
            let Some(target) = receiver.extensions.get::<SioIdentity>() else { continue; };
            if target.user_id <= 0
                || !can_access_channel(&state, target.user_id, channel_id).await
                || !matches!(state.app.wdb.is_user_deafened_in_lineage(&lineage, target.user_id as u64), Ok(false))
                || state.app.wdb.is_user_muted_in_lineage(&lineage, target.user_id as u64).is_err()
                || !matches!(voice_timeout(&state, channel_id, target.user_id).await, Ok(None))
                || authorize_wabidb_session_join(&format!("user-{}", target.user_id),
                    &receiver.id.to_string(), &session_id, Some(channel_id), &voice, &groups).is_err() {
                continue;
            }
            if let Some(participant) = voice.get(channel_id).and_then(|members| members.iter().find(|p| p.socket_id == receiver.id.to_string())) {
                if !voice_media_receive_allowed(participant, &data) { continue; }
            }
            recipients.push(receiver.id.to_string());
        }
        if !recipients.is_empty() {
            let _ = io.to(recipients).emit("wabidb-media", &payload).await;
        }
        return;
    }

    // Direct sessions retain their separate participant/consent boundary.
    let mut except = vec![socket.id.to_string()];
    if let Some(part) = optional {
        except.extend(io.within(room_id.clone()).sockets().iter()
            .filter(|receiver| is_media_left_out(receiver, &session_id, part))
            .map(|receiver| receiver.id.to_string()));
    }
    let _ = io
        .to(room_id)
        .except(except)
        .emit("wabidb-media", &payload)
        .await;
}

/// `wabidb-pictures`: "no pictures for me right now". Everything for one listener goes
/// through one connection, in order, so on a weak line the pictures of others hold up
/// their voices. The protocol: docs/architecture/CALLING_TRANSPORT_ARCHITECTURE.md,
/// "Leaving pictures out".
async fn on_wabidb_pictures(socket: SocketRef, data: Value, state: SioState, ack: AckSender) {
    let answer = match leave_media_out(&socket, &data, &state).await {
        Ok(words) => json!({ "ok": true, "leaveOut": words }),
        Err(error) => json!({ "ok": false, "error": error }),
    };
    // On a line that is full the answer gets lost. What was left out stays away all the
    // same, and the app asks again.
    let _ = ack.send(&answer);
}

async fn leave_media_out(socket: &SocketRef, data: &Value, state: &SioState) -> Result<Vec<&'static str>, &'static str> {
    let identity = resolve_identity(socket, state).await.ok_or("authentication required")?;
    let session_id = data.get("sessionId").and_then(Value::as_str).ok_or("sessionId is missing")?;
    let asked = data.get("leaveOut").and_then(Value::as_array).ok_or("leaveOut is not a list")?;
    let mut parts: Vec<VoiceMediaSource> = CAN_BE_LEFT_OUT.into_iter()
        .filter(|(word, _)| asked.iter().any(|one| one.as_str() == Some(*word)))
        .map(|(_, part)| part)
        .collect();

    // Whoever is not in the call does not wait in its queue either.
    if !in_media_room(socket, session_id) { return Err("not in this call"); }
    // In a room the relay holds this for each packet, so nothing that was left out comes
    // after the answer. In a direct call one more packet can.
    let _channel = match session_id.strip_prefix("channel:") {
        Some(id) => Some(crate::channel_access::publication_gate(&state.app, id).lock().await),
        None => None,
    };
    let before = set_media_left_out(socket, session_id, parts.clone()).ok_or("not in this call")?;

    // A sound cannot be played from the middle, and one may have begun while it was left
    // out. So its first packets are sent again, as on joining and under the same checks.
    let sound = VoiceMediaSource::ScreenAudio;
    if before.contains(&sound) && !parts.contains(&sound) {
        let may_hear = match session_id.strip_prefix("channel:") {
            Some(id) => can_access_channel(state, identity.user_id, id).await
                && matches!(state.app.wdb.is_user_deafened(id, identity.user_id as u64).await, Ok(false))
                && state.app.wdb.is_user_muted(id, identity.user_id as u64).await.is_ok()
                && matches!(voice_timeout(state, id, identity.user_id).await, Ok(None)),
            None => true,
        };
        let begins = may_hear && wabidb_header_cache_snapshot(session_id).iter()
            .filter(|envelope| optional_media(envelope) == Some(sound))
            .all(|envelope| socket.emit("wabidb-media", envelope).is_ok());
        if !begins {
            // The line is full, or staff deafened them. The sound stays left out, so that
            // asking again sends them again.
            parts.push(sound);
            set_media_left_out(socket, session_id, parts.clone());
        }
    }
    Ok(CAN_BE_LEFT_OUT.into_iter().filter(|(_, part)| parts.contains(part)).map(|(word, _)| word).collect())
}

/// Emoji identifiers the client sends: a custom emote id (`emo_<name>`, the
/// same name rule as emoji upload), a Unicode codepoint sequence
/// (`1F44D`, `1F468-200D-1F469`), or a literal emoji of a few characters
/// from older clients. Anything else, notably words, is refused.
pub fn valid_reaction_emoji_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 64 {
        return false;
    }
    if let Some(name) = id.strip_prefix("emo_") {
        return (1..=30).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    }
    let codepoints = id.split('-').collect::<Vec<_>>();
    if codepoints.len() <= 10
        && codepoints.iter().all(|part| (2..=6).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return true;
    }
    id.chars().count() <= 12 && id.chars().all(|c| !c.is_ascii() && !c.is_whitespace() && !c.is_control())
}

#[allow(dead_code)]
/// Returns the reaction that was stored, so the caller can apply a role
/// reaction once it has let go of the membership gate.
async fn on_add_emoji_reaction(socket: SocketRef, data: Value, state: SioState, io: SocketIo) -> Option<StoredReaction> {
    on_add_emoji_reaction_inner(socket, data, state, io).await
}

/// A reaction a member added or removed: member, room, message, emoji.
pub struct StoredReaction { pub user_id: i64, pub channel_id: String, pub message_id: String, pub emoji_id: String }

async fn on_add_emoji_reaction_inner(socket: SocketRef, data: Value, state: SioState, io: SocketIo) -> Option<StoredReaction> {
    let message_id = match data.get("messageId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return None,
    };
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return None,
    };
    let emoji_id = match data.get("emojiId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return None,
    };

    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "reaction-error").await else { return None; };
    if let Some(missing) = message_missing(&state, identity.user_id, &channel_id, &message_id).await {
        let _ = socket.emit("reaction-error", &missing);
        return None;
    }
    let user_id_num = identity.user_id;

    if identity.is_guest {
        let _ = socket.emit("reaction-error", &json!({ "messageId": message_id, "error": "Guests cannot react" }));
        return None;
    }
    let turn = match turn_to_vote(&state, &channel_id, &message_id, &emoji_id).await {
        Ok(turn) => turn,
        Err(refusal) => { let _ = socket.emit("reaction-error", &refusal); return None; }
    };
    if turn.is_some() && require_socket_channel(&socket, &state, &channel_id, "reaction-error").await.is_none() { return None; }
    match crate::channel_access::require_unrestricted(&state.app, user_id_num, &channel_id).await {
        Ok(()) => {}
        Err(crate::error::AppError::Restricted { code, message, until }) => {
            let _ = socket.emit("reaction-error", &json!({ "messageId": message_id, "code": code, "error": message, "until": until }));
            return None;
        }
        Err(_) => { let _ = socket.emit("reaction-error", &json!({ "messageId": message_id, "error": "Channel restrictions could not be checked" })); return None; }
    }
    let is_private = matches!(state.app.wdb.get_channel_kind(&channel_id).await.as_deref(), Some("dm" | "group"));
    if !is_private && !state.app.is_owner(user_id_num).await {
        match crate::api::server_center::rules_required_for_post(&state.app, user_id_num).await {
            Ok(true) => { let _ = socket.emit("reaction-error", &json!({ "messageId": message_id, "error": "Read and acknowledge server rules before reacting" })); return None; }
            Ok(false) => {}
            Err(error) => { warn!("[rules] could not check rules before reaction: {error}"); let _ = socket.emit("reaction-error", &json!({ "messageId": message_id, "error": "Server rules could not be checked" })); return None; }
        }
    }

    // A reaction is stored and broadcast as-is, in every room: keep it an
    // emoji identifier, never a place for free text.
    if !valid_reaction_emoji_id(&emoji_id) {
        let _ = socket.emit("reaction-error", &json!({ "messageId": message_id, "error": "Unknown emoji" }));
        return None;
    }

    // Store the reaction
    if let Err(e) = state.app.wdb.add_reaction(&message_id, user_id_num as u64, &emoji_id).await {
        warn!("[sio] add-emoji-reaction: failed to add reaction: {}", e);
        let _ = socket.emit("reaction-error", &json!({ "messageId": message_id, "error": "Failed to add reaction" }));
        return None;
    }

    name_author_in_room(&state.app, &io, &channel_id, user_id_num).await;
    // Broadcast reaction to channel
    emit_about_message(
        &io, &state, &channel_id, &message_id, "emoji-reaction-added",
        &json!({
            "channelId": channel_id,
            "messageId": message_id,
            "userId": user_id_num,
            "emojiId": emoji_id,
        }),
    )
    .await;
    Some(StoredReaction { user_id: user_id_num, channel_id, message_id, emoji_id })
}

#[allow(dead_code)]
async fn on_remove_emoji_reaction(socket: SocketRef, data: Value, state: SioState, io: SocketIo) -> Option<StoredReaction> {
    let message_id = match data.get("messageId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return None,
    };
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return None,
    };
    let emoji_id = match data.get("emojiId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return None,
    };

    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "reaction-error").await else { return None; };
    if let Some(missing) = message_missing(&state, identity.user_id, &channel_id, &message_id).await {
        let _ = socket.emit("reaction-error", &missing);
        return None;
    }
    let user_id_num = identity.user_id;

    if identity.is_guest {
        return None;
    }
    let turn = match turn_to_vote(&state, &channel_id, &message_id, &emoji_id).await {
        Ok(turn) => turn,
        Err(refusal) => { let _ = socket.emit("reaction-error", &refusal); return None; }
    };
    if turn.is_some() && require_socket_channel(&socket, &state, &channel_id, "reaction-error").await.is_none() { return None; }

    // Remove the reaction
    if let Err(e) = state.app.wdb.remove_reaction(&message_id, user_id_num as u64, &emoji_id).await {
        warn!("[sio] remove-emoji-reaction: failed to remove reaction: {}", e);
        return None;
    }

    // Broadcast reaction removal to channel
    emit_about_message(
        &io, &state, &channel_id, &message_id, "emoji-reaction-removed",
        &json!({
            "channelId": channel_id,
            "messageId": message_id,
            "userId": user_id_num,
            "emojiId": emoji_id,
        }),
    )
    .await;
    Some(StoredReaction { user_id: user_id_num, channel_id, message_id, emoji_id })
}

// ---------------------------------------------------------------------------
// Layer factory
// ---------------------------------------------------------------------------


/// Signaling belongs to one call, not the union of all calls an account has
/// joined. The wiring holds membership_gate across this check and forwarding.
/// Request revisions are ephemeral preconditions, never persisted codec fields.
async fn scoped_signaling_consent(
    state: &SioState, socket: &SocketRef, target: Option<&str>, data: &Value,
) -> bool {
    signaling_consent(state, socket, target, data, false).await
}

/// Consent for direct P2P *call* media (call-offer / call-answer-sdp /
/// call-ice-candidate). DMs and private groups only: community voice is
/// relay/SFU-only because server mute, deafen and listen-only cannot be
/// enforced once browsers exchange RTP directly. Screen-share signalling
/// (webrtc-*) keeps using `scoped_signaling_consent`.
async fn scoped_call_p2p_consent(
    state: &SioState, socket: &SocketRef, target: Option<&str>, data: &Value,
) -> bool {
    signaling_consent(state, socket, target, data, true).await
}

async fn signaling_consent(
    state: &SioState, socket: &SocketRef, target: Option<&str>, data: &Value, p2p_call: bool,
) -> bool {
    let Some(identity) = resolve_identity(socket, state).await else { return false; };
    let sender = format!("user-{}", identity.user_id);
    let socket_id = socket.id.to_string();
    let target_stable = if let Some(target) = target {
        let connected = state.connected_users.read().await;
        Some(connected.get(target).map(|u| u.stable_id.clone()).unwrap_or_else(|| target.to_string()))
    } else { None };
    let Some(channel) = data.get("channelId").filter(|v| !v.is_null()) else {
        // Channel-less signaling is direct-call signaling. Sharing a background
        // voice channel does not authorize a different (or unspecified) call.
        return target_stable.as_deref().is_some_and(|peer| dm_link_exists(&sender, peer));
    };
    let Some(channel) = channel.as_str().filter(|id| !id.is_empty()) else { return false; };
    let Ok(record) = crate::channel_access::require_access(&state.app, identity.user_id, channel).await else { return false; };
    if let Some(expected) = data.get("membershipRevision").filter(|v| !v.is_null()) {
        let Ok(actual) = group_revision(state, channel) else { return false; };
        if expected.as_str() != Some(actual.to_string().as_str()) { return false; }
    }
    match record.channel_kind {
        wabidb::domain::ChannelKind::Voice if p2p_call => false,
        wabidb::domain::ChannelKind::Voice => {
            // A roster slot alone is not access: the peer must still hold it.
            if let Some(peer) = target_stable.as_deref() {
                let Some(uid) = peer.strip_prefix("user-").and_then(|s| s.parse::<i64>().ok()) else { return false; };
                if crate::channel_access::require_access(&state.app, uid, channel).await.is_err() { return false; }
            }
            let voice = state.voice_channels.read().await;
            voice.get(channel).is_some_and(|members| {
                members.iter().any(|p| p.socket_id == socket_id && p.stable_id == sender)
                    && target.is_none_or(|target| members.iter().any(|p| p.socket_id == target || p.stable_id == target))
            })
        }
        wabidb::domain::ChannelKind::GroupDm => {
            if let Some(peer) = target_stable.as_deref() {
                let Some(uid) = peer.strip_prefix("user-").and_then(|s| s.parse::<i64>().ok()) else { return false; };
                if crate::channel_access::require_access(&state.app, uid, channel).await.is_err() { return false; }
            }
            let groups = state.group_call_sessions.read().await;
            groups.get(channel).is_some_and(|s| s.connected_participants.contains_socket(&sender, &socket_id)
                && target_stable.as_ref().is_none_or(|peer| {
                    if target == Some(peer.as_str()) { s.connected_participants.contains(peer) }
                    else { s.connected_participants.contains_socket(peer, target.unwrap_or("")) }
                }))
        }
        _ => false,
    }
}

#[allow(dead_code)]
async fn on_call_offer(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let my_stable_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let my_username = {
        let connected = state.connected_users.read().await;
        connected
            .get(&socket.id.to_string())
            .map(|u| u.username.clone())
            .unwrap_or_default()
    };

    let target_id = match data
        .get("targetId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        Some(id) => id,
        None => return,
    };
    let offer = match data.get("offer") {
        Some(o) => o.clone(),
        None => return,
    };
    let channel_id_opt = data
        .get("channelId")
        .and_then(|v| v.as_str())
        .map(String::from);

    if !scoped_call_p2p_consent(&state, &socket, Some(&target_id), &data).await {
        warn!("[sio] call-offer consent denied: socket {} ({}) -> {}", socket.id, my_stable_id, target_id);
        return;
    }
    let _ = io
        .to(target_id)
        .emit(
            "call-offer",
            &json!({
                "offer":     offer,
                "senderId":  my_stable_id,
                "username":  my_username,
                "channelId": channel_id_opt
            }),
        )
        .await;
}

#[allow(dead_code)]
async fn on_start_screen_share(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let sender_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    // SEC-4: scope to users with a call relationship with the sender — the
    // old global broadcast leaked who is sharing to every connected user.
    let Some((username, audience)) = scoped_screen_share_audience(&socket, &state, &data).await else {
        let _ = socket.emit("screen-share-error", &json!({"requestId": data["requestId"], "channelId": data["channelId"], "error": "Screen share call access denied"}));
        return;
    };
    let Some(identity) = resolve_identity(&socket, &state).await else {
        let _ = socket.emit("screen-share-error", &json!({"requestId": data["requestId"], "channelId": data["channelId"], "error": "Screen share call access denied"}));
        return;
    };
    // Q20: a server-muted member sends nothing in a voice room, including a
    // browser-to-browser share; nor does somebody who only listens there. Stopping an earlier share stays allowed.
    if let Some(error) = voice_share_refusal(&state, identity.user_id, &socket.id.to_string(), &data).await {
        let _ = socket.emit("screen-share-error", &json!({"requestId": data["requestId"], "channelId": data["channelId"], "error": error}));
        return;
    }

    let targets: Vec<Value> = audience
        .iter()
        .map(|(stable_id, name)| {
            json!({
                "userId": stable_id,
                "username": name,
            })
        })
        .collect();

    let _ = socket.emit("screen-share-targets", &json!({ "targets": targets, "channelId": data["channelId"], "requestId": data["requestId"] }));

    let mut rooms: Vec<String> = audience.iter().map(|(id, _)| id.clone()).collect();
    rooms.push(sender_id.clone());
    let _ = io
        .to(rooms)
        .emit(
            "screen-share-started",
            &json!({
                "senderId": sender_id,
                "userId": sender_id,
                "username": username,
                "channelId": data["channelId"],
                "requestId": data["requestId"],
            }),
        )
        .await;
}

#[allow(dead_code)]
async fn on_stop_screen_share(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let sender_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let Some((_, audience)) = scoped_screen_share_audience(&socket, &state, &data).await else { return; };

    let mut rooms: Vec<String> = audience.iter().map(|(id, _)| id.clone()).collect();
    rooms.push(sender_id.clone());
    let _ = io
        .to(rooms)
        .emit(
            "screen-share-stopped",
            &json!({
                "senderId": sender_id,
                "userId": sender_id,
                "channelId": data["channelId"],
                "requestId": data["requestId"],
            }),
        )
        .await;
}

/// Why this device may not send a browser-to-browser share into the Voice room
/// `data` names, if it may not: the same people the relay and LiveKit give
/// nothing to send (muted by staff, timed out, only listening here), or a rule
/// that cannot be read. Channel-less (direct-call) signaling is not channel
/// moderation; a failed channel lookup is already refused by signaling consent.
async fn voice_share_refusal(state: &SioState, user_id: i64, socket_id: &str, data: &Value) -> Option<&'static str> {
    let channel_id = data.get("channelId").and_then(Value::as_str).filter(|id| !id.is_empty())?;
    match state.app.wdb.get_channel(channel_id).await {
        Ok(Some(channel)) if channel.channel_kind == wabidb::domain::ChannelKind::Voice => {}
        _ => return None,
    }
    if !matches!(state.app.wdb.is_user_muted(channel_id, user_id as u64).await, Ok(false)) {
        return Some("You are muted in this voice room, so you cannot share your screen here");
    }
    if !matches!(voice_timeout(state, channel_id, user_id).await, Ok(None)) {
        return Some("You are timed out in this voice room, so you cannot share your screen here");
    }
    let listens = crate::api::voice_policy::admission_for(&state.app.config.data_dir, channel_id, user_id, socket_id)
        .is_none_or(|admission| admission.policy_listening_only)
        || state.voice_channels.read().await.get(channel_id)
            .is_none_or(|members| !members.iter().any(|p| p.socket_id == socket_id && !p.is_listening_only));
    listens.then_some("You can only listen in this voice room, so you cannot share your screen here")
}

/// Whether staff deafened this account in the Voice room `data` names (or that
/// cannot be read). As on the relay and LiveKit, nothing from the room reaches
/// it then, so no new browser-to-browser share is set up towards it.
async fn voice_share_receiver_deafened(state: &SioState, stable_id: &str, data: &Value) -> bool {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str).filter(|id| !id.is_empty()) else { return false; };
    match state.app.wdb.get_channel(channel_id).await {
        Ok(Some(channel)) if channel.channel_kind == wabidb::domain::ChannelKind::Voice => {}
        _ => return false,
    }
    match stable_id.strip_prefix("user-").and_then(|id| id.parse::<u64>().ok()) {
        Some(user_id) => !matches!(state.app.wdb.is_user_deafened(channel_id, user_id).await, Ok(false)),
        None => true,
    }
}

async fn scoped_screen_share_audience(socket: &SocketRef, state: &SioState, data: &Value) -> Option<(String, Vec<(String, String)>)> {
    let direct_target = data.get("targetUserId").and_then(Value::as_str);
    if !scoped_signaling_consent(state, socket, direct_target, data).await { return None; }
    let (username, candidates) = screen_share_audience(socket, state).await;
    let mut audience = Vec::new();
    let mut seen = HashSet::new();
    for (peer, name) in candidates {
        if direct_target.is_some_and(|target| target != peer) || !seen.insert(peer.clone()) { continue; }
        if scoped_signaling_consent(state, socket, Some(&peer), data).await { audience.push((peer, name)); }
    }
    Some((username, audience))
}

/// Everyone sharing a voice channel, group call session, or DM call link with
/// them.
async fn screen_share_audience(
    socket: &SocketRef,
    state: &SioState,
) -> (String, Vec<(String, String)>) {
    let sender_stable = get_my_stable_id(socket, &state.app.config.jwt_secret);
    let my_socket = socket.id.to_string();
    // Snapshot + drop the connected lock BEFORE taking the roster locks —
    // never hold all three read guards across the consent scan (tokio's
    // RwLock is write-preferring; a pending writer on any of them would
    // otherwise park this task while it holds the others).
    let (username, candidates): (String, Vec<(String, String)>) = {
        let connected = state.connected_users.read().await;
        let username = connected
            .get(&my_socket)
            .map(|u| u.username.clone())
            .unwrap_or_default();
        let candidates = connected
            .values()
            .filter(|u| u.stable_id != sender_stable)
            .map(|u| (u.stable_id.clone(), u.username.clone()))
            .collect();
        (username, candidates)
    };
    let voice = state.voice_channels.read().await;
    let groups = state.group_call_sessions.read().await;
    let audience: Vec<(String, String)> = candidates
        .into_iter()
        .filter(|(stable_id, _)| {
            signaling_consent_allowed(
                &sender_stable,
                &my_socket,
                stable_id,
                &voice,
                &groups,
                None,
            )
        })
        .collect();
    (username, audience)
}

// ---------------------------------------------------------------------------
// Call recording presence (2026-08-27 round 5)
// ---------------------------------------------------------------------------

/// `call-recording-set-active` — the transparency half of call recording.
/// The local MediaRecorder runs client-side; this handler records WHO is
/// recording and tells their call audience (`call-recording-presence-changed`)
/// so REC badges are honest on every participant's screen. Guests are
/// rejected: no attested identity to attribute the recording to.
#[allow(dead_code)]
async fn on_call_recording_set_active(
    socket: SocketRef,
    data: Value,
    state: SioState,
    io: SocketIo,
    ack: AckSender,
) {
    let _turn = recording_turn(&socket.id.to_string()).await;
    let Some(identity) = resolve_identity(&socket, &state).await else {
        let _ = ack.send(&json!({"ok": false, "error": "authentication required"}));
        return;
    };
    if identity.is_guest {
        let _ = ack.send(&json!({"ok": false, "error": "guests cannot record"}));
        return;
    }
    let active = data.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
    let stable_id = format!("user-{}", identity.user_id);
    let recording_id: String = data.get("recordingId").and_then(|v| v.as_str()).unwrap_or("").chars().take(64).collect();

    if !active {
        let socket_id = socket.id.to_string();
        recording_over(&stable_id, &recording_id);
        let earlier = recording_presence_take_over(&socket_id, &stable_id, &recording_id);
        for mut entry in recording_presence_stop(&socket_id, &recording_id).into_iter().chain(earlier) {
            let told = std::mem::take(&mut entry.told);
            broadcast_recording_presence(&io, &entry, false, told).await;
        }
        let _ = ack.send(&json!({"ok": true}));
        return;
    }
    if recording_is_over(&stable_id, &recording_id) {
        let _ = ack.send(&json!({"ok": false, "error": "this recording is over"}));
        return;
    }

    let scope = data
        .get("scope")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let username = {
        let connected = state.connected_users.read().await;
        connected
            .get(&socket.id.to_string())
            .map(|u| u.username.clone())
            .unwrap_or_default()
    };

    // Derive the addressed channels from SERVER truth — a client's channel
    // claims are never trusted for addressing (a forged scope would fake REC
    // badges in arbitrary channels).
    let channel_ids: Vec<String> = match scope.as_str() {
        "direct" => Vec::new(),
        "group" => {
            let group_id = data.get("channelId").and_then(|v| v.as_str()).unwrap_or("");
            let groups = state.group_call_sessions.read().await;
            let is_member = groups
                .get(group_id)
                .map(|s| s.connected_participants.contains_socket(&stable_id, &socket.id.to_string()))
                .unwrap_or(false);
            drop(groups);
            if !is_member {
                let _ = ack.send(&json!({"ok": false, "error": "not a member of this group call"}));
                return;
            }
            vec![group_id.to_string()]
        }
        "channel" => {
            let joined: Vec<String> = {
                let voice = state.voice_channels.read().await;
                voice
                    .iter()
                    .filter(|(_, members)| {
                        members.iter().any(|p| p.socket_id == socket.id.to_string())
                    })
                    .map(|(channel_id, _)| channel_id.clone())
                    .collect()
            };
            // A stale roster slot in a room the recorder can no longer access
            // does not address that room.
            let mut channel_ids = Vec::new();
            for channel_id in joined {
                if crate::channel_access::require_access(&state.app, identity.user_id, &channel_id).await.is_ok() {
                    channel_ids.push(channel_id);
                }
            }
            channel_ids
        }
        _ => {
            let _ = ack.send(&json!({"ok": false, "error": "unknown recording scope"}));
            return;
        }
    };

    // Remembered before the people are looked up: somebody who comes in at this
    // moment is either among them, or finds this entry (`tell_who_records`).
    let socket_id = socket.id.to_string();
    let peer = data.get("peerId").and_then(|v| v.as_str())
        .map(|id| if id.starts_with("user-") { id.to_string() } else { format!("user-{id}") });
    let entry = RecordingPresenceEntry { stable_id, username, scope, channel_ids, told: RecordingTold::new(), recording_id, peer };
    let previous = recording_presence_upsert(&socket_id, entry.clone());
    // Out of a room, or disconnected, before the entry was there: what clears up
    // after that has found nothing.
    for channel_id in &entry.channel_ids {
        let here = state.voice_channels.read().await.get(channel_id).is_some_and(|members| members.iter().any(|p| p.socket_id == socket_id))
            || state.group_call_sessions.read().await.get(channel_id).is_some_and(|group| group.connected_participants.contains_socket(&entry.stable_id, &socket_id));
        if !here { recording_presence_drop_channel(&socket_id, channel_id, true); }
    }
    if !socket.connected() { end_recording_later(&io, &socket_id); }
    let audience = recording_presence_audience(&state, &entry).await;
    // A recording nobody could be told about is refused. The page takes the
    // answer as "everybody sees it now" and starts to record. Being alone in a
    // voice room or a group call is fine: whoever comes in is told then.
    let refused = match entry.scope.as_str() {
        "channel" => entry.channel_ids.is_empty(),
        "direct" => audience.values().all(BTreeSet::is_empty),
        _ => false,
    };
    if refused {
        // One announced over an earlier connection stays: the page asks again
        // when it is back in the call.
        recording_presence_remove(&socket_id);
        if let Some(mut previous) = previous {
            let told = std::mem::take(&mut previous.told);
            broadcast_recording_presence(&io, &previous, false, told).await;
        }
        let _ = ack.send(&json!({"ok": false, "error": "not in this call"}));
        return;
    }
    recording_presence_keep_told(&socket_id, audience.clone());
    let open = broadcast_recording_presence(&io, &entry, true, audience.clone()).await;
    let open = those_in_the_call(&state, &io, &entry, open).await;
    let announced = entry.clone();
    // What an earlier announcement named and this one doesn't (another room,
    // group → channel) ends for everyone who was told it started, so no stale
    // REC badge survives. The rest of them stay among those a stop will reach.
    let earlier = recording_presence_take_over(&socket_id, &entry.stable_id, &entry.recording_id);
    for mut previous in previous.into_iter().chain(earlier) {
        let mut told = std::mem::take(&mut previous.told);
        if previous.scope == entry.scope {
            told = recording_presence_keep_told(&socket_id, told);
            previous.channel_ids.retain(|id| !entry.channel_ids.contains(id));
            if previous.channel_ids.is_empty() { continue; }
        }
        broadcast_recording_presence(&io, &previous, false, told).await;
    }
    // Taken out of a room at this very moment: that said "stopped" perhaps before
    // the "started" above went out, so it is said again.
    let now = recording_presence_get(&socket_id);
    let mut lost = entry;
    if let Some(now) = &now { lost.channel_ids.retain(|id| !now.channel_ids.contains(id)); }
    if now.is_none() || !lost.channel_ids.is_empty() {
        let told = audience.into_iter().filter(|(channel, _)| channel.is_empty() || lost.channel_ids.contains(channel)).collect();
        broadcast_recording_presence(&io, &lost, false, told).await;
    }
    if now.is_none() {
        let _ = ack.send(&json!({"ok": false, "error": "not in this call"}));
        return;
    }
    // The page goes by this: a server that doesn't say it takes the sign down as
    // soon as the connection drops, and tells nobody who comes in later.
    // The rooms are those whose people see it: the page may know of one more.
    let yes = |rooms: Vec<String>| json!({"ok": true, "signLastsMs": recording_sign_outlives_connection().as_millis() as u64, "rooms": rooms});
    if open.is_empty() {
        let _ = ack.send(&yes(now.map(|now| now.channel_ids).unwrap_or_default()));
        return;
    }
    // The pages of the others say when the sign is up. The answer waits for that,
    // but not in here, where others wait for this event to be over.
    tokio::spawn(async move {
        let until = tokio::time::Instant::now() + SIGN_WAIT;
        let mut waiting = tokio::task::JoinSet::new();
        for (device, at, line) in open {
            let entry = announced.clone();
            waiting.spawn(async move {
                let seen = tokio::time::timeout_at(until, sign_is_up(&device, &entry, &at, line)).await.unwrap_or(false);
                (at.channel, seen)
            });
        }
        let mut missing = Vec::new();
        while let Some(done) = waiting.join_next().await {
            if let Ok((channel, false)) = done { missing.push(channel); }
        }
        let Some(now) = recording_presence_get(&socket_id).filter(|now| now.recording_id == announced.recording_id) else {
            let _ = ack.send(&json!({"ok": false, "error": "this recording is over"}));
            return;
        };
        let mut rooms = now.channel_ids;
        rooms.retain(|room| !missing.contains(room));
        let answer = if missing.is_empty() || !rooms.is_empty() { yes(rooms) } else { json!({"ok": false, "error": "not everybody could be told"}) };
        let _ = ack.send(&answer);
    });
}

/// How long the answer to a start waits for the pages of the others. The one who
/// records gives up after ten seconds (`SIGN_ANSWER_MS`).
const SIGN_WAIT: Duration = Duration::from_secs(4);

/// This device's page answers when it has put up a sign (`showsRecording`, said
/// when it connects). Older pages show it as well, but don't say so.
#[derive(Clone)]
struct ConfirmsSigns;

/// The sign that `recorder` records `channel`, on one device of `person`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SignAt {
    device: String,
    person: String,
    recorder: String,
    scope: String,
    channel: String,
}

impl SignAt {
    fn new(device: &SocketRef, entry: &RecordingPresenceEntry, channel_id: Option<&str>, person: &str) -> Self {
        Self {
            device: device.id.to_string(),
            person: person.to_string(),
            recorder: entry.stable_id.clone(),
            scope: entry.scope.clone(),
            channel: channel_id.unwrap_or("").to_string(),
        }
    }

    fn channel_id(&self) -> Option<&str> { (!self.channel.is_empty()).then_some(self.channel.as_str()) }
}

/// Signs whose word did not go out: too much waits in the line of the device
/// already, and the library drops what comes on top. `tell_when_there_is_room`
/// looks after them.
fn signs_untold() -> std::sync::MutexGuard<'static, HashSet<SignAt>> {
    static UNTOLD: std::sync::OnceLock<std::sync::Mutex<HashSet<SignAt>>> = std::sync::OnceLock::new();
    UNTOLD.get_or_init(Default::default).lock().expect("untold signs lock")
}

/// Signs that are up, as the page itself said.
fn signs_seen() -> std::sync::MutexGuard<'static, HashSet<SignAt>> {
    static SEEN: std::sync::OnceLock<std::sync::Mutex<HashSet<SignAt>>> = std::sync::OnceLock::new();
    SEEN.get_or_init(Default::default).lock().expect("seen signs lock")
}

fn signs_forget_device(device: &str) { signs_seen().retain(|sign| sign.device != device); }

/// What became of a word to a device.
enum Line {
    /// Not sent: there is no room.
    Full,
    /// Sent. Nothing more will be heard, or the page has said it earlier.
    Sent,
    /// Sent. The page says when the sign is up.
    Asked(AckStream<Value>),
}

/// Tell one device how it is now: is it recorded, or not. Said under the lock, so
/// the last word is right also when another device of the recorder starts or stops
/// at this moment.
fn tell_sign(device: &SocketRef, entry: &RecordingPresenceEntry, at: &SignAt) -> Line {
    const EVENT: &str = "call-recording-presence-changed";
    let mut line = Line::Sent;
    recording_presence_now(entry, &at.channel, &at.person, |active| {
        let payload = recording_presence_payload(entry, at.channel_id(), active);
        let ask = active && device.extensions.get::<ConfirmsSigns>().is_some() && !signs_seen().contains(at);
        let sent = if ask { device.emit_with_ack::<_, Value>(EVENT, &payload).map(Line::Asked) } else { device.emit(EVENT, &payload).map(|_| Line::Sent) };
        line = match sent {
            Ok(line) => line,
            Err(SendError::Socket(SocketError::InternalChannelFull)) => Line::Full,
            Err(_) => Line::Sent, // gone
        };
        if !active { signs_seen().remove(at); }
    });
    line
}

/// Until the connection of this device is over. The library leaves an open question open then.
async fn gone(device: &SocketRef) {
    while device.connected() { tokio::time::sleep(Duration::from_millis(100)).await; }
}

/// Wait until the page has put up the sign. True as well when it can't say so, or
/// when the device is gone.
async fn sign_is_up(device: &SocketRef, entry: &RecordingPresenceEntry, at: &SignAt, mut line: Line) -> bool {
    loop {
        match line {
            Line::Sent => return true,
            Line::Asked(seen) => return match tokio::select! { said = seen => said, () = gone(device) => return true } {
                Err(AckError::Timeout) => false,
                Err(AckError::Socket(_)) => true,
                _ => {
                    // Not if it was stopped meanwhile: then the page has taken it down again.
                    recording_presence_now(entry, &at.channel, &at.person, |active| if active && device.connected() { signs_seen().insert(at.clone()); });
                    true
                }
            },
            Line::Full => {
                while signs_untold().contains(at) { tokio::time::sleep(Duration::from_millis(100)).await; }
                line = tell_sign(device, entry, at);
            }
        }
    }
}

/// Tries again until the word is out or the device is gone. What it says is how
/// things are by then, not what was missed.
fn tell_when_there_is_room(device: SocketRef, entry: &RecordingPresenceEntry, at: &SignAt) {
    if !signs_untold().insert(at.clone()) { return; }
    let (entry, at) = (entry.clone(), at.clone());
    tokio::spawn(async move {
        while device.connected() {
            tokio::time::sleep(Duration::from_millis(200)).await;
            // Out of the list first: a word that finds no room from here on puts it in again.
            signs_untold().remove(&at);
            if !matches!(tell_sign(&device, &entry, &at), Line::Full) { return; }
            if !signs_untold().insert(at.clone()) { return; } // somebody else looks after it by now
        }
        signs_untold().remove(&at);
    });
}

/// Those of `open` that are in the recorded call themselves. Another device of the
/// same person, asleep in a pocket, holds nothing up.
async fn those_in_the_call(state: &SioState, io: &SocketIo, entry: &RecordingPresenceEntry, open: Vec<(SocketRef, SignAt, Line)>) -> Vec<(SocketRef, SignAt, Line)> {
    if open.is_empty() { return open; }
    let voice = state.voice_channels.read().await;
    let groups = state.group_call_sessions.read().await;
    open.into_iter().filter(|(device, at, _)| {
        if at.person == entry.stable_id { return false; }
        if entry.scope == "direct" {
            // A device that came back over a new connection has no mark: then it may be any of them.
            return in_direct_call_with(device, &entry.stable_id)
                || !io.within(at.person.clone()).sockets().iter().any(|other| in_direct_call_with(other, &entry.stable_id));
        }
        voice.get(&at.channel).is_some_and(|members| members.iter().any(|member| member.socket_id == at.device))
            || groups.get(&at.channel).is_some_and(|group| group.connected_participants.contains_socket(&at.person, &at.device))
    }).collect()
}

/// Tell somebody who has just come into a voice room or group call who is
/// recording there. Call it after they are on its roster. They count from now on
/// among the people a stop must reach.
async fn tell_who_records(io: &SocketIo, channel_id: &str, socket_id: &str, stable_id: &str) {
    let Some(target) = io.sockets().into_iter().find(|socket| socket.id.to_string() == socket_id) else { return; };
    let mut running = Vec::new();
    recording_presence_enter(channel_id, stable_id, |entry| running.push(entry.clone()));
    // They may have been away when an earlier one ended.
    recording_presence_recorders(channel_id, |recorders| {
        let _ = target.emit("call-recording-recorders", &json!({"channelId": channel_id, "recorders": recorders}));
    });
    for entry in running {
        let at = SignAt::new(&target, &entry, Some(channel_id), stable_id);
        if matches!(tell_sign(&target, &entry, &at), Line::Full) { tell_when_there_is_room(target.clone(), &entry, &at); }
    }
}

/// The page records on for a while when its connection is lost, so its sign stays
/// up a little longer than that.
fn end_recording_later(io: &SocketIo, socket_id: &str) {
    let (io, socket_id) = (io.clone(), socket_id.to_string());
    tokio::spawn(async move {
        tokio::time::sleep(recording_sign_outlives_connection()).await;
        end_lost_recording(&io, &socket_id).await;
    });
}

/// Take down the sign of a recorder whose connection is gone, unless the
/// recording was taken up over a new one meanwhile.
async fn end_lost_recording(io: &SocketIo, socket_id: &str) {
    if let Some(mut entry) = recording_presence_remove(socket_id) {
        let told = std::mem::take(&mut entry.told);
        broadcast_recording_presence(io, &entry, false, told).await;
    }
}

fn recording_presence_payload(entry: &RecordingPresenceEntry, channel_id: Option<&str>, active: bool) -> Value {
    json!({
        "active": active,
        "scope": entry.scope,
        "channelIds": channel_id.into_iter().collect::<Vec<_>>(),
        "recorder": {
            "userId": entry.stable_id,
            "username": entry.username,
        },
    })
}

/// Fan out one recording-state change, for each channel to the people `told` of
/// it and to the recorder's own devices. The recorder's own room is always in the
/// list, so this never becomes a namespace-wide emit. Gives back the devices
/// where the sign is not surely up yet.
async fn broadcast_recording_presence(
    io: &SocketIo,
    entry: &RecordingPresenceEntry,
    active: bool,
    mut told: RecordingTold,
) -> Vec<(SocketRef, SignAt, Line)> {
    let mut open = Vec::new();
    let channels: Vec<Option<&str>> = if entry.scope == "direct" { vec![None] } else { entry.channel_ids.iter().map(|id| Some(id.as_str())).collect() };
    for channel_id in channels {
        let mut rooms = told.remove(channel_id.unwrap_or("")).unwrap_or_default();
        rooms.insert(entry.stable_id.clone());
        if !active {
            // Two devices of one person record: the names on the sign are people,
            // so it comes down with the second one.
            if let Some(still) = recording_presence_elsewhere(entry, channel_id.unwrap_or("")) {
                rooms.remove(&entry.stable_id);
                rooms.retain(|room| !still.contains(room));
            }
        }
        for person in rooms {
            for device in io.within(person.clone()).sockets() {
                let at = SignAt::new(&device, entry, channel_id, &person);
                match tell_sign(&device, entry, &at) {
                    Line::Sent => {}
                    line => {
                        if matches!(line, Line::Full) { tell_when_there_is_room(device.clone(), entry, &at); }
                        open.push((device, at, line));
                    }
                }
            }
        }
    }
    open
}

/// The other people in the recorded call: everybody in each recorded channel, or
/// the other side of a direct call. Also right when the recorder's own socket is
/// already gone (disconnect cleanup), except that a direct call may have been
/// unlinked by then.
async fn recording_presence_audience(state: &SioState, entry: &RecordingPresenceEntry) -> RecordingTold {
    let mut audience = RecordingTold::new();
    if entry.scope == "direct" {
        let mut peers = dm_link_peers(&entry.stable_id);
        // There may be a second call, on another device: that one isn't recorded.
        if let Some(recorded) = &entry.peer { peers.retain(|peer| peer == recorded); }
        audience.insert(String::new(), peers.into_iter().collect());
    } else {
        let voice = state.voice_channels.read().await;
        let groups = state.group_call_sessions.read().await;
        for channel_id in &entry.channel_ids {
            let people = audience.entry(channel_id.clone()).or_default();
            if let Some(members) = voice.get(channel_id) { people.extend(members.iter().map(|member| member.stable_id.clone())); }
            if let Some(session) = groups.get(channel_id) { people.extend(session.connected_participants.iter().cloned()); }
        }
    }
    for people in audience.values_mut() { people.remove(&entry.stable_id); }
    audience
}

#[allow(dead_code)]
async fn on_webrtc_offer(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let sender_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let username = {
        let connected = state.connected_users.read().await;
        connected
            .get(&socket.id.to_string())
            .map(|u| u.username.clone())
            .unwrap_or_default()
    };

    let target_id = match data.get("targetId").and_then(|v| v.as_str()).map(String::from) {
        Some(id) => id,
        None => return,
    };
    let offer = match data.get("offer") {
        Some(offer) => offer.clone(),
        None => return,
    };

    // SEC-3: unsolicited SDP at arbitrary sockets is refused — the peers
    // must share a call relationship.
    if !scoped_signaling_consent(&state, &socket, Some(&target_id), &data).await {
        warn!(
            "[sio] webrtc-offer consent denied: socket {} ({}) -> {}",
            socket.id, sender_id, target_id
        );
        return;
    }
    let Some(identity) = resolve_identity(&socket, &state).await else {
        warn!("[sio] webrtc-offer from unauthenticated socket {}: dropped", socket.id);
        return;
    };
    // Q20: whoever may not send in a voice room may not open a peer share there.
    if let Some(reason) = voice_share_refusal(&state, identity.user_id, &socket.id.to_string(), &data).await {
        warn!("[sio] webrtc-offer refused: socket {} ({}): {}", socket.id, sender_id, reason);
        return;
    }
    let receiver = state.connected_users.read().await.get(&target_id).map(|u| u.stable_id.clone()).unwrap_or_else(|| target_id.clone());
    if voice_share_receiver_deafened(&state, &receiver, &data).await {
        warn!("[sio] webrtc-offer dropped: {} is deafened by staff in the voice room", receiver);
        return;
    }

    let _ = io
        .to(target_id)
        .emit(
            "webrtc-offer",
            &json!({
                "offer": offer,
                "senderId": sender_id,
                "channelId": data["channelId"],
                "requestId": data["requestId"],
                "username": username,
            }),
        )
        .await;
}

#[allow(dead_code)]
async fn on_webrtc_answer(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let sender_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let target_id = match data.get("targetId").and_then(|v| v.as_str()).map(String::from) {
        Some(id) => id,
        None => return,
    };
    let answer = match data.get("answer") {
        Some(answer) => answer.clone(),
        None => return,
    };

    // SEC-3: answers are only valid within an established call relationship.
    if !scoped_signaling_consent(&state, &socket, Some(&target_id), &data).await {
        warn!(
            "[sio] webrtc-answer consent denied: socket {} ({}) -> {}",
            socket.id, sender_id, target_id
        );
        return;
    }

    if voice_share_receiver_deafened(&state, &sender_id, &data).await {
        warn!("[sio] webrtc-answer refused: {} is deafened by staff in the voice room", sender_id);
        return;
    }

    let _ = io
        .to(target_id)
        .emit(
            "webrtc-answer",
            &json!({
                "answer": answer,
                "senderId": sender_id,
                "channelId": data["channelId"],
                "requestId": data["requestId"],
            }),
        )
        .await;
}

#[allow(dead_code)]
async fn on_webrtc_ice_candidate(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let sender_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let target_id = match data.get("targetId").and_then(|v| v.as_str()).map(String::from) {
        Some(id) => id,
        None => return,
    };
    let candidate = match data.get("candidate") {
        Some(candidate) => candidate.clone(),
        None => return,
    };

    // SEC-3: ICE candidates only flow within an established call relationship.
    if !scoped_signaling_consent(&state, &socket, Some(&target_id), &data).await {
        warn!(
            "[sio] webrtc-ice-candidate consent denied: socket {} ({}) -> {}",
            socket.id, sender_id, target_id
        );
        return;
    }

    let _ = io
        .to(target_id)
        .emit(
            "webrtc-ice-candidate",
            &json!({
                "candidate": candidate,
                "senderId": sender_id,
                "channelId": data["channelId"],
                "requestId": data["requestId"],
            }),
        )
        .await;
}

/// The one answer to an offer that is not passed on. It is the same for a
/// person who does not accept it, one who does not exist and one who is switched
/// off, so it says nothing about them.
const OFFER_REFUSED: &str = "Direct file offers to this account are not possible right now.";

#[allow(dead_code)]
async fn on_p2p_offer(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let username = {
        let connected = state.connected_users.read().await;
        connected
            .get(&socket.id.to_string())
            .map(|u| u.username.clone())
            .unwrap_or_default()
    };
    let text = |field: &str| data.get(field).and_then(Value::as_str).map(String::from);
    let (Some(transfer_id), Some(target_id), Some(offer)) = (text("transferId"), text("targetId"), data.get("offer").cloned()) else { return; };
    let refuse = |code: &str, error: &str| {
        let _ = socket.emit("p2p-error", &json!({ "transferId": transfer_id, "code": code, "error": error }));
    };
    let target = p2p_account_id(&target_id);
    match crate::api::file_offers::may_offer(&state.app, identity.user_id, target.unwrap_or(0)).await {
        Ok(true) if p2p_account_target(&state, target).await => {}
        Ok(_) => { refuse("recipient_not_accepting", OFFER_REFUSED); return; }
        Err(error) => {
            warn!("[sio] file offer could not be checked: {error}");
            refuse("authorization_unavailable", "File offers cannot be checked right now. Nothing was sent.");
            return;
        }
    }
    if transfer_id.len() > 128 { return; }
    state.app.file_offers.remember(identity.user_id, target.unwrap_or(0), &transfer_id);
    let file_name = text("fileName").unwrap_or_else(|| "unknown".into());
    let file_size = data.get("fileSize").and_then(|v| v.as_u64()).unwrap_or(0);

    let _ = io
        .to(target_id)
        .emit(
            "p2p-offer",
            &json!({
                "transferId": transfer_id,
                "offer": offer,
                "senderId": format!("user-{}", identity.user_id),
                "senderUsername": username,
                "fileName": file_name,
                "fileSize": file_size,
            }),
        )
        .await;
}

/// Pass on an answer or a network candidate of a transfer. It passes only for
/// an offer between these two that was passed on, and is dropped without a word
/// otherwise.
async fn relay_p2p(socket: SocketRef, data: Value, state: SioState, io: SocketIo, event: &'static str, field: &str) {
    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let text = |field: &str| data.get(field).and_then(Value::as_str).map(String::from);
    let (Some(transfer_id), Some(target_id), Some(content)) = (text("transferId"), text("targetId"), data.get(field).cloned()) else { return; };
    let Some(target) = p2p_account_id(&target_id) else { return; };
    let sender = identity.user_id;
    if !state.app.file_offers.was_offered(sender, target, &transfer_id) { return; }
    if !p2p_account_target(&state, Some(target)).await { return; }
    let mut payload = json!({ "transferId": transfer_id, "senderId": format!("user-{sender}") });
    payload[field] = content;
    let _ = io.to(target_id).emit(event, &payload).await;
}

#[allow(dead_code)]
async fn on_p2p_answer(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    relay_p2p(socket, data, state, io, "p2p-answer", "answer").await;
}

#[allow(dead_code)]
async fn on_p2p_ice_candidate(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    relay_p2p(socket, data, state, io, "p2p-ice-candidate", "candidate").await;
}

/// Transfer signaling addresses an actual recipient account. A client-supplied
/// Socket.IO room (channel, media session, arbitrary socket id) is not a peer.
fn p2p_account_id(target: &str) -> Option<i64> {
    target.strip_prefix("user-").and_then(|id| id.parse::<i64>().ok())
        .filter(|uid| *uid > 0 && target == format!("user-{uid}"))
}

async fn p2p_account_target(state: &SioState, target: Option<i64>) -> bool {
    let Some(uid) = target else { return false; };
    crate::auth_extractor::ensure_active_principal(&state.app, uid).await.is_ok()
}

// ---------------------------------------------------------------------------
// Layer factory
// ---------------------------------------------------------------------------
