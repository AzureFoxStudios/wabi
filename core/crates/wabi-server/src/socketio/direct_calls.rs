// WDB-compat shim: this file calls `state.app.wdb.X(...)` for
// methods the WDB doesn't have equivalents for yet
// (is_user_muted, get_channel_retention, mute_user, etc.).
// The compat WdbClient in `db/` returns no-op defaults for all
// of these. When WDB has the corresponding engine methods, this
// file can be migrated to use `state.app.wdb.X(...)` instead.
// The compat shim itself is a temporary layer and will be removed
// once the last socketio file is migrated.

// ---------------------------------------------------------------------------
// Direct-call route handshake
// ---------------------------------------------------------------------------
//
// The two clients of a 1:1 call agree whether its media goes directly between
// their devices ("p2p") or through this server's relay ("wabidb"). The caller
// offers the routes its settings permit, the answering client returns one plan,
// and either side reports when it leaves the direct route. The Authority only
// carries those words between the two accounts of a live direct call. It
// forwards this fixed vocabulary, never client JSON, and it does not choose or
// enforce the route: relay admission and P2P signalling consent are unchanged.
// The one thing it passes on unread is the card below: a text that is signed by
// the device it comes from and has no meaning here.

/// One route word of the direct-call handshake.
fn direct_call_route(value: &Value) -> Option<&'static str> {
    match value.as_str()? {
        "p2p" => Some("p2p"),
        "wabidb" => Some("wabidb"),
        _ => None,
    }
}

/// A caller's ordered offer: one or two distinct known routes. Anything else is
/// dropped, which leaves the call un-negotiated (the pre-handshake behaviour).
fn direct_call_route_offer(value: Option<&Value>) -> Option<Vec<&'static str>> {
    let list = value?.as_array()?;
    if list.is_empty() || list.len() > 2 {
        return None;
    }
    let mut routes = Vec::with_capacity(list.len());
    for item in list {
        let route = direct_call_route(item)?;
        if routes.contains(&route) {
            return None;
        }
        routes.push(route);
    }
    Some(routes)
}

/// The answering client's plan: a primary route and an optional, different
/// fallback. An invalid fallback invalidates the whole plan rather than being
/// silently narrowed, so the two sides cannot hold different plans.
fn direct_call_route_plan(data: &Value) -> Option<(&'static str, Option<&'static str>)> {
    let primary = direct_call_route(data.get("route")?)?;
    let fallback = match data.get("fallback").filter(|value| !value.is_null()) {
        Some(value) => Some(direct_call_route(value).filter(|route| *route != primary)?),
        None => None,
    };
    Some((primary, fallback))
}

/// What the device that rings, or the one that answers, says about itself, so
/// that the two can lock the call from device to device. It is meant for the
/// other app alone: nothing is read out of it here, and only its length is
/// bounded. It always stands in the ring and in the answer. `null` says that
/// this app gave none, and an app that hears nothing knows that the server is
/// the one that is older.
const LONGEST_CALL_CARD: usize = 4_096;
fn direct_call_card(data: &Value) -> Value {
    data.get("lock").filter(|card| card.as_str().is_some_and(|card| card.len() <= LONGEST_CALL_CARD)).cloned().unwrap_or(Value::Null)
}

/// The same in the call of a group, where `false` is the word of an app that can
/// lock a call, but not on this device, because it cannot keep a key.
fn group_call_card(data: &Value) -> Value {
    if data.get("lock") == Some(&Value::Bool(false)) { json!(false) } else { direct_call_card(data) }
}

/// Every device in this call can lock it, and the one that wants to come in
/// cannot: it would hear nothing, and nobody would hear it. So it stays outside
/// and is told what helps.
fn call_is_locked(call: Option<&GroupCallSession>, card: &Value) -> bool {
    !card.is_string() && call.is_some_and(|call| call.connected_participants.can_all_lock(std::time::Instant::now()))
}
fn refuse_to_locked_call(socket: &SocketRef, channel_id: &str, data: &Value) {
    let _ = socket.emit("call-error", &json!({
        "code": "call_is_locked",
        "message": "This call is encrypted (experimental), and this version of Wabi can't do that yet. Reload or update it, then join again.",
        "channelId": channel_id, "requestId": data.get("requestId"), "targetUserId": channel_id,
    }));
}

