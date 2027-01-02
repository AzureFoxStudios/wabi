// Breakout room backend mutations.
//
// WabiDB has no breakout table yet, so breakout session metadata is kept in a
// simple in-memory HashMap (state.breakout_rooms). The rooms themselves are
// persisted to WabiDB as ordinary voice channels so they survive reconnects;
// their isBreakout / parentChannelId / breakoutIndex metadata is ephemeral and
// rebuilt on each create. The TURN/WebRTC breakout path is intentionally out of
// scope — these handlers only mutate voice-channel + channel state.

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateBreakoutRoomsPayload {
    parent_channel_id: String,
    #[serde(default)]
    room_count: Option<u32>,
    #[serde(default)]
    auto_assign: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloseBreakoutRoomsPayload {
    parent_channel_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveUserToBreakoutPayload {
    parent_channel_id: String,
    target_user_id: String,
    to_channel_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveUserToVoiceChannelPayload {
    target_user_id: String,
    to_channel_id: String,
}

fn breakout_room_view(room: &BreakoutRoomState) -> Value {
    json!({
        "id": room.id,
        "name": room.name,
        "parentChannelId": room.parent_channel_id,
        "breakoutIndex": room.breakout_index,
        "type": "voice",
        "isBreakout": true,
    })
}

/// Open breakout rooms as an app hears of them, with how long each keeps its messages.
async fn open_breakout_views(state: &AppState, rooms: &[BreakoutRoomState]) -> Vec<Value> {
    let mut views: Vec<Value> = rooms.iter().map(breakout_room_view).collect();
    for view in &mut views {
        crate::api::channels::tell_retention(state, view).await;
    }
    views
}

async fn breakout_moderator(socket: &SocketRef, state: &SioState, parent: &str) -> Option<SocketIdentity> {
    let identity = require_call_channel(socket, state, parent,
        wabidb::domain::ChannelKind::Voice, "breakout-rooms-error", None).await?;
    if identity.is_guest || !(state.app.is_admin(identity.user_id).await
        || state.app.has_role(identity.user_id, "Moderator").await) {
        let _ = socket.emit("breakout-rooms-error", &json!({ "error": "You need at least the Moderator role to manage breakout rooms" }));
        return None;
    }
    Some(identity)
}

async fn voice_relocation_allowed(socket: &SocketRef, state: &SioState, actor: &SocketIdentity, target: &str, destination: &str, error_event: &str, peer: Option<crate::state::PeerAction>) -> bool {
    let Some(target_uid) = target.strip_prefix("user-").and_then(|id| id.parse::<i64>().ok())
        .filter(|uid| *uid > 0 && target == format!("user-{uid}")) else { return false; };
    let self_move = target_uid == actor.user_id;
    let can_moderate = !actor.is_guest && (state.app.is_admin(actor.user_id).await
        || state.app.has_role(actor.user_id, "Moderator").await);
    let source_channels: Vec<_> = state.voice_channels.read().await.iter()
        .filter(|(_, members)| members.iter().any(|member| member.stable_id == target && !member.is_listening_only))
        .map(|(id, _)| id.clone()).collect();
    let mut allowed = (self_move || can_moderate)
        && crate::auth_extractor::ensure_active_principal(&state.app, target_uid).await.is_ok()
        && can_access_channel(state, target_uid, destination).await;
    // A relocation takes the target off its room like a kick, so it reaches
    // only a member of lower rank (or, with `peer`, a different admin while
    // the owner's staff_peer_actions switch is on).
    if allowed && !self_move && !voice_moderator_outranks(state, actor.user_id, target_uid, peer).await {
        allowed = false;
    }
    if allowed && !self_move {
        for source in source_channels {
            if !can_access_channel(state, actor.user_id, &source).await { allowed = false; break; }
        }
    }
    if !allowed {
        let _ = socket.emit(error_event, &json!({ "error": "Voice relocation requires current channel access and permission to move this member of lower rank" }));
    }
    allowed
}

/// What a moved person takes on from the destination, read the same way
/// `voice-channel-join` reads it. A move by staff reads it too: without it, an
/// app that never joins the room itself would speak in a listen-only room.
struct RoomEntry {
    user_id: i64,
    /// Moved by staff: the user limit does not apply, and a listener is
    /// not turned into a speaker.
    by_staff: bool,
    user_limit: Option<u32>,
    policy_listen_only: bool,
    muted_on_entry: bool,
    server_muted: bool,
    server_deafened: bool,
}

impl RoomEntry {
    /// Put `p` under the destination's rules, keeping what the person chose for
    /// themselves. Returns their own state for the destination.
    fn admit(&self, p: &mut VoiceParticipant, own: crate::api::voice_self_state::SelfVoiceState) -> crate::api::voice_self_state::SelfVoiceState {
        // Somebody who chose to listen in the background keeps doing that.
        let chose_to_listen = p.is_listening_only;
        if self.policy_listen_only {
            p.transmit_mode = "listening".into();
        } else if !chose_to_listen && (!self.by_staff || p.transmit_mode == "listening") {
            p.transmit_mode = "primary".into();
        }
        p.is_listening_only = chose_to_listen || self.policy_listen_only;
        // A card is signed for one room. That its app can lock holds here too, so the room stays locked when they come.
        p.lock = can_lock(&p.lock);
        let own = own.entering(self.muted_on_entry);
        p.is_muted = self.server_muted || own.muted;
        p.is_deafened = self.server_deafened || own.deafened;
        own
    }

    /// The moved device holds the destination's admission, not the source's.
    fn record(&self, data_dir: &str, from: &str, to: &str, p: &VoiceParticipant, own: crate::api::voice_self_state::SelfVoiceState) {
        crate::api::voice_policy::remove_admission(data_dir, from, &p.socket_id);
        crate::api::voice_self_state::remove(from, &p.socket_id);
        crate::api::voice_policy::record_admission(data_dir, to, crate::api::voice_policy::VoiceAdmission {
            user_id: self.user_id,
            channel_id: to.to_string(),
            socket_id: p.socket_id.clone(),
            listening_only: p.is_listening_only,
            policy_listening_only: self.policy_listen_only,
            muted_on_entry: self.muted_on_entry,
            server_muted: self.server_muted,
            server_deafened: self.server_deafened,
        });
        crate::api::voice_self_state::set(to, &p.socket_id, own);
    }
}

/// The destination's rules for `target`, moved by `actor`, or why there is no
/// entry: they cannot be read, or the person is timed out.
async fn room_entry(state: &SioState, actor: &SocketIdentity, target: &str, destination: &str) -> Result<RoomEntry, String> {
    let user_id = target.strip_prefix("user-").and_then(|id| id.parse::<i64>().ok()).filter(|id| *id > 0)
        .ok_or("Channel restrictions could not be checked")?;
    let by_staff = user_id != actor.user_id;
    let is_guest = if by_staff {
        !matches!(state.app.wdb.get_user(user_id as u64).await, Ok(Some(user)) if !user.password_hash.is_empty())
    } else { actor.is_guest };
    let policy = crate::api::voice_policy::get(&state.app.config.data_dir, destination)
        .map_err(|_| "Channel voice policy unavailable")?;
    match voice_timeout(state, destination, user_id).await {
        Ok(None) => {}
        Ok(Some(timeout)) if !by_staff => return Err(timeout.voice_text()),
        Ok(Some(_)) => return Err("This person is timed out and cannot be in a voice room".into()),
        Err(()) => return Err("Channel restrictions could not be checked".into()),
    }
    let (Ok(server_muted), Ok(server_deafened)) = (
        state.app.wdb.is_user_muted(destination, user_id as u64).await,
        state.app.wdb.is_user_deafened(destination, user_id as u64).await,
    ) else { return Err("Channel moderation state unavailable".into()); };
    Ok(RoomEntry {
        user_id,
        by_staff,
        user_limit: policy.user_limit.filter(|_| !by_staff),
        policy_listen_only: crate::api::voice_policy::listens_by_policy(&state.app, &policy, user_id, is_guest).await,
        muted_on_entry: matches!(policy.entry_mode, crate::api::voice_policy::VoiceEntryMode::Muted),
        server_muted,
        server_deafened,
    })
}

/// Emit a fresh `voice-channel-state` roster for a channel to the clients
/// that can see it.
async fn emit_voice_channel_state(state: &SioState, io: &SocketIo, channel_id: &str) {
    let members: Vec<Value> = state
        .voice_channels
        .read()
        .await
        .get(channel_id)
        .map(|m| m.iter().map(voice_participant_to_view).collect())
        .unwrap_or_default();
    emit_voice_roster(io, &state.app, &[channel_id], None, "voice-channel-state", &json!({ "channelId": channel_id, "members": members })).await;
}

/// A participant relocated by `move_voice_participant`, with the channel they
/// came from. Used to notify the moved user's client so it can re-tune its
/// media session (the server only moves roster state, not media).
struct MovedParticipant {
    participant: VoiceParticipant,
    from_channel_id: String,
}

/// Move a user's primary voice presence into `to_channel_id`, removing them
/// from whatever voice channel they were in. Returns the affected channels
/// with their post-move rosters, plus the moved participant when one was found.
/// The move is admitted like a join (`entry`): a self-move is refused with the
/// destination's user limit when full, and every move takes on its rules.
async fn move_voice_participant(
    state: &SioState,
    target_user_id: &str,
    to_channel_id: &str,
    entry: &RoomEntry,
) -> Result<(Vec<(String, Vec<Value>)>, Option<MovedParticipant>), u32> {
    let mut changed: Vec<(String, Vec<Value>)> = Vec::new();
    let mut moved_info: Option<MovedParticipant> = None;
    {
        let mut voice = state.voice_channels.write().await;
        // Count stable users under the roster lock, as voice-channel-join does.
        if let Some(limit) = entry.user_limit {
            let members = voice.get(to_channel_id).map(Vec::as_slice).unwrap_or_default();
            let already_present = members.iter().any(|p| p.stable_id == target_user_id);
            let unique_count = members
                .iter()
                .map(|p| p.stable_id.as_str())
                .collect::<HashSet<_>>()
                .len();
            if !already_present && unique_count >= limit as usize {
                return Err(limit);
            }
        }
        let mut moved: Option<VoiceParticipant> = None;
        let mut source_channels: Vec<String> = Vec::new();
        for (channel_id, members) in voice.iter_mut() {
            if channel_id == to_channel_id {
                continue;
            }
            let before = members.len();
            let mut removed: Option<VoiceParticipant> = None;
            members.retain(|p| {
                if p.stable_id == target_user_id && !p.is_listening_only && removed.is_none() {
                    removed = Some(p.clone());
                    false
                } else {
                    true
                }
            });
            if members.len() != before {
                source_channels.push(channel_id.clone());
            }
            if removed.is_some() && moved.is_none() {
                moved = removed;
                moved_info = moved.clone().map(|p| MovedParticipant {
                    participant: p,
                    from_channel_id: channel_id.clone(),
                });
            }
        }
        if let Some(mut p) = moved {
            if let Some(info) = moved_info.as_mut() {
                let own = crate::api::voice_self_state::get(&info.from_channel_id, &p.socket_id).own();
                let own = entry.admit(&mut p, own);
                entry.record(&state.app.config.data_dir, &info.from_channel_id, to_channel_id, &p, own);
                info.participant = p.clone();
            }
            let members = voice.entry(to_channel_id.to_string()).or_default();
            members.retain(|m| m.socket_id != p.socket_id);
            members.push(p);
        }
        for channel_id in source_channels {
            changed.push((
                channel_id.clone(),
                voice
                    .get(&channel_id)
                    .map(|m| m.iter().map(voice_participant_to_view).collect())
                    .unwrap_or_default(),
            ));
        }
        changed.push((
            to_channel_id.to_string(),
            voice
                .get(to_channel_id)
                .map(|m| m.iter().map(voice_participant_to_view).collect())
                .unwrap_or_default(),
        ));
    }
    Ok((changed, moved_info))
}

/// Tell the moved user's client to re-tune its media session. The roster move
/// alone leaves the client's wabidb relay on the old channel's session, so
/// without this the audio never follows the user.
async fn emit_voice_self_moved(io: &SocketIo, moved: &MovedParticipant, to_channel_id: &str) {
    if let Some(target) = io.sockets().into_iter().find(|s| s.id.to_string() == moved.participant.socket_id) {
        // The roster was already moved. Revoke the old relay before asking
        // the client to retune, even when the client ignores the notification.
        target.leave(format!("wabidb-call-channel:{}", moved.from_channel_id));
        wabidb_header_cache_forget_session_socket(&format!("channel:{}", moved.from_channel_id), &moved.participant.socket_id);
    }
    withdraw_channel_recording(io, &moved.from_channel_id, &moved.participant.socket_id, false).await;
    let _ = io
        .to(moved.participant.socket_id.clone())
        .emit(
            "voice-self-moved",
            &json!({
                "fromChannelId": moved.from_channel_id,
                "toChannelId": to_channel_id,
            }),
        )
        .await;
    tell_who_records(io, to_channel_id, &moved.participant.socket_id, &moved.participant.stable_id).await;
}

/// Round-robin `member_count` members across `room_count` rooms; returns the
/// 0-based room index for each member.
fn assign_breakout_round_robin(member_count: usize, room_count: usize) -> Vec<usize> {
    if room_count == 0 {
        return Vec::new();
    }
    (0..member_count).map(|i| i % room_count).collect()
}

/// Merge in-memory breakout metadata onto serialized channel views so clients
/// can group breakout rooms under their parent (the flag is not persisted on
/// the channel record). Covers the init snapshot / reconnects; live marking
/// flows through the `breakout-rooms-created` event.
async fn merge_breakout_flags(state: &SioState, channels: &mut [Value]) {
    let by_id: HashMap<String, (String, u32)> = {
        let breakouts = state.breakout_rooms.read().await;
        let mut by_id = HashMap::new();
        for rooms in breakouts.values() {
            for room in rooms {
                by_id.insert(
                    room.id.clone(),
                    (room.parent_channel_id.clone(), room.breakout_index),
                );
            }
        }
        by_id
    };
    if by_id.is_empty() {
        return;
    }
    for ch in channels.iter_mut() {
        let Some(id) = ch.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some((parent, index)) = by_id.get(id) else {
            continue;
        };
        ch["isBreakout"] = json!(true);
        ch["parentChannelId"] = json!(parent);
        ch["breakoutIndex"] = json!(index);
    }
}

/// Create N temporary breakout voice channels under a main voice channel.
/// Payload: { parentChannelId, roomCount?, autoAssign? }
#[allow(dead_code)]
async fn on_create_breakout_rooms(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let payload = match serde_json::from_value::<CreateBreakoutRoomsPayload>(data) {
        Ok(p) => p,
        Err(e) => {
            let _ = socket.emit(
                "breakout-rooms-error",
                &json!({ "error": format!("invalid payload: {e}") }),
            );
            return;
        }
    };

    let parent_channel_id = payload.parent_channel_id;
    let room_count = payload.room_count.unwrap_or(2).clamp(2, 20);
    let Some(identity) = breakout_moderator(&socket, &state, &parent_channel_id).await else { return; };

    let parent = match state.app.wdb.get_channel(&parent_channel_id).await {
        Ok(Some(ch)) => ch,
        Ok(None) => {
            let _ = socket.emit(
                "breakout-rooms-error",
                &json!({ "parentChannelId": parent_channel_id, "error": "parent voice channel not found" }),
            );
            return;
        }
        Err(e) => {
            let _ = socket.emit(
                "breakout-rooms-error",
                &json!({ "parentChannelId": parent_channel_id, "error": format!("failed to read parent channel: {e}") }),
            );
            return;
        }
    };
    if !matches!(parent.channel_kind, wabidb::domain::ChannelKind::Voice) {
        let _ = socket.emit(
            "breakout-rooms-error",
            &json!({ "parentChannelId": parent_channel_id, "error": "parent channel is not a voice channel" }),
        );
        return;
    }

    if state.breakout_rooms.read().await.contains_key(&parent_channel_id) {
        let _ = socket.emit(
            "breakout-rooms-error",
            &json!({ "parentChannelId": parent_channel_id, "error": "breakout rooms already exist for this channel" }),
        );
        return;
    }

    let actor = identity.user_id as u64;
    let parent_members = match state.app.wdb.list_channel_members(&parent_channel_id).await {
        Ok(members) => members,
        Err(_) => { let _ = socket.emit("breakout-rooms-error", &json!({ "error": "Could not read parent room membership" })); return; }
    };

    let mut created: Vec<BreakoutRoomState> = Vec::new();
    for i in 1..=room_count {
        let name = format!("{} {}", parent.name, i);
        let channel_id =
            match state
                .app
                .wdb
                .create_voice_breakout(&name, &parent_channel_id, actor)
                .await
            {
                Ok(id) => id,
                Err(e) => {
                    warn!("[sio] create-breakout-rooms failed to create room {i}: {e}");
                    continue;
                }
            };
        created.push(BreakoutRoomState {
            id: channel_id,
            name,
            parent_channel_id: parent_channel_id.clone(),
            breakout_index: i,
            created_at_micros: now_micros(),
        });
    }

    let children: Vec<_> = created.iter().map(|room| room.id.clone()).collect();
    let mut prepared = crate::api::server_center::inherit_channel_gates(&state.app, &parent_channel_id, &children).await.is_ok();
    // Their chat is kept as long as that of the voice room, and not at all when
    // it is Live there. Before anybody is let in.
    if prepared {
        // Listed first, so a change of the voice room's rule meanwhile reaches them too.
        let kept = async {
            crate::api::retention_policy::follow(&state.app.config.data_dir, &parent_channel_id, &children)?;
            let mut label = crate::api::channels::retention_label(&state.app, &parent_channel_id).await?;
            loop {
                for room in &children {
                    crate::api::channels::keep_breakout_as(&state.app, room, &label).await?;
                }
                let now = crate::api::channels::retention_label(&state.app, &parent_channel_id).await?;
                if now == label { return Ok::<_, crate::error::AppError>(()); }
                label = now;
            }
        }.await;
        if let Err(error) = kept {
            warn!("[sio] create-breakout-rooms could not set how long chat is kept: {error}");
            prepared = false;
        }
    }
    if prepared {
        for room in &created {
            for member in &parent_members {
                // Only the owner lets an AI account into a room, one room at a time.
                if state.app.bot_registry.is_bot(member.user_id).await { continue; }
                if state.app.wdb.add_channel_member(&room.id, member.user_id, member.role).await.is_err() { prepared = false; break; }
            }
            if !prepared { break; }
        }
    }
    if !prepared {
        for room in &created {
            if state.app.wdb.delete_channel(&room.id, actor).await.is_ok() {
                crate::api::channels::forget_channel_retention(&state.app, &room.id).await;
            }
        }
        let _ = socket.emit("breakout-rooms-error", &json!({ "error": "Could not initialize breakout access; no rooms were published" }));
        return;
    }

    if created.is_empty() {
        let _ = socket.emit(
            "breakout-rooms-error",
            &json!({ "parentChannelId": parent_channel_id, "error": "failed to create any breakout rooms" }),
        );
        return;
    }

    {
        let mut sessions = state.breakout_rooms.write().await;
        sessions.insert(parent_channel_id.clone(), created.clone());
    }

    let auto_assign = payload.auto_assign;
    let rooms = open_breakout_views(&state.app, &created).await;
    let payload = json!({
        "parentChannelId": parent_channel_id,
        "rooms": &rooms,
    });
    let _ = socket.emit("breakout-rooms-created", &payload);
    // Made just now, all with the gates and people of one main room: whoever
    // sees the first sees them all. The membership gate is held here.
    let first = created[0].id.clone();
    let seen = rooms_seen(&state.app, &io, None, vec![first.clone()]).await;
    emit_breakout_rooms(&io, &seen, Some(&socket.id.to_string()), &parent_channel_id, "breakout-rooms-created", &rooms, |_| &first);

    if auto_assign {
        let primary_members: Vec<String> = state
            .voice_channels
            .read()
            .await
            .get(&parent_channel_id)
            .map(|members| {
                members
                    .iter()
                    .filter(|p| !p.is_listening_only)
                    .map(|p| p.stable_id.clone())
                    .collect()
            })
            .unwrap_or_default();
        let assignments = assign_breakout_round_robin(primary_members.len(), created.len());
        for (member, room_idx) in primary_members.iter().zip(assignments) {
            let Some(room) = created.get(room_idx) else { continue };
            if !voice_relocation_allowed(&socket, &state, &identity, member, &room.id, "breakout-rooms-error", Some(crate::state::PeerAction::VoiceModeration)).await { continue; }
            let entry = match room_entry(&state, &identity, member, &room.id).await {
                Ok(entry) => entry,
                Err(error) => { let _ = socket.emit("breakout-rooms-error", &json!({ "channelId": room.id, "error": error })); continue; }
            };
            let Ok((changed, moved)) = move_voice_participant(&state, member, &room.id, &entry).await else { continue; };
            if let Some(m) = &moved {
                emit_voice_self_moved(&io, m, &room.id).await;
            }
            for (channel_id, members) in changed {
                emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-state", &json!({ "channelId": channel_id, "members": members })).await;
            }
        }
    }
}

/// Who sees the breakouts that are about to close, made before the membership
/// gate and only for staff: anybody else is refused.
async fn seen_before_closing_breakouts(socket: &SocketRef, state: &SioState, io: &SocketIo, data: &Value) -> Option<RoomsSeen> {
    let user_id = socket.extensions.get::<SioIdentity>().filter(|handshake| !handshake.is_guest)?.user_id;
    if !state.app.is_admin(user_id).await && !state.app.has_role(user_id, "Moderator").await { return None; }
    let rooms = state.breakout_rooms.read().await.get(data.get("parentChannelId")?.as_str()?)?.iter().map(|room| room.id.clone()).collect();
    Some(rooms_seen(&state.app, io, None, rooms).await)
}

/// Close all breakouts under a voice channel and return users to main.
/// Payload: { parentChannelId }
/// The rooms that are gone: their files are closed when the membership gate and
/// the sign-in check are free (`upload_uses::close_files_of_noted_rooms`).
#[allow(dead_code)]
async fn on_close_breakout_rooms(socket: SocketRef, data: Value, state: SioState, io: SocketIo, seen: Option<RoomsSeen>) -> Option<crate::upload_uses::RoomsClosing> {
    let payload = match serde_json::from_value::<CloseBreakoutRoomsPayload>(data) {
        Ok(p) => p,
        Err(e) => {
            let _ = socket.emit(
                "breakout-rooms-error",
                &json!({ "error": format!("invalid payload: {e}") }),
            );
            return None;
        }
    };

    let parent_channel_id = payload.parent_channel_id;
    let Some(identity) = breakout_moderator(&socket, &state, &parent_channel_id).await else { return None; };

    let rooms = state.breakout_rooms.read().await.get(&parent_channel_id).cloned().unwrap_or_default();
    if rooms.is_empty() {
        let _ = socket.emit(
            "breakout-rooms-error",
            &json!({ "parentChannelId": parent_channel_id, "error": "no breakout rooms exist for this channel" }),
        );
        return None;
    }

    // Closing moves every occupant and deletes rooms a staff member created,
    // all at once: it needs to outrank each occupant and each room's creator
    // (an admin also passes a different admin while the owner's
    // staff_peer_actions switch is on; the owner still blocks).
    let mut accounts: HashSet<i64> = state.voice_channels.read().await.iter()
        .filter(|(id, _)| rooms.iter().any(|room| room.id == **id))
        .flat_map(|(_, members)| members.iter()
            .map(|member| member.stable_id.strip_prefix("user-").and_then(|id| id.parse::<i64>().ok()).unwrap_or(0)))
        .collect();
    for room in &rooms {
        match state.app.wdb.get_channel(&room.id).await {
            Ok(Some(channel)) => { accounts.insert(channel.owner_user_id as i64); }
            Ok(None) => {}
            Err(_) => {
                let _ = socket.emit("breakout-rooms-error", &json!({ "parentChannelId": parent_channel_id, "error": "Breakout rooms could not be checked" }));
                return None;
            }
        }
    }
    for uid in accounts {
        if uid > 0 && uid != identity.user_id && !state.app.outranks_or_peer(crate::state::PeerAction::VoiceModeration, identity.user_id, uid).await {
            let _ = socket.emit("breakout-rooms-error", &json!({ "parentChannelId": parent_channel_id, "error": "Only someone who outranks everyone in the breakout rooms can close them" }));
            return None;
        }
    }

    // Closing deletes the breakout rooms. Another channel that was placed under
    // one of them would be left without its parent and close to everyone, which
    // is as good as deleting it, and that is not decided here. The lock keeps
    // the tree as it was checked until the rooms are gone.
    let _tree = state.app.channel_tree_lock.lock().await;
    let strangers = match state.app.wdb.list_channels(None).await {
        Ok(channels) => channels.iter().any(|channel| {
            channel.is_active
                && channel.parent_id.as_ref().is_some_and(|parent| rooms.iter().any(|room| room.id == *parent))
                && !rooms.iter().any(|room| room.id == channel.channel_id)
        }),
        Err(_) => true,
    };
    if strangers {
        let _ = socket.emit("breakout-rooms-error", &json!({ "parentChannelId": parent_channel_id, "error": "Another channel is inside one of these breakout rooms. Move it out first, then close them" }));
        return None;
    }

    let rooms = state.breakout_rooms.write().await.remove(&parent_channel_id).unwrap_or_default();
    if rooms.is_empty() {
        let _ = socket.emit(
            "breakout-rooms-error",
            &json!({ "parentChannelId": parent_channel_id, "error": "no breakout rooms exist for this channel" }),
        );
        return None;
    }

    {
        let target_ids: HashSet<_> = state.voice_channels.read().await.iter()
            .filter(|(id, _)| rooms.iter().any(|room| room.id == **id))
            .flat_map(|(_, members)| members.iter().map(|member| member.stable_id.clone())).collect();
        // Sent back under the main room's own rules, or not at all when those
        // cannot be read.
        let mut allowed = HashMap::new();
        for target in target_ids {
            let uid = target.strip_prefix("user-").and_then(|id| id.parse::<i64>().ok()).unwrap_or(0);
            if crate::auth_extractor::ensure_active_principal(&state.app, uid).await.is_ok()
                && can_access_channel(&state, uid, &parent_channel_id).await {
                if let Ok(entry) = room_entry(&state, &identity, &target, &parent_channel_id).await { allowed.insert(target, entry); }
            }
        }
        let mut returned: Vec<(String, VoiceParticipant)> = Vec::new();
        let mut denied: Vec<(String, VoiceParticipant)> = Vec::new();
        {
            let mut voice = state.voice_channels.write().await;
            for room in &rooms {
                if let Some(members) = voice.remove(&room.id) {
                    let parent_members = voice.entry(parent_channel_id.clone()).or_default();
                    for mut p in members {
                        let Some(entry) = allowed.get(&p.stable_id) else { denied.push((room.id.clone(), p)); continue; };
                        // Somebody who only listened in here from the main room keeps their
                        // place there, with their own mute.
                        let main_place = parent_members.iter().find(|m| m.socket_id == p.socket_id);
                        if p.is_listening_only {
                            if let Some(place) = main_place {
                                crate::api::voice_policy::remove_admission(&state.app.config.data_dir, &room.id, &p.socket_id);
                                crate::api::voice_self_state::remove(&room.id, &p.socket_id);
                                returned.push((room.id.clone(), place.clone()));
                                continue;
                            }
                        }
                        let own = crate::api::voice_self_state::get(&room.id, &p.socket_id).own();
                        let own = entry.admit(&mut p, own);
                        entry.record(&state.app.config.data_dir, &room.id, &parent_channel_id, &p, own);
                        parent_members.retain(|m| m.socket_id != p.socket_id);
                        parent_members.push(p.clone());
                        returned.push((room.id.clone(), p));
                    }
                }
            }
        }
        for (from_channel_id, p) in &returned {
            emit_voice_self_moved(&io, &MovedParticipant { participant: p.clone(), from_channel_id: from_channel_id.clone() }, &parent_channel_id).await;
        }
        for (from_channel_id, participant) in denied {
            crate::api::voice_policy::remove_admission(&state.app.config.data_dir, &from_channel_id, &participant.socket_id);
            crate::api::voice_self_state::remove(&from_channel_id, &participant.socket_id);
            if let Some(target) = io.sockets().into_iter().find(|socket| socket.id.to_string() == participant.socket_id) {
                target.leave(format!("wabidb-call-channel:{from_channel_id}"));
                wabidb_header_cache_forget_session_socket(&format!("channel:{from_channel_id}"), &participant.socket_id);
                let _ = target.emit("voice-self-kicked", &json!({ "channelId": from_channel_id }));
            }
        }
    }

    // A deleted room has no audience left to check: note who sees it, and send
    // its emptied roster while the room still exists.
    let ids: Vec<String> = rooms.iter().map(|room| room.id.clone()).collect();
    let seen = match seen {
        Some(seen) => confirm_seen(seen, &state.app, &io, &ids).await,
        None => rooms_seen(&state.app, &io, None, ids).await,
    };
    for room in &rooms {
        emit_voice_channel_state(&state, &io, &room.id).await;
    }
    let actor = identity.user_id as u64;
    // Noted first, so that a stop from here on leaves no file open.
    let closing = crate::upload_uses::RoomsClosing { rooms: rooms.iter().map(|room| room.id.clone()).collect(), deleter: identity.user_id };
    state.app.pending_closings.note_rooms(&closing);
    for room in &rooms {
        if let Err(e) = state.app.wdb.delete_channel(&room.id, actor).await {
            warn!("[sio] close-breakout-rooms failed to delete {}: {e}", room.id);
            continue;
        }
        crate::api::channels::forget_channel_retention(&state.app, &room.id).await;
        state.app.session_messages.write().await.remove(&room.id);
    }

    let closed: Vec<Value> = rooms.iter().map(breakout_room_view).collect();
    let payload = json!({
        "parentChannelId": parent_channel_id,
        "rooms": &closed,
    });
    let _ = socket.emit("breakout-rooms-closed", &payload);
    emit_breakout_rooms(&io, &seen, Some(&socket.id.to_string()), &parent_channel_id, "breakout-rooms-closed", &closed, view_id);

    emit_voice_channel_state(&state, &io, &parent_channel_id).await;
    Some(closing)
}

/// Move a user from main voice to a breakout room.
/// Payload: { parentChannelId, targetUserId, toChannelId }
#[allow(dead_code)]
async fn on_move_user_to_breakout(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let payload = match serde_json::from_value::<MoveUserToBreakoutPayload>(data) {
        Ok(p) => p,
        Err(e) => {
            let _ = socket.emit(
                "breakout-rooms-error",
                &json!({ "error": format!("invalid payload: {e}") }),
            );
            return;
        }
    };

    let Some(identity) = require_call_channel(&socket, &state, &payload.parent_channel_id,
        wabidb::domain::ChannelKind::Voice, "breakout-rooms-error", None).await else { return; };

    let is_breakout = state
        .breakout_rooms
        .read()
        .await
        .get(&payload.parent_channel_id)
        .map(|rooms| rooms.iter().any(|r| r.id == payload.to_channel_id))
        .unwrap_or(false);
    if !is_breakout {
        let _ = socket.emit(
            "breakout-rooms-error",
            &json!({
                "parentChannelId": payload.parent_channel_id,
                "toChannelId": payload.to_channel_id,
                "error": "target is not a breakout room of this channel",
            }),
        );
        return;
    }

    // Admit the move into the destination as voice-channel-join does: under
    // its publication gate, which a channel-ban eviction also takes, so a ban
    // either refuses the move or removes the admission it records.
    let channel_gate = crate::channel_access::publication_gate(&state.app, &payload.to_channel_id).lock().await;
    if require_call_channel(&socket, &state, &payload.to_channel_id,
        wabidb::domain::ChannelKind::Voice, "breakout-rooms-error", None).await.is_none() { return; }
    if !voice_relocation_allowed(&socket, &state, &identity, &payload.target_user_id, &payload.to_channel_id, "breakout-rooms-error", Some(crate::state::PeerAction::VoiceModeration)).await { return; }
    let entry = match room_entry(&state, &identity, &payload.target_user_id, &payload.to_channel_id).await {
        Ok(entry) => entry,
        Err(error) => { let _ = socket.emit("breakout-rooms-error", &json!({ "channelId": payload.to_channel_id, "error": error })); return; }
    };

    let (changed, moved) =
        match move_voice_participant(&state, &payload.target_user_id, &payload.to_channel_id, &entry).await {
            Ok(result) => result,
            Err(limit) => {
                let _ = socket.emit("breakout-rooms-error", &json!({
                    "channelId": payload.to_channel_id,
                    "code": "voice_full",
                    "error": format!("Voice channel is full ({limit}/{limit})"),
                }));
                return;
            }
        };
    drop(channel_gate);

    // Report a move only when a voice presence actually moved.
    let Some(m) = &moved else {
        let _ = socket.emit("breakout-rooms-error", &json!({
            "parentChannelId": payload.parent_channel_id,
            "toChannelId": payload.to_channel_id,
            "error": "This member has no voice presence that can be moved",
        }));
        return;
    };
    emit_voice_self_moved(&io, m, &payload.to_channel_id).await;

    let _ = socket.emit(
        "breakout-user-moved",
        &json!({
            "parentChannelId": payload.parent_channel_id,
            "targetUserId": payload.target_user_id,
            "toChannelId": payload.to_channel_id,
        }),
    );

    for (channel_id, members) in changed {
        emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-state", &json!({ "channelId": channel_id, "members": members })).await;
    }
}

/// Move a user to an arbitrary voice channel (e.g. back to main or another
/// channel). Payload: { targetUserId, toChannelId }
#[allow(dead_code)]
async fn on_move_user_to_voice_channel(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let payload = match serde_json::from_value::<MoveUserToVoiceChannelPayload>(data) {
        Ok(p) => p,
        Err(e) => {
            let _ = socket.emit(
                "move-user-to-voice-channel-error",
                &json!({ "error": format!("invalid payload: {e}") }),
            );
            return;
        }
    };

    let Some(identity) = require_call_channel(&socket, &state, &payload.to_channel_id,
        wabidb::domain::ChannelKind::Voice, "move-user-to-voice-channel-error", None).await else { return; };
    // Admitted like voice-channel-join: recheck and record the destination
    // admission under its publication gate, which channel-ban eviction takes.
    let channel_gate = crate::channel_access::publication_gate(&state.app, &payload.to_channel_id).lock().await;
    if require_call_channel(&socket, &state, &payload.to_channel_id,
        wabidb::domain::ChannelKind::Voice, "move-user-to-voice-channel-error", None).await.is_none() { return; }
    if !voice_relocation_allowed(&socket, &state, &identity, &payload.target_user_id, &payload.to_channel_id, "move-user-to-voice-channel-error", Some(crate::state::PeerAction::VoiceModeration)).await { return; }
    let entry = match room_entry(&state, &identity, &payload.target_user_id, &payload.to_channel_id).await {
        Ok(entry) => entry,
        Err(error) => { let _ = socket.emit("move-user-to-voice-channel-error", &json!({ "channelId": payload.to_channel_id, "error": error })); return; }
    };

    let (changed, moved) =
        match move_voice_participant(&state, &payload.target_user_id, &payload.to_channel_id, &entry).await {
            Ok(result) => result,
            Err(limit) => {
                let _ = socket.emit("move-user-to-voice-channel-error", &json!({
                    "channelId": payload.to_channel_id,
                    "code": "voice_full",
                    "error": format!("Voice channel is full ({limit}/{limit})"),
                }));
                return;
            }
        };
    drop(channel_gate);

    // Report a move only when a voice presence actually moved.
    let Some(m) = &moved else {
        let _ = socket.emit("move-user-to-voice-channel-error", &json!({
            "channelId": payload.to_channel_id,
            "error": "This member has no voice presence that can be moved",
        }));
        return;
    };
    emit_voice_self_moved(&io, m, &payload.to_channel_id).await;

    let _ = socket.emit(
        "breakout-user-moved",
        &json!({
            "targetUserId": payload.target_user_id,
            "toChannelId": payload.to_channel_id,
        }),
    );

    for (channel_id, members) in changed {
        emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-state", &json!({ "channelId": channel_id, "members": members })).await;
    }
}

#[cfg(test)]
mod breakout_ops_tests {
    use super::*;

    #[test]
    fn round_robin_distributes_evenly() {
        assert_eq!(assign_breakout_round_robin(6, 3), vec![0, 1, 2, 0, 1, 2]);
    }

    #[test]
    fn round_robin_with_more_rooms_than_members() {
        assert_eq!(assign_breakout_round_robin(2, 4), vec![0, 1]);
    }

    #[test]
    fn round_robin_zero_rooms_yields_empty() {
        assert!(assign_breakout_round_robin(5, 0).is_empty());
    }
}
