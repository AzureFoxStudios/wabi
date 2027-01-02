#[allow(dead_code)]
async fn on_group_call_leave(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let my_stable_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let channel_id = match data
        .get("channelId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        Some(id) => id,
        None => return,
    };

    // A leave may overtake the access lookup of a start/answer on this
    // connection. Invalidate that pending admission before waiting on state.
    advance_voice_intent(&socket, &channel_id, false);
    if resolve_identity(&socket, &state).await.is_none() { return; }

    let (was_connected, device_left, recipients, pending_cancel) = {
        let mut sessions = state.group_call_sessions.write().await;
        let session = match sessions.get_mut(&channel_id) {
            Some(s) => s,
            None => return,
        };

        let departure = session.connected_participants.leave_socket(&socket.id.to_string());
        let was_connected = departure.as_ref().is_some_and(|(_, last)| *last);
        let was_invited = if departure.is_none() { session.invited_participants.remove(&my_stable_id).is_some() } else { false };

        if !was_invited && departure.is_none() {
            return;
        }

        let recipients: Vec<String> = session.connected_participants.iter().cloned().collect();

        let should_cleanup = session.connected_participants.is_empty()
            || (was_connected && session.connected_participants.len() == 1
                && session.invited_participants.is_empty()
                && !session.has_ever_established);

        let pending = if should_cleanup && !session.invited_participants.is_empty() {
            let inv: Vec<String> = session.invited_participants.keys().cloned().collect();
            let sender = session.last_invite_sender_id.clone();
            Some((inv, sender))
        } else {
            None
        };

        if should_cleanup {
            sessions.remove(&channel_id);
        }

        (was_connected, departure.is_some() && !was_connected, recipients, pending)
    };

    if was_connected {
        for recipient_id in &recipients {
            let _ = io
                .to(recipient_id.clone())
                .emit(
                    "group-call-participant-left",
                    &json!({
                        "channelId": channel_id,
                        "stableUserId": my_stable_id,
                        "userId": my_stable_id,
                        "socketId": socket.id.to_string()
                    }),
                )
                .await;
        }
    }

    if device_left { tell_device_left(&io, &channel_id, &my_stable_id, &socket.id.to_string(), recipients, false).await; }

    if let Some((invitees, canceller_id)) = pending_cancel {
        for invitee_id in invitees {
            let _ = io
                .to(invitee_id)
                .emit(
                    "call-cancelled",
                    &json!({
                        "userId": canceller_id,
                        "channelId": channel_id
                    }),
                )
                .await;
        }
    }

    // Round 5 hot-mic fix: leaving the group call drops the channel's wabidb
    // media room membership too — but only if no voice-roster slot remains
    // (a departing group member may legitimately keep listening to the
    // channel).
    leave_wabidb_channel_room_if_unrostered(&io, &socket, &state, &channel_id).await;
}

/// A device left a group call in which its account stays with another one. Nobody left, so the list of
/// people stays as it is. But the keys of an encrypted call belong to devices, and the next ones are not
/// for this one. `dropped`: it lost its line and may be back in a moment, and then it needs no new keys.
async fn tell_device_left(io: &SocketIo, channel_id: &str, account: &str, device: &str, recipients: Vec<String>, dropped: bool) {
    let _ = io.to(recipients).emit("group-call-device-left", &json!({
        "channelId": channel_id, "userId": account, "socketId": device, "dropped": dropped,
    })).await;
}

/// A device came into a group call, and one of the other devices of its account may be in it already. Nobody
/// new is there for that one, but it has to know the device, as everybody else does.
async fn tell_device_joined(socket: &SocketRef, channel_id: &str, account: &str, card: &Value) {
    let _ = socket.to(account.to_string()).emit("group-call-device-joined", &json!({
        "channelId": channel_id, "userId": account, "socketId": socket.id.to_string(), "lock": card,
    })).await;
}