/// One side of a live direct call tells the other that it left the agreed
/// route (direct could not connect, so it moved to the relay). Without this a
/// one-sided fallback leaves the two clients on different routes in silence.
#[allow(dead_code)]
async fn on_call_route_change(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    if resolve_identity(&socket, &state).await.is_none() { return; }
    let my_stable_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let Some(target_id) = data.get("targetId").and_then(Value::as_str) else { return; };
    let Some(route) = data.get("route").and_then(direct_call_route) else { return; };
    // Only the two accounts of a live direct call may steer its route. The
    // link is keyed by stable account IDs, so a channel or socket room named
    // as the target never matches.
    if !dm_link_exists(&my_stable_id, target_id) {
        warn!("[sio] call-route-change denied: socket {} ({}) -> {}", socket.id, my_stable_id, target_id);
        return;
    }
    let _ = io
        .to(target_id.to_string())
        .emit("call-route-change", &json!({ "senderId": my_stable_id, "route": route }))
        .await;
}

#[allow(dead_code)]
async fn on_call_initiate(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let rejoining = data.get("rejoin").and_then(Value::as_bool) == Some(true);
    let group_intent = data.get("channelId").and_then(Value::as_str)
        .map(|id| advance_voice_intent(&socket, id, false));
    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    // Owner's answer, Guests question 3: a guest never rings anybody. A guest
    // may answer a call and may join a group call that is already running.
    let is_guest = identity.is_guest;
    let guest_refusal = |target: &str| {
        let _ = socket.emit("call-error", &json!({
            "code": "guest_cannot_call", "message": "Guests cannot call people",
            "channelId": data.get("channelId"), "targetUserId": target, "requestId": data.get("requestId"),
        }));
    };
    let my_stable_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let my_username = {
        let connected = state.connected_users.read().await;
        connected
            .get(&socket.id.to_string())
            .map(|u| u.username.clone())
            .unwrap_or_default()
    };
    let is_video_call = data
        .get("isVideoCall")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if let Some(channel_id) = data
        .get("channelId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        let intent = group_intent.expect("group channel intent");
        if require_call_channel(&socket, &state, &channel_id,
            wabidb::domain::ChannelKind::GroupDm, "call-error", data.get("requestId")).await.is_none() { return; }
        // A reconnect resumes an existing local intent, never a fresh invite.
        // Pin its original membership epoch: offline remove/re-add must require
        // a new user action even if the current init includes the account again.
        if rejoining {
            let revision = group_revision(&state, &channel_id).ok().map(|r| r.to_string());
            if revision.is_none() || data.get("membershipRevision").and_then(Value::as_str) != revision.as_deref() {
                let _ = socket.emit("call-error", &json!({
                    "channelId": channel_id, "requestId": data.get("requestId"),
                    "code": "membership_changed", "message": "Group membership changed while disconnected. Join the call again.",
                }));
                return;
            }
        }
        let Some(blacklist) = state.app.get_blacklist().await else {
            let _ = socket.emit("call-error", &json!({
                "channelId": channel_id, "requestId": data.get("requestId"),
                "code": "authorization_unavailable", "message": "Channel restrictions could not be checked.",
            }));
            return;
        };
        // Group call — point lookups (t_6bbbc52a): row + members index.
        let channel_opt = state
            .app
            .wdb
            .get_channel_raw(&channel_id)
            .await
            .unwrap_or_default();

        let (channel_name, channel_members) = match channel_opt {
            Some(c) => {
                let name = c
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                // A channel-banned member keeps its row but is never rung.
                let mut members: Vec<String> = Vec::new();
                for m in state
                    .app
                    .wdb
                    .list_channel_members(&channel_id)
                    .await
                    .unwrap_or_default()
                {
                    if blacklist.is_channel_banned(&channel_id, m.user_id as i64).await.is_none() {
                        members.push(format!("user-{}", m.user_id));
                    }
                }
                (name, members)
            }
            None => {
                let _ = socket.emit(
                    "call-error",
                    &json!({
                        "code": "invalid_channel",
                        "message": "Group channel not found",
                        "channelId": channel_id, "requestId": data.get("requestId"),
                        "targetUserId": channel_id
                    }),
                );
                return;
            }
        };

        if !channel_members.contains(&my_stable_id) {
            let _ = socket.emit(
                "call-error",
                &json!({
                    "code": "not_group_member",
                    "message": "You are not a member of this group",
                    "channelId": channel_id, "requestId": data.get("requestId"),
                    "targetUserId": channel_id
                }),
            );
            return;
        }

        let card = group_call_card(&data);
        let (invitees, existing_connected, with, open, is_video, ch_name, call, rang, initiator) = {
            let mut sessions = state.group_call_sessions.write().await;
            if !voice_intent_current(&socket, &channel_id, false, intent) { return; }
            if is_guest && sessions.get(&channel_id).is_none_or(|call| call.connected_participants.is_empty()) {
                drop(sessions);
                guest_refusal(&channel_id);
                return;
            }
            if call_is_locked(sessions.get(&channel_id), &card) {
                drop(sessions);
                refuse_to_locked_call(&socket, &channel_id, &data);
                return;
            }
            let session = sessions
                .entry(channel_id.clone())
                .or_insert_with(|| GroupCallSession {
                    channel_id: channel_id.clone(),
                    channel_name: channel_name.clone(),
                    initiator_stable_id: my_stable_id.clone(),
                    is_video_call,
                    has_ever_established: rejoining,
                    last_invite_sender_id: socket.id.to_string(),
                    invited_participants: HashMap::new(),
                    connected_participants: GroupCallParticipants::default(),
                });

            session.channel_name = channel_name.clone();
            if session.connected_participants.is_empty() {
                session.initiator_stable_id = my_stable_id.clone();
            }
            if !session.has_ever_established {
                session.is_video_call = is_video_call;
            }

            // Starting an already established group is also an admission.
            // Existing peers must negotiate with this newly consenting member.
            let existing_connected: Vec<String> = session.connected_participants.iter()
                .filter(|id| *id != &my_stable_id).cloned().collect();
            let rang = session.invited_participants.remove(&my_stable_id).is_some();
            session.forget_who_left(std::time::Instant::now());
            {
                session.connected_participants.join(&my_stable_id, &socket.id.to_string(), card.clone());
                // A call that drops and comes back between two minute passes
                // keeps its media room.
                state.app.media_registry.note_call_entered(&channel_id);
                if session.connected_participants.len() > 1 {
                    session.has_ever_established = true;
                }
            }

            let invitees: Vec<String> = if rejoining || is_guest { Vec::new() } else { channel_members
                    .iter()
                    .filter(|id| {
                        *id != &my_stable_id
                            && !session.connected_participants.contains(*id)
                            && !session.invited_participants.contains_key(*id)
                    })
                    .cloned()
                    .collect() };

            if !rejoining && invitees.is_empty()
                && session.connected_participants.len() == 1
                && session.invited_participants.is_empty()
            {
                sessions.remove(&channel_id);
                drop(sessions);
                let _ = socket.emit(
                    "call-error",
                    &json!({
                        "code": "no_recipients",
                        "message": "This group has no other members to call",
                        "channelId": channel_id, "requestId": data.get("requestId"),
                        "targetUserId": channel_id
                    }),
                );
                return;
            }

            let call = json!({
                "ringId": uuid::Uuid::new_v4(),
                "userId": my_stable_id,
                "username": my_username,
                "isVideoCall": session.is_video_call,
                "channelId": channel_id,
                "channelName": session.channel_name
            });
            for id in &invitees {
                session.invited_participants.insert(id.clone(), OpenRing::new(call.clone()));
            }
            if !invitees.is_empty() {
                session.last_invite_sender_id = socket.id.to_string();
            }

            (
                invitees,
                existing_connected,
                session.connected_participants.others(&socket.id.to_string()),
                session.connected_participants.open_for_their_return(std::time::Instant::now()),
                session.is_video_call,
                session.channel_name.clone(),
                call,
                rang,
                session.initiator_stable_id.clone(),
            )
        };
        if rang { stop_ringing_elsewhere(&socket, &my_stable_id, &initiator, Some(&channel_id)).await; }

        // Consent exists before capture or relay admission. A local emit (or
        // somebody else's roster notification) is not an acknowledgement.
        let _ = socket.emit("group-call-started", &json!({
            "channelId": channel_id, "requestId": data.get("requestId"),
            "established": !existing_connected.is_empty(), "with": with, "open": open,
        }));
        tell_who_records(&io, &channel_id, &socket.id.to_string(), &my_stable_id).await;
        tell_device_joined(&socket, &channel_id, &my_stable_id, &card).await;
        for participant in existing_connected {
            let _ = io.to(participant).emit("group-call-participant-joined", &json!({
                "channelId": channel_id, "channelName": ch_name,
                "userId": my_stable_id, "stableUserId": my_stable_id, "username": my_username,
                "socketId": socket.id.to_string(), "lock": card,
            })).await;
        }

        for invitee_id in invitees {
            if let Some(recipient) = crate::api::push::user_id_from_stable(&invitee_id) {
                crate::api::push::spawn_notify(
                    state.app.clone(), recipient,
                    crate::api::push::PushKind::IncomingCall { video: is_video },
                    my_username.clone(), channel_id.clone(),
                );
            }
            let _ = io.to(invitee_id).emit("call-incoming", &call).await;
        }
    } else if let Some(target_id) = data
        .get("targetUserId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        if is_guest {
            guest_refusal(&target_id);
            return;
        }
        // A presence choice (including Invisible) is never call admission.
        // The stable room can receive an invite even when roster presence is
        // hidden; an offline member simply receives no live packet and the
        // caller's bounded answer window reports no answer.
        if target_id == my_stable_id {
            let _ = socket.emit(
                "call-error",
                &json!({
                    "code": "self_call",
                    "message": "You cannot call yourself",
                    "targetUserId": target_id
                }),
            );
            return;
        }

        let target_user_id = target_id.strip_prefix("user-")
            .and_then(|id| id.parse::<u64>().ok())
            .filter(|id| *id > 0);
        let target_exists = if let Some(user_id) = target_user_id {
            state.app.wdb.get_user(user_id).await.ok().flatten().is_some_and(|user| user.is_active)
        } else { false };
        if !target_exists {
            let _ = socket.emit("call-error", &json!({
                "code": "invalid_target",
                "message": "This account is not available for calls",
                "targetUserId": target_id,
                "requestId": data.get("requestId"),
            }));
            return;
        }

        // SEC-3: a ring is not signalling consent. Only the callee's answer
        // links the pair; until then nothing but the ring reaches the callee.
        let mut call = json!({
            "ringId": uuid::Uuid::new_v4(),
            "userId": my_stable_id,
            "username": my_username,
            "isVideoCall": is_video_call,
            "lock": direct_call_card(&data)
        });
        if let Some(routes) = direct_call_route_offer(data.get("routes")) {
            call["routes"] = json!(routes);
        }
        dm_ring_remember(&my_stable_id, &target_id, call.clone());
        socket.extensions.insert(Ringing(target_id.clone()));
        // The same for a DM stored under its standard id. One stored under
        // another id is still covered by the minute pass.
        state.app.media_registry.note_call_entered(&dm_chat_id(&my_stable_id, &target_id));

        let _ = socket.emit("call-ringing", &json!({
            "targetUserId": target_id,
            "requestId": data.get("requestId"),
        }));

        if let Some(recipient) = target_user_id.map(|id| id as i64) {
            crate::api::push::spawn_notify(
                state.app.clone(), recipient,
                crate::api::push::PushKind::IncomingCall { video: is_video_call },
                my_username.clone(), my_stable_id.clone(),
            );
        }
        let _ = io.to(target_id).emit("call-incoming", &call).await;
    }
}

/// Send `init`, with every call that still rings for this account, each as
/// `call-incoming` said it. A second `call-incoming` would be wrong: an older
/// app that rings already answers it with "busy", and that ends the call.
/// `rooms` are the rooms in `init`: a group call in any other does not ring.
async fn emit_init(socket: &SocketRef, state: &SioState, stable_id: &str, rooms: &HashSet<String>, mut init: Value) {
    // All three are held until init is out: the word that a call is over, or that a room has
    // another time for its messages, comes after it. A save waits for `kept`, so no `await` after it.
    let groups = state.group_call_sessions.read().await;
    let kept = state.app.channel_auto_delete_label.read().await;
    for room in init["channels"].as_array_mut().into_iter().flatten().filter(|room| room.get("autoDeleteAfter").is_some()) {
        if let Some(label) = room["id"].as_str().and_then(|id| kept.get(id)) {
            room["autoDeleteAfter"] = crate::api::channels::retention_to_tell(label);
        }
    }
    let direct = dm_call_rings().read().expect("dm ring lock");
    let now = std::time::Instant::now();
    init["ringing"] = direct.iter()
        .filter(|((_, callee), _)| callee == stable_id)
        .filter_map(|(_, ring)| ring.call_at(now))
        .chain(groups.values()
            .filter(|session| rooms.contains(&session.channel_id))
            .filter_map(|session| session.invited_participants.get(stable_id)?.call_at(now)))
        .cloned()
        .collect();
    // Held as well: a notice given now is sent after init, which clears what came before it.
    let downtime = state.app.downtime.held();
    init["downtime"] = downtime.view();
    if let Err(e) = socket.emit("init", &init) {
        warn!("[sio] init emit failed: {}", e);
    }
    recording_presence_direct(stable_id, |entry| {
        let _ = socket.emit("call-recording-presence-changed", &recording_presence_payload(entry, None, true));
    });
}