/// Devices in one `call-keys`, and how much one may hear: a hello, a sealed key, and the beginnings of four sounds.
const MOST_CALL_KEYS: usize = 128;
const LONGEST_CALL_KEYS: usize = 8_192;

/// `call-keys {sessionId, to: {device: words, ...}, card?: 1}`: what the devices in an encrypted call say to each
/// other about its keys, each word for one device. It is signed and sealed by the app and nothing is read out
/// of it here. This only looks whether both are in the call, and says who it comes from. Who is muted or only
/// listens may send it as well: without a hello they get no keys, and would hear nobody.
async fn on_call_keys(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let Some(session_id) = data.get("sessionId").and_then(Value::as_str) else { return; };
    let Some(channel_id) = session_id.strip_prefix("channel:") else { return; };
    let Some(to) = data.get("to").and_then(Value::as_object).filter(|to| to.len() <= MOST_CALL_KEYS) else { return; };
    if !can_access_channel(&state, identity.user_id, channel_id).await { return; }
    let voice = state.voice_channels.read().await;
    let groups = state.group_call_sessions.read().await;
    let in_call = |user_id: i64, device: &str| authorize_wabidb_session_join(
        &format!("user-{user_id}"), device, session_id, Some(channel_id), &voice, &groups).is_ok();
    let me = socket.id.to_string();
    if !in_call(identity.user_id, &me) { return; }
    // In a voice room only who speaks asks for cards. So who hears them for the first time gets theirs from here, and it
    // does not have to go out over the line of the voice once more.
    let card = voice.get(channel_id).filter(|_| data["card"] == 1).and_then(|members| members.iter().find(|p| p.socket_id == me))
        .map(|p| &p.lock).filter(|card| card.is_string());
    for (device, words) in to.iter().filter(|(_, words)| json_size_hint(words) <= LONGEST_CALL_KEYS) {
        let Some(device) = device.parse().ok().and_then(|id| io.get_socket(id)) else { continue; };
        let Some(person) = device.extensions.get::<SioIdentity>().map(|person| person.user_id) else { continue; };
        if !in_call(person, &device.id.to_string()) || !can_access_channel(&state, person, channel_id).await { continue; }
        let mut said = json!({
            "sessionId": session_id, "userId": identity.user_id.to_string(), "senderSocket": me, "words": words,
        });
        if let Some(card) = card { said["lock"] = card.clone(); }
        let _ = device.emit("call-keys", &said);
    }
}

#[allow(dead_code)]
async fn on_group_call_stop_ringing(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    if resolve_identity(&socket, &state).await.is_none() { return; }
    let my_stable_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let channel_id = match data
        .get("channelId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        Some(id) => id,
        None => return,
    };
    let target_user_id = match data
        .get("targetUserId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        Some(id) => id,
        None => return,
    };

    let (recipients, socket_id) = {
        let mut sessions = state.group_call_sessions.write().await;
        let session = match sessions.get_mut(&channel_id) {
            Some(s) => s,
            None => return,
        };

        if !session.connected_participants.contains_socket(&my_stable_id, &socket.id.to_string()) {
            return;
        }
        if session.invited_participants.remove(&target_user_id).is_none() {
            return;
        }

        let recipients: Vec<String> = session.connected_participants.iter().cloned().collect();
        (recipients, socket.id.to_string())
    };

    let _ = io
        .to(target_user_id.clone())
        .emit(
            "call-cancelled",
            &json!({
                "userId": socket_id,
                "channelId": channel_id
            }),
        )
        .await;

    let display_name = {
        let connected = state.connected_users.read().await;
        connected
            .values()
            .find(|u| u.stable_id == target_user_id)
            .map(|u| u.username.clone())
            .unwrap_or_else(|| target_user_id.clone())
    };

    for recipient_id in recipients {
        let _ = io
            .to(recipient_id)
            .emit(
                "group-call-invite-cleared",
                &json!({
                    "channelId": channel_id,
                    "stableUserId": target_user_id,
                    "username": display_name,
                    "reason": "stopped"
                }),
            )
            .await;
    }
}