/// Whom this device rang last.
#[derive(Clone)]
struct Ringing(String);

/// Whose call this device took. The other devices of the account are not in it.
#[derive(Clone)]
struct Answered(String);

/// Who took the call this device made. The other devices of the account are not in it.
#[derive(Clone)]
struct Called(String);

/// Whether this device is in a direct call with `peer`, or was in the last one of these two.
fn in_direct_call_with(device: &SocketRef, peer: &str) -> bool {
    device.extensions.get::<Answered>().is_some_and(|answered| answered.0 == peer)
        || device.extensions.get::<Called>().is_some_and(|called| called.0 == peer)
}

/// One device of this account took or declined the call: the account's other devices stop ringing.
/// The device that acted is left out, so its own call is never taken for a cancelled one.
async fn stop_ringing_elsewhere(socket: &SocketRef, stable_id: &str, caller_id: &str, channel_id: Option<&str>) {
    let mut stopped = json!({ "userId": caller_id });
    if let Some(channel_id) = channel_id { stopped["channelId"] = json!(channel_id); }
    let _ = socket.to(stable_id.to_string()).emit("call-cancelled", &stopped).await;
}

#[allow(dead_code)]
async fn on_call_answer(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let group_intent = data.get("channelId").and_then(Value::as_str)
        .map(|id| advance_voice_intent(&socket, id, false));
    if resolve_identity(&socket, &state).await.is_none() { return; }
    let my_stable_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let my_username = {
        let connected = state.connected_users.read().await;
        connected
            .get(&socket.id.to_string())
            .map(|u| u.username.clone())
            .unwrap_or_default()
    };
    let is_video_call = data
        .get("isVideoCall")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if let Some(channel_id) = data
        .get("channelId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        let intent = group_intent.expect("group channel intent");
        if require_call_channel(&socket, &state, &channel_id,
            wabidb::domain::ChannelKind::GroupDm, "call-error", data.get("requestId")).await.is_none() { return; }
        // Group call answer. Current membership authorizes joining an existing
        // group call even without a ringing invite (the UI offers Join call).
        let card = group_call_card(&data);
        let (existing_connected, with, open, ch_name, rang, initiator) = {
            let mut sessions = state.group_call_sessions.write().await;
            if !voice_intent_current(&socket, &channel_id, false, intent) { return; }
            if call_is_locked(sessions.get(&channel_id), &card) {
                drop(sessions);
                refuse_to_locked_call(&socket, &channel_id, &data);
                return;
            }
            let session = match sessions.get_mut(&channel_id) {
                Some(s) => s,
                None => {
                    drop(sessions);
                    let _ = socket.emit(
                        "call-error",
                        &json!({
                            "code": "caller_unavailable",
                            "message": "Group call is no longer available",
                            "channelId": channel_id, "requestId": data.get("requestId"),
                            "targetUserId": channel_id
                        }),
                    );
                    return;
                }
            };

            let rang = session.invited_participants.remove(&my_stable_id).is_some();
            {
                session.connected_participants.join(&my_stable_id, &socket.id.to_string(), card.clone());
                if session.connected_participants.len() > 1 {
                    session.has_ever_established = true;
                }
            }

            let existing: Vec<String> = session
                .connected_participants
                .iter()
                .filter(|id| *id != &my_stable_id)
                .cloned()
                .collect();
            let with = session.connected_participants.others(&socket.id.to_string());
            let open = session.connected_participants.open_for_their_return(std::time::Instant::now());
            (existing, with, open, session.channel_name.clone(), rang, session.initiator_stable_id.clone())
        };
        if rang { stop_ringing_elsewhere(&socket, &my_stable_id, &initiator, Some(&channel_id)).await; }

        let _ = socket.emit("group-call-admitted", &json!({
            "channelId": channel_id, "requestId": data.get("requestId"), "with": with, "open": open,
        }));
        tell_who_records(&io, &channel_id, &socket.id.to_string(), &my_stable_id).await;
        tell_device_joined(&socket, &channel_id, &my_stable_id, &card).await;
        for existing_id in existing_connected {
            let _ = io
                .to(existing_id)
                .emit(
                    "group-call-participant-joined",
                    &json!({
                        "channelId": channel_id,
                        "channelName": ch_name,
                        "stableUserId": my_stable_id,
                        "userId": my_stable_id,
                        "username": my_username,
                        "socketId": socket.id.to_string(),
                        "lock": card
                    }),
                )
                .await;
        }
    } else if let Some(caller_id) = data
        .get("callerId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        // DM call answer
        let is_connected = {
            let connected = state.connected_users.read().await;
            is_stable_connected(&connected, &caller_id)
        };

        // SEC-3: the callee's answer is what links the DM pair for signalling.
        // Consuming the ring and linking is one step, so a racing cancel or
        // decline either wins the ring or finds the link and removes it.
        if !is_connected || !dm_ring_accept(&caller_id, &my_stable_id) {
            let _ = socket.emit(
                "call-error",
                &json!({
                    "code": "caller_unavailable",
                    "message": "Caller disconnected before the call was answered",
                    "targetUserId": caller_id
                }),
            );
            return;
        }
        // An earlier call of these two may have been taken on another device.
        for (person, peer) in [(&my_stable_id, &caller_id), (&caller_id, &my_stable_id)] {
            for device in io.within(person.clone()).sockets() {
                if device.extensions.get::<Answered>().is_some_and(|answered| answered.0 == *peer) {
                    device.extensions.remove::<Answered>();
                }
                if device.extensions.get::<Called>().is_some_and(|called| called.0 == *peer) {
                    device.extensions.remove::<Called>();
                }
            }
        }
        socket.extensions.insert(Answered(caller_id.clone()));
        stop_ringing_elsewhere(&socket, &my_stable_id, &caller_id, None).await;
        for device in io.within(caller_id.clone()).sockets() {
            if device.extensions.get::<Ringing>().is_some_and(|ringing| ringing.0 == my_stable_id) {
                device.extensions.insert(Called(my_stable_id.clone()));
            }
            device.extensions.remove::<Ringing>();
        }

        let mut accepted = json!({
            "userId": my_stable_id,
            "username": my_username,
            "isVideoCall": is_video_call,
            "lock": direct_call_card(&data)
        });
        if let Some((route, fallback)) = direct_call_route_plan(&data) {
            accepted["route"] = json!(route);
            accepted["fallback"] = json!(fallback);
        }
        let _ = io.to(caller_id).emit("call-accepted", &accepted).await;
    }
}

#[allow(dead_code)]
async fn on_call_reject(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    if resolve_identity(&socket, &state).await.is_none() { return; }
    let my_stable_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);

    if let Some(channel_id) = data
        .get("channelId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        // Group call reject
        let (recipients, username, initiator, over) = {
            let mut sessions = state.group_call_sessions.write().await;
            let session = match sessions.get_mut(&channel_id) {
                Some(s) => s,
                None => return,
            };

            if !session.invited_participants.get(&my_stable_id).is_some_and(|ring| ring.is_meant_by(&data)) {
                return;
            }
            session.invited_participants.remove(&my_stable_id);

            let recipients: Vec<String> = session.connected_participants.iter().cloned().collect();
            let initiator = session.initiator_stable_id.clone();

            let should_cleanup = session.connected_participants.is_empty()
                || (session.connected_participants.len() == 1
                    && session.invited_participants.is_empty()
                    && !session.has_ever_established);
            if should_cleanup {
                sessions.remove(&channel_id);
            }

            (recipients, my_stable_id.clone(), initiator, should_cleanup)
        };
        // A device that is busy with another call refuses for itself; the phone in the pocket rings on,
        // unless that ended the call.
        if over || data.get("reason").and_then(Value::as_str) != Some("busy") {
            stop_ringing_elsewhere(&socket, &my_stable_id, &initiator, Some(&channel_id)).await;
        }

        let display_name = {
            let connected = state.connected_users.read().await;
            connected
                .values()
                .find(|u| u.stable_id == my_stable_id)
                .map(|u| u.username.clone())
                .unwrap_or_else(|| username.clone())
        };

        for recipient_id in recipients {
            let _ = io
                .to(recipient_id)
                .emit(
                    "group-call-invite-cleared",
                    &json!({
                        "channelId": channel_id,
                        "stableUserId": my_stable_id,
                        "username": display_name,
                        "reason": "rejected"
                    }),
                )
                .await;
        }
    } else if let Some(caller_id) = data
        .get("callerId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        // DM call reject
        // SEC-3: the call is over — drop the ring and the signaling consent link.
        let rang = dm_ring_decline(&caller_id, &my_stable_id, &data);
        let linked = dm_link_exists(&my_stable_id, &caller_id);
        // A phone that missed that another device took the call rings on. Its late "no" ends
        // nothing: only the device in the call does.
        let in_call = linked && socket.extensions.get::<Answered>().is_some_and(|answered| answered.0 == caller_id);
        // Nor does a "no" to a ring that is over.
        if !rang && (!in_call || data.get("ringId").is_some()) { return; }
        let reason = data.get("reason").and_then(Value::as_str).unwrap_or("declined");
        // These two are on a call already, and another device of the caller rang. The app
        // answers "busy" by itself, or somebody declines on a device that is not in the call:
        // only the device that rang hears it, and the call goes on.
        if rang && linked && (reason == "busy" || !in_call) {
            if reason != "busy" { stop_ringing_elsewhere(&socket, &my_stable_id, &caller_id, None).await; }
            for device in io.within(caller_id).sockets() {
                if device.extensions.get::<Ringing>().is_some_and(|ringing| ringing.0 == my_stable_id) {
                    device.extensions.remove::<Ringing>();
                    let _ = device.emit("call-rejected", &json!({ "userId": my_stable_id, "reason": reason }));
                }
            }
            return;
        }
        dm_link_forget(&my_stable_id, &caller_id);
        empty_dm_media_room(&io, &my_stable_id, &caller_id);
        if rang { stop_ringing_elsewhere(&socket, &my_stable_id, &caller_id, None).await; }
        let _ = io
            .to(caller_id)
            .emit(
                "call-rejected",
                &json!({
                    "userId": my_stable_id,
                    "reason": reason
                }),
            )
            .await;
    }
}

#[allow(dead_code)]
async fn on_call_cancel(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    if resolve_identity(&socket, &state).await.is_none() { return; }
    let my_stable_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);

    if let Some(channel_id) = data
        .get("channelId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        advance_voice_intent(&socket, &channel_id, false);
        // Group call cancel (only valid before call is established)
        let invitees_to_cancel = {
            let mut sessions = state.group_call_sessions.write().await;
            let session = match sessions.get_mut(&channel_id) {
                Some(s) => s,
                None => return,
            };

            if !session.connected_participants.contains_socket(&my_stable_id, &socket.id.to_string())
                || session.has_ever_established || session.connected_participants.len() > 1 {
                return;
            }

            let last_device = session.connected_participants.leave_socket(&socket.id.to_string())
                .is_some_and(|(_, last)| last);
            if last_device {
                let invitees: Vec<String> = session.invited_participants.keys().cloned().collect();
                sessions.remove(&channel_id);
                Some(invitees)
            } else { None }
        };
        if invitees_to_cancel.is_none() {
            tell_device_left(&io, &channel_id, &my_stable_id, &socket.id.to_string(), vec![my_stable_id.clone()], false).await;
        }

        for invitee_id in invitees_to_cancel.into_iter().flatten() {
            let _ = io
                .to(invitee_id)
                .emit(
                    "call-cancelled",
                    &json!({
                        "userId": my_stable_id,
                        "channelId": channel_id
                    }),
                )
                .await;
        }
        leave_wabidb_channel_room_if_unrostered(&io, &socket, &state, &channel_id).await;
    } else if let Some(target_id) = data
        .get("targetUserId")
        .and_then(|v| v.as_str())
        .map(String::from)
    {
        // DM call cancel
        // SEC-3: the call is over — drop the ring and the signaling consent link.
        let rang = dm_ring_forget(&my_stable_id, &target_id);
        if !rang && !dm_link_exists(&my_stable_id, &target_id) { return; }
        dm_link_forget(&my_stable_id, &target_id);
        empty_dm_media_room(&io, &my_stable_id, &target_id);
        let _ = io
            .to(target_id)
            .emit(
                "call-cancelled",
                &json!({
                    "userId": my_stable_id
                }),
            )
            .await;
    }
}

/// The call of these two is over: every device leaves its media room, not only
/// the one that ended it. The other side's would go on receiving from whoever
/// joins the room again without a call.
fn empty_dm_media_room(io: &SocketIo, one: &str, other: &str) {
    let room = format!("wabidb-call-{}", dm_media_room_key(one, other));
    for device in io.within(room.clone()).sockets() {
        device.leave(room.clone());
        info!("[sio] Socket {} left wabiDB media room {} (call over)", device.id, room);
    }
}

#[allow(dead_code)]
async fn on_call_end(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    if resolve_identity(&socket, &state).await.is_none() { return; }
    let my_stable_id = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let participant_ids: Vec<String> = data
        .get("participants")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    if !participant_ids.is_empty() {
        // SEC-3: the call is over — drop DM signaling consent with each
        // participant so no further offers/answers/ICE flow between them.
        let authorized_peers: Vec<String> = participant_ids.into_iter()
            .filter(|peer| dm_link_exists(&my_stable_id, peer)
                || dm_ring_exists(&my_stable_id, peer) || dm_ring_exists(peer, &my_stable_id))
            .collect();
        // Rings before the link: an answer racing this end either loses the
        // ring or has already linked the pair, and the link goes too.
        for peer in &authorized_peers {
            dm_ring_forget(&my_stable_id, peer);
            dm_ring_forget(peer, &my_stable_id);
            dm_link_forget(&my_stable_id, peer);
        }
        // Round 5 hot-mic fix: the DM's wabidb media room membership dies
        // with the call — room membership is the relay's only authorization,
        // so a lingering room means a still-emitting client keeps streaming
        // its mic to the "ended" call.
        for participant_id in &authorized_peers {
            empty_dm_media_room(&io, &my_stable_id, participant_id);
        }
        for participant_id in authorized_peers {
            let _ = io
                .to(participant_id)
                .emit("call-ended", &json!({ "userId": my_stable_id }))
                .await;
        }
    }
}
