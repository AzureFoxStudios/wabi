// Socket.IO real-time layer (socketioxide 0.16)
//
// Implements the wabi-protocol event surface expected by the Svelte frontend.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::{json, Value};
use socketioxide::{
    ack::AckStream,
    extract::{AckSender, Data, SocketRef, State},
    handler::ConnectHandler,
    layer::SocketIoLayer,
    AckError, SendError, SocketError, SocketIo,
};
use tokio::sync::{Mutex as TokioMutex, RwLock};
use tracing::{info, warn};
use wabidb::projections::messages::MessagePageCursor;

use crate::{adapter::PAGE_BYTES, state::AppState};

/// Global handle to the socket.io presence map. Populated once at server
/// startup by `create_socket_layer`; read by non-socket handlers such as the
/// admin dashboard stats ("online now"). Same OnceLock pattern as
/// `whiteboard_versions` in whiteboard_ops.rs.
static CONNECTED_USERS: std::sync::OnceLock<ConnectedUsers> = std::sync::OnceLock::new();

/// Publish the live presence map (called from `create_socket_layer`).
pub fn publish_connected_users(map: ConnectedUsers) {
    let _ = CONNECTED_USERS.set(map);
}

/// Read access to the live presence map, if the socket layer is up.
pub fn shared_connected_users() -> ConnectedUsers {
    CONNECTED_USERS
        .get()
        .cloned()
        .unwrap_or_else(|| Arc::new(RwLock::new(HashMap::new())))
}

/// Who is connected, as others may know it: whoever is Invisible is not among them.
pub(crate) async fn people_here(app: &AppState) -> HashSet<i64> {
    let Some(state) = live_state(app) else { return HashSet::new(); };
    let connected = state.connected_users.read().await;
    connected.values()
        .filter(|user| user.presence != UserPresence::Invisible).filter_map(|user| user.db_user_id).collect()
}

/// Count people, not transports: a member with two tabs is online once.
pub async fn connected_user_count() -> u64 {
    shared_connected_users().read().await.values()
        .map(|user| &user.stable_id).collect::<std::collections::HashSet<_>>().len() as u64
}

/// Remove an account from a channel's realtime room immediately after a
/// persisted channel ban. Future joins still go through require_access.
///
/// The person is told about the room, and about its breakouts only as far as
/// they could open them until now. The ban is already saved, so that is worked
/// out along the way, leaving the new ban out.
pub async fn evict_channel_user(io: &SocketIo, state: &AppState, channel_id: &str, user_id: i64) {
    evict_account(io, state, channel_id, user_id, None).await;
}

/// `evict_channel_user` after a role change: told only about rooms that are
/// seen in `before`. Leaving and cleaning up is the same for every room.
pub async fn evict_channel_user_seen(io: &SocketIo, state: &AppState, channel_id: &str, user_id: i64, before: &RoomsSeen) {
    evict_account(io, state, channel_id, user_id, Some(before)).await;
}

async fn evict_account(io: &SocketIo, state: &AppState, channel_id: &str, user_id: i64, before: Option<&RoomsSeen>) {
    let mut unsure = false;
    // Whether a room was open until now; `under` is the room it was reached
    // through, and whether that one was.
    let was_open = async |room: &str, under: Option<(&str, bool)>, unsure: &mut bool| {
        let answer = match (before, under) {
            (Some(before), _) => return before.tell_lost(user_id, room),
            (None, Some((_, false))) => return false,
            (None, Some((parent, true))) => crate::channel_access::breakout_link_was_open(state, user_id, parent, room).await,
            (None, None) => crate::channel_access::was_open_before_ban(state, user_id, room).await,
        };
        answer.unwrap_or_else(|error| {
            warn!("[sio] rooms of user {user_id} unreadable; it is asked to refresh: {error}");
            *unsure = true;
            false
        })
    };
    let root_was_open = was_open(channel_id, None, &mut unsure).await;
    let mut had = HashSet::from([(user_id, channel_id.to_string())]);
    if !root_was_open { had.clear(); }
    evict_channel_user_rooms(io, state, channel_id, user_id, root_was_open).await;
    // Existing breakouts inherit a Voice parent's policy (channel_role_allows),
    // so a parent ban must also revoke their receive rooms. Fail closed for
    // this account when the children cannot be listed. Voice parents can form
    // a cycle (channel_role_allows refuses it), so each room is evicted once.
    let channels = match state.wdb.list_channels(None).await {
        Ok(channels) => channels,
        Err(_) => {
            for device in io.sockets() {
                if device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id) {
                    let _ = device.emit("auth-revoked", &json!({ "reason": "Channel policy enforcement unavailable" }));
                    cut_off(device);
                }
            }
            return;
        }
    };
    let mut evicted = HashSet::from([channel_id.to_string()]);
    let mut pending = vec![(channel_id.to_string(), root_was_open)];
    while let Some((parent, parent_was_open)) = pending.pop() {
        for child in channels.iter().filter(|child|
            child.channel_kind == wabidb::domain::ChannelKind::Voice
                && child.parent_id.as_deref() == Some(parent.as_str())) {
            if evicted.contains(&child.channel_id) {
                continue;
            }
            if !matches!(crate::channel_access::channel_role_allows(state, user_id, &child.channel_id).await, Ok(true)) {
                evicted.insert(child.channel_id.clone());
                let child_was_open = was_open(&child.channel_id, Some((&parent, parent_was_open)), &mut unsure).await;
                if child_was_open { had.insert((user_id, child.channel_id.clone())); }
                evict_channel_user_rooms(io, state, &child.channel_id, user_id, child_was_open).await;
                pending.push((child.channel_id.clone(), child_was_open));
            }
        }
    }
    if unsure {
        for device in io.sockets() {
            if device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id) { emit_bare_refresh(&device); }
        }
    }
    announce_hidden_after_loss(state, evicted.into_iter().collect(), Some(user_id), had);
}

/// A room became a human space: an AI account's devices leave it. The people
/// in it, and a game they play, are not touched. It is told only when it saw
/// the room; `None` when the caller tells every account to refresh.
pub async fn evict_ai_account(io: &SocketIo, state: &AppState, channel_id: &str, bot: i64, before: Option<&RoomsSeen>) {
    if !io.sockets().iter().any(|device| device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == bot)) { return; }
    close_channel_for_user(io, state, channel_id, bot, false, before.is_some_and(|before| before.tell_lost(bot, channel_id))).await;
}

/// Everything this person still receives and may no longer open: a former
/// admin was let into rooms without joining them. Rooms that stay in the room
/// list are not announced as lost; the person can join them.
async fn leave_rooms_without_access(io: &SocketIo, state: &AppState, user_id: i64) {
    let mut rooms: HashSet<String> = HashSet::new();
    for device in io.sockets() {
        if !device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id) { continue; }
        for room in device.rooms() {
            rooms.insert(match room.strip_prefix("wb:") {
                Some(board) => board_to_channel_id(board).to_string(),
                None => room.strip_prefix("wabidb-call-channel:").or(room.strip_prefix("game:")).unwrap_or(&room).to_string(),
            });
        }
    }
    let roster = state.voice_channels.read().expect("voice roster handle lock poisoned").clone()
        .and_then(|voice| voice.downcast_ref::<VoiceChannels>().cloned());
    if let Some(roster) = roster {
        let stable = format!("user-{user_id}");
        rooms.extend(roster.read().await.iter().filter(|(_, people)| people.iter().any(|p| p.stable_id == stable)).map(|(id, _)| id.clone()));
    }
    for room in rooms {
        // Not every live room is a channel: `user-…` and the device's own are not.
        if matches!(state.wdb.get_channel(&room).await, Ok(None)) { continue; }
        if crate::channel_access::require_access(state, user_id, &room).await.is_err() {
            close_channel_for_user(io, state, &room, user_id, false, false).await;
        }
    }
}

/// Remove an account's sockets from one channel's realtime rooms. The devices
/// are told only when the person could see the room (`announce`).
async fn evict_channel_user_rooms(io: &SocketIo, state: &AppState, channel_id: &str, user_id: i64, announce: bool) {
    close_channel_for_user(io, state, channel_id, user_id, true, announce).await;
}

/// `evict_channel_user_rooms`; `end_games` is false when nobody was thrown out,
/// as when the person deleted a DM themself: the others play on.
async fn close_channel_for_user(io: &SocketIo, state: &AppState, channel_id: &str, user_id: i64, end_games: bool, announce: bool) {
    // Some automatic bans hold only a membership reader. Order their completed
    // eviction against receive admission/publication for this channel; those
    // operations recheck access after acquiring this same gate.
    let channel = crate::channel_access::publication_gate(state, channel_id).lock().await;
    let media_room = format!("wabidb-call-channel:{channel_id}");
    let game_room = format!("game:{channel_id}");
    for device in io.sockets() {
        if device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id) {
            let _ = device.leave(channel_id.to_string());
            let _ = device.leave(media_room.clone());
            let _ = device.leave(game_room.clone());
            crate::api::voice_policy::remove_admission(&state.config.data_dir, channel_id, &device.id.to_string());
            crate::api::voice_self_state::remove(channel_id, &device.id.to_string());
            evict_channel_whiteboards(&device, channel_id);
            if end_games { evict_channel_games(state, channel_id); }
            if announce { let _ = device.emit("channel-access-revoked", &json!({ "channelId": channel_id })); }
        }
    }
    // A banned account leaves a group call in progress as group removal does:
    // the remaining participants drop it as a peer and later joiners are not
    // announced to it.
    let stable = format!("user-{user_id}");
    let sessions = state.group_call_sessions.read().expect("group call handle lock poisoned").clone()
        .and_then(|sessions| sessions.downcast_ref::<GroupCallSessions>().cloned());
    let departure = match &sessions {
        Some(sessions) => {
            let mut groups = sessions.write().await;
            groups.get(channel_id)
                .is_some_and(|session| session.connected_participants.contains(&stable)
                    || session.invited_participants.contains_key(&stable))
                .then(|| remove_group_call_participant(&mut groups, channel_id, &stable))
        }
        None => None,
    };
    let voice_lefts = evict_voice_roster_slots(io, state, channel_id, |p| p.stable_id == stable).await;
    drop(channel);
    announce_voice_roster_evictions(io, state, channel_id, &voice_lefts).await;
    if let Some((remaining, cancelled)) = departure {
        let socket_ids: Vec<String> = io.sockets().into_iter()
            .filter(|device| device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id))
            .map(|device| device.id.to_string())
            .collect();
        announce_group_call_departure(io, channel_id, &stable, &socket_ids, remaining, cancelled).await;
    }
}

/// Remove only viewers who fail the newly saved role gate. Members whose role
/// still permits access keep their voice session and media room intact. Only
/// those who saw the room before the save (`before`) are told that it is gone;
/// the caller makes the unsure ones refresh.
pub async fn evict_channel_disallowed(io: &SocketIo, state: &AppState, channel_id: &str, before: &RoomsSeen) {
    // Members who are not connected lose the room too, so this does not wait
    // for the devices below. It runs on its own.
    let had = connected_guests(io).into_iter()
        .filter(|guest| before.sight(*guest, channel_id) == Sight::Seen).map(|guest| (guest, channel_id.to_string())).collect();
    announce_hidden_after_loss(state, vec![channel_id.to_string()], None, had);
    // The same save may have opened the room to people it was closed to.
    announce_room_shared_again(state, channel_id);
    let media_room = format!("wabidb-call-channel:{channel_id}");
    let game_room = format!("game:{channel_id}");
    let mut denied: HashSet<String> = HashSet::new();
    let mut answers: HashMap<i64, (bool, bool)> = HashMap::new();
    for device in io.sockets() {
        let Some(user_id) = device.extensions.get::<SioIdentity>().map(|identity| identity.user_id) else { continue; };
        // Asked once for each person, not for each device.
        let (allows, tell) = match answers.get(&user_id) {
            Some(answer) => *answer,
            None => {
                let allows = matches!(crate::channel_access::channel_role_allows(state, user_id, channel_id).await, Ok(true));
                let answer = (allows, !allows && before.tell_lost(user_id, channel_id));
                answers.insert(user_id, answer);
                answer
            }
        };
        if allows { continue; }
        let _ = device.leave(channel_id.to_string());
        let _ = device.leave(media_room.clone());
        let _ = device.leave(game_room.clone());
            crate::api::voice_policy::remove_admission(&state.config.data_dir, channel_id, &device.id.to_string());
            crate::api::voice_self_state::remove(channel_id, &device.id.to_string());
        evict_channel_whiteboards(&device, channel_id);
            evict_channel_games(state, channel_id);
        denied.insert(device.id.to_string());
        if tell {
            let _ = device.emit("channel-access-revoked", &json!({ "channelId": channel_id }));
        }
    }
    if denied.is_empty() { return; }
    let voice_lefts = evict_voice_roster_slots(io, state, channel_id, |p| denied.contains(&p.socket_id)).await;
    announce_voice_roster_evictions(io, state, channel_id, &voice_lefts).await;
}

/// Take matching participants out of a voice room's live roster, which is what
/// screen-share, WebRTC and recording consent read. Cancels their pending voice
/// admissions and drops their relay headers as voice-channel-kick does. Callers
/// that hold the channel's publication gate take it before this roster lock.
async fn evict_voice_roster_slots(
    io: &SocketIo,
    state: &AppState,
    channel_id: &str,
    evicted: impl Fn(&VoiceParticipant) -> bool,
) -> Vec<VoiceParticipant> {
    let Some(voice) = state.voice_channels.read().expect("voice roster handle lock poisoned").clone()
        .and_then(|voice| voice.downcast_ref::<VoiceChannels>().cloned()) else { return Vec::new(); };
    let mut voice = voice.write().await;
    let Some(members) = voice.get_mut(channel_id) else { return Vec::new(); };
    let removed: Vec<VoiceParticipant> = members.iter().filter(|p| evicted(p)).cloned().collect();
    members.retain(|p| !evicted(p));
    for target in io.sockets().into_iter().filter(|s| removed.iter().any(|p| p.socket_id == s.id.to_string())) {
        advance_voice_intent(&target, channel_id, false);
        advance_voice_intent(&target, channel_id, true);
        wabidb_header_cache_forget_session_socket(&format!("channel:{channel_id}"), &target.id.to_string());
    }
    removed
}

/// Take a timed-out person out of every community voice room and breakout room,
/// on every device: the live list, the built-in relay, LiveKit, browser-to-
/// browser shares and the stored call list. DM and group calls are not touched.
/// Call it after the timeout was saved. Nobody is put back when it ends.
///
/// The caller must hold no publication gate and no roster lock. Nor the
/// retention lock: this waits for every room, and messages would wait with it.
pub async fn remove_timed_out_from_voice(state: &Arc<AppState>, user_id: i64) {
    // Joining, the relay and the LiveKit token ask about the timeout while they
    // hold their channel's gate. Once every gate was free, whoever got past
    // that question before the timeout is on the list below, and nobody else
    // gets on it.
    for gate in &state.channel_publication_gates {
        drop(gate.lock().await);
    }
    let cutoff_at_ms = chrono::Utc::now().timestamp_millis();
    // Lifted while waiting: leave them alone. Unreadable: they are refused
    // everywhere, so they go.
    let timeout = match crate::channel_access::community_timeout(state, user_id).await {
        Ok(None) => return,
        Ok(Some(timeout)) => Some(timeout),
        Err(error) => { warn!("[sio] timeout of user {user_id} could not be read: {error}"); None }
    };
    let stable = format!("user-{user_id}");
    let data_dir = &state.config.data_dir;
    let io = state.socket_io();
    let devices: Vec<SocketRef> = io.iter().flat_map(|io| io.sockets())
        .filter(|device| device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id))
        .collect();

    // All rooms in one step: a move by staff changes two rooms under this lock.
    let mut left: Vec<(String, Vec<VoiceParticipant>)> = Vec::new();
    let roster = state.voice_channels.read().expect("voice roster handle lock poisoned").clone()
        .and_then(|voice| voice.downcast_ref::<VoiceChannels>().cloned());
    if let Some(roster) = roster {
        for (channel_id, members) in roster.write().await.iter_mut() {
            let gone: Vec<VoiceParticipant> = members.iter().filter(|p| p.stable_id == stable).cloned().collect();
            if gone.is_empty() { continue; }
            members.retain(|p| p.stable_id != stable);
            left.push((channel_id.clone(), gone));
        }
    }
    // A staff mute can have taken a device off the list and left its admission.
    let mut places: HashSet<(String, String)> = crate::api::voice_policy::remove_account_admissions(data_dir, user_id).into_iter().collect();
    places.extend(left.iter().flat_map(|(channel, gone)| gone.iter().map(|p| (channel.clone(), p.socket_id.clone()))));

    for device in &devices {
        let socket_id = device.id.to_string();
        // Relay rooms the lists did not name, if they belong to a voice room.
        for room in device.rooms() {
            let Some(channel) = room.strip_prefix("wabidb-call-channel:") else { continue };
            if places.contains(&(channel.to_string(), socket_id.clone())) { continue; }
            if matches!(state.wdb.get_channel(channel).await, Ok(Some(channel)) if channel.channel_kind == wabidb::domain::ChannelKind::Voice) {
                places.insert((channel.to_string(), socket_id.clone()));
            }
        }
        for (channel, _) in places.iter().filter(|(_, socket)| *socket == socket_id) {
            advance_voice_intent(device, channel, false);
            advance_voice_intent(device, channel, true);
            device.leave(format!("wabidb-call-channel:{channel}"));
            // Without `userId`: an app from before this would say that a
            // moderator removed them.
            let _ = device.emit("voice-self-kicked", &json!({
                "channelId": channel,
                "reason": "timeout",
                "until": timeout.as_ref().and_then(|timeout| timeout.until_rfc3339()),
            }));
        }
    }
    for (channel, socket_id) in &places {
        crate::api::voice_self_state::remove(channel, socket_id);
        wabidb_header_cache_forget_session_socket(&format!("channel:{channel}"), socket_id);
    }

    crate::api::livekit_removal::timed_out(state, user_id, cutoff_at_ms).await;
    if let Err(error) = crate::api::calls::leave_voice_calls(state, user_id).await {
        warn!("[sio] user {user_id} is timed out, but the stored call list could not be updated: {error}");
    }
    let Some(io) = io else { return };
    for (channel, gone) in &left {
        announce_voice_roster_evictions(&io, state, channel, gone).await;
    }
}

/// `remove_timed_out_from_voice` on its own, for a caller that holds locks it
/// must not hold: a safety rule places a timeout under the retention lock. The
/// relay refuses the person from the moment the timeout is saved.
pub fn spawn_timed_out_removal(state: &Arc<AppState>, user_id: i64) {
    let app = state.clone();
    state.instance_operations.spawn(async move { remove_timed_out_from_voice(&app, user_id).await });
}

/// `evict_channel_user` on its own, for the same reason.
pub fn spawn_channel_eviction(state: &Arc<AppState>, channel_id: &str, user_id: i64) {
    let Some(io) = state.socket_io() else { return };
    let (app, channel_id) = (state.clone(), channel_id.to_string());
    state.instance_operations.spawn(async move { evict_channel_user(&io, &app, &channel_id, user_id).await });
}

/// Tell the others in this voice room that `target` no longer shares a screen.
/// The server is not in the path of a browser-to-browser share; their apps
/// close it. Only people who can open the room are told.
async fn stop_shares_of(io: &SocketIo, state: &AppState, channel_id: &str, target: &str) {
    let roster = state.voice_channels.read().expect("voice roster handle lock poisoned").clone()
        .and_then(|voice| voice.downcast_ref::<VoiceChannels>().cloned());
    let Some(roster) = roster else { return };
    let others: Vec<(String, i64)> = roster.read().await.get(channel_id).into_iter().flatten()
        .filter(|p| p.stable_id != target)
        .filter_map(|p| Some((p.socket_id.clone(), p.stable_id.strip_prefix("user-")?.parse().ok()?))).collect();
    let mut told = Vec::new();
    for (socket_id, user_id) in others {
        if crate::channel_access::require_access(state, user_id, channel_id).await.is_ok() { told.push(socket_id); }
    }
    let _ = emit_to_rooms_nonempty(io, told, "screen-share-stopped", &json!({
        "senderId": target, "userId": target, "channelId": channel_id,
    })).await;
}

/// End the recording a socket had announced in this room or group call: its slot
/// there is gone, so its REC badge must not outlive it.
async fn withdraw_channel_recording(io: &SocketIo, channel_id: &str, socket_id: &str, group_too: bool) {
    let Some(mut entry) = recording_presence_drop_channel(socket_id, channel_id, group_too) else { return; };
    let told = std::mem::take(&mut entry.told);
    broadcast_recording_presence(io, &entry, false, told).await;
}

/// Tell the room's viewers each evicted roster slot is gone, as disconnect does,
/// end the person's browser-to-browser shares there, and withdraw a channel
/// recording the slot announced in the room so its REC badge does not outlive
/// the eviction.
async fn announce_voice_roster_evictions(io: &SocketIo, state: &AppState, channel_id: &str, removed: &[VoiceParticipant]) {
    for participant in removed {
        emit_voice_roster(io, state, &[channel_id], None, "voice-channel-user-left", &json!({
            "channelId": channel_id,
            "userId":    participant.stable_id,
            "socketId":  participant.socket_id,
        })).await;
        withdraw_channel_recording(io, channel_id, &participant.socket_id, false).await;
    }
    let people: HashSet<&str> = removed.iter().map(|participant| participant.stable_id.as_str()).collect();
    for person in people {
        stop_shares_of(io, state, channel_id, person).await;
    }
}

/// Send a voice roster event to each device whose account can see the roster
/// of at least one of `channel_ids`. Fails closed when channel restrictions
/// cannot be read. Who is in a voice room is a list of people, so a guest gets
/// it only for a room it has joined; there it sees everybody in the call.
pub async fn emit_voice_roster(
    io: &SocketIo,
    state: &AppState,
    channel_ids: &[&str],
    skip_socket: Option<&str>,
    event: &'static str,
    payload: &Value,
) {
    emit_to_viewers(io, state, channel_ids, skip_socket, event, payload, true, |_| true).await;
}

/// `emit_voice_roster` for a staff mute or deafen, lifted or placed, of
/// `target`: a guest hears it only about itself (`staff_action_reaches`). The
/// list of people in the room, which a guest there gets, still shows it.
async fn emit_voice_staff_action(io: &SocketIo, state: &AppState, channel_id: &str, target: i64, event: &'static str, payload: &Value) {
    emit_to_viewers(io, state, &[channel_id], None, event, payload, true, |device| staff_action_reaches(device, target)).await;
}

/// Tell a room about a change to one of its messages. In a DM that somebody
/// deleted once, only the people who can see that message hear of it: an edit
/// carries its text.
async fn emit_about_message(
    io: &SocketIo, state: &SioState, channel_id: &str, message_id: &str, event: &'static str, payload: &Value,
) {
    let written = message_written(state, channel_id, message_id).await;
    emit_to_who_sees(io, &state.app, channel_id, written, event, payload).await;
}

/// When a message was written; 0 (before every delete) when that cannot be
/// told. Ask before the message is deleted.
async fn message_written(state: &SioState, channel_id: &str, message_id: &str) -> i64 {
    crate::message_content::message_time(&state.app, channel_id, message_id).await.ok().flatten().unwrap_or(0)
}

/// Tell a room about something made at `written` (microseconds): in a DM that
/// somebody deleted once, only the people for whom it is there.
pub async fn emit_to_who_sees(
    io: &SocketIo, app: &AppState, channel_id: &str, written: i64, event: &'static str, payload: &Value,
) {
    let marks = match app.conversation_hidden.marks(channel_id) {
        Ok(marks) if marks.is_empty() => {
            let _ = io.to(channel_id.to_string()).emit(event, payload).await;
            return;
        }
        Ok(marks) => marks,
        Err(error) => {
            warn!("[sio] {event} in {channel_id} not sent: {error}");
            return;
        }
    };
    let Some(blacklist) = app.get_blacklist().await else {
        warn!("[sio] {event} in {channel_id} not sent: channel restrictions could not be checked");
        return;
    };
    let Ok(members) = app.wdb.list_channel_members(channel_id).await else { return; };
    let mut rooms = Vec::new();
    for member in members {
        // A channel ban keeps the member row, as for new messages.
        if marks.get(&member.user_id).is_none_or(|mark| !mark.deleted && written >= mark.hidden_before_micros)
            && blacklist.is_channel_banned(channel_id, member.user_id as i64).await.is_none()
        {
            rooms.push(format!("user-{}", member.user_id));
        }
    }
    let _ = emit_to_rooms_nonempty(io, rooms, event, payload).await;
}

/// Emit `event` to the given rooms, and to nobody when the list is empty.
/// socketioxide treats an io-level emit with no rooms as a broadcast to every
/// socket, so a recipient list built from data (members left after ban
/// filtering, for example) must never reach `io.to(..)` empty.
pub async fn emit_to_rooms_nonempty<T: serde::Serialize + ?Sized>(
    io: &SocketIo,
    rooms: Vec<String>,
    event: &'static str,
    payload: &T,
) -> Result<(), socketioxide::BroadcastError> {
    if rooms.is_empty() {
        return Ok(());
    }
    io.to(rooms).emit(event, payload).await
}

/// Send a channel event to each device whose account can access at least one
/// of `channel_ids`, by the rule of the room list (`shown_in_room_list`):
/// ordinary rooms reach every signed-in account; a role-gated room, one the
/// account is channel-banned from, or a human space for an AI account, does
/// not. Fails closed when the check does.
pub async fn emit_to_channel_viewers(
    io: &SocketIo,
    state: &AppState,
    channel_ids: &[&str],
    skip_socket: Option<&str>,
    event: &'static str,
    payload: &Value,
) {
    emit_to_viewers(io, state, channel_ids, skip_socket, event, payload, false, |_| true).await;
}

async fn emit_to_viewers(
    io: &SocketIo,
    state: &AppState,
    channel_ids: &[&str],
    skip_socket: Option<&str>,
    event: &'static str,
    payload: &Value,
    guests_must_have_joined: bool,
    admit: impl Fn(&SocketRef) -> bool,
) {
    let Some(blacklist) = state.get_blacklist().await else { return; };
    let mut channels = Vec::with_capacity(channel_ids.len());
    for channel_id in channel_ids {
        if let Ok(Some(channel)) = state.wdb.get_channel(channel_id).await { channels.push(channel); }
    }
    let mut audience: HashMap<i64, bool> = HashMap::new();
    for device in io.sockets() {
        if skip_socket.is_some_and(|skip| device.id.to_string() == skip) || !admit(&device) { continue; }
        let Some(identity) = device.extensions.get::<SioIdentity>() else { continue; };
        let user_id = identity.user_id;
        let visible = match audience.get(&user_id) {
            Some(visible) => *visible,
            None => {
                let mut visible = false;
                let must_have_joined = guests_must_have_joined && device.extensions.get::<GuestViewer>().is_some();
                for channel in &channels {
                    if must_have_joined
                        && !matches!(crate::channel_access::is_member(state, user_id, &channel.channel_id).await, Ok(true)) {
                        continue;
                    }
                    if matches!(crate::channel_access::shown_in_room_list(state, &blacklist, user_id, channel).await, Ok(true)) {
                        visible = true;
                        break;
                    }
                }
                audience.insert(user_id, visible);
                visible
            }
        };
        if visible {
            let _ = device.emit(event, payload);
        }
    }
}


pub fn evict_server_user(io: &SocketIo, user_id: i64) {
    for device in io.sockets() {
        if device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id) {
            let _ = device.emit("auth-revoked", &json!({ "reason": "You have been banned from this server" }));
            cut_off(device);
        }
    }
}

/// End a connection. The library gives up without closing anything while the
/// socket's outgoing queue is full, and a client that does not read keeps it
/// full. Such a socket leaves every room at once, so it hears nothing new, and is
/// closed as soon as the queue has a free place. One that never reads again is
/// closed by the engine when it leaves a ping unanswered.
pub(crate) fn cut_off(socket: SocketRef) {
    if socket.clone().disconnect().is_ok() {
        return;
    }
    socket.leave_all();
    tokio::spawn(async move {
        while socket.connected() && socket.clone().disconnect().is_err() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
}

/// Revoke receive access too: an idle client must not retain private rooms
/// merely because it never sends another guarded application event. Called
/// after durable denial and its in-memory publication, outside the writer.
pub async fn disconnect_revoked_sockets(
    io: &SocketIo,
    secret: &str,
    revocations: &RwLock<crate::state::RevocationStore>,
) {
    let denied = {
        let revocations = revocations.read().await;
        io.sockets().into_iter().filter(|socket| {
            let token = socket.extensions.get::<AuthToken>();
            token.as_ref().is_none_or(|token|
                socket_token_revoked_by(&token.0, secret, &revocations))
        }).collect::<Vec<_>>()
    };
    for socket in denied {
        let _ = socket.emit("auth-revoked", &json!({ "reason": "session revoked; please sign in again" }));
        cut_off(socket);
    }
}

// ---------------------------------------------------------------------------
// Per-socket auth token stored in socket extensions
// ---------------------------------------------------------------------------

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct AuthToken(pub String);

/// Presence the client asked to start with in its handshake auth. Used only
/// when no other socket of the account is live, so a first Invisible socket
/// is never announced. Kept in memory with the socket, never persisted.
#[derive(Clone, Copy)]
pub(crate) struct HandshakePresence(pub UserPresence);

/// Outermost connect middleware: it runs before the middleware that installs
/// every event handler, so a refused connection never has a handler. Handlers
/// are installed after this authorisation and before the library inserts the
/// socket; their bodies then wait for the connect gate (see
/// `connect_gate_open`).
async fn authorize_socket_connect(
    socket: SocketRef,
    Data(auth): Data<Value>,
    State(state): State<SioState>,
) -> Result<(), String> {
    // "auth-failed" ends the sign-in in the app, and a guest's visit with it. While the
    // server misses a file, or an account has enough connections, nobody's is over: without
    // that word the app comes again.
    authorize_socket_identity(&socket, &auth, &state).await
        .map_err(|reason| if [crate::blacklist::LIST_UNKNOWN, crate::live_accounts::ENOUGH].contains(&reason) { reason.to_owned() } else { format!("auth-failed: {reason}") })
}

async fn authorize_socket_identity(
    socket: &SocketRef,
    auth: &Value,
    state: &SioState,
) -> Result<(), &'static str> {
    let token = auth.get("token").and_then(Value::as_str).unwrap_or("").to_string();
    let identity = validate_token_sync(&token, &state.app.config.jwt_secret)?;
    let revocations = state.app.revocations.clone().read_owned().await;
    if socket_token_revoked_by(&token, &state.app.config.jwt_secret, &revocations) {
        return Err("session revoked; please sign in again");
    }
    // Still under the lock: a renewal at the same moment has to see it (`lost_renewals`).
    state.app.renewals.used(identity.user_id, &identity.token_id);
    // A live connection is a person's. The account of a bot is refused also with a
    // token that is good in itself, as over HTTP.
    crate::auth_extractor::ensure_human_principal(&state.app, identity.user_id)
        .await.map_err(|_| "account access unavailable; please sign in again")?;
    let blacklist = state.app.get_blacklist().await.ok_or("ban enforcement unavailable")?;
    if blacklist.is_user_banned(identity.user_id).await.is_some() {
        return Err(if blacklist.only_the_owner_gets_in() { crate::blacklist::LIST_UNKNOWN } else { "account banned from this server" });
    }
    // An account that cannot be read right now is asked to try again: taking a
    // member for a guest would cut the member's lists for this whole visit.
    let guest = identity.is_guest || match state.app.wdb.get_user(identity.user_id as u64).await {
        Ok(Some(user)) => user.password_hash.is_empty(),
        _ => return Err("account access unavailable; please sign in again"),
    };
    if !state.app.live_accounts.sign_in(identity.user_id, socket.req_parts()) {
        return Err(crate::live_accounts::ENOUGH);
    }
    if guest {
        socket.extensions.insert(GuestViewer);
    }
    socket.extensions.insert(identity);
    socket.extensions.insert(AuthToken(token));
    if let Some(presence) = auth.get("presence").and_then(Value::as_str) {
        socket.extensions.insert(HandshakePresence(UserPresence::parse(presence)));
    }
    if auth.get("showsRecording") == Some(&Value::Bool(true)) {
        socket.extensions.insert(ConfirmsSigns);
    }
    Ok(())
}

/// Handshake-validated identity stored in socket extensions after JWT
/// validation at connect time. Handlers read this instead of re-decoding
/// the token on every event.
#[derive(Clone, Debug)]
pub(crate) struct SioIdentity {
    pub user_id: i64,
    pub username: String,
    pub is_guest: bool,
    /// The sign-in this socket's token belongs to; `None` for older tokens.
    pub sign_in: Option<String>,
    pub token_id: String,
}

// ---------------------------------------------------------------------------
// Handshake-time token validation + identity helpers
// ---------------------------------------------------------------------------

/// Synchronous JWT validation for the handshake connect closure.
/// Returns `Ok(SioIdentity)` for a signed, unexpired account access token;
/// `Err(message)` otherwise. Async middleware checks current principal,
/// revocation and bans before namespace admission; events check them again.
pub(crate) fn validate_token_sync(token: &str, secret: &str) -> Result<SioIdentity, &'static str> {
    use jsonwebtoken::{decode, DecodingKey, Validation};

    if token.is_empty() {
        return Err("missing token");
    }

    #[derive(Deserialize)]
    struct Claims {
        sub: String,
        username: String,
        #[serde(default)]
        is_guest: bool,
        #[serde(default)]
        token_type: String,
        #[serde(default)]
        stepup: bool,
        #[serde(default)]
        jti: String,
    }

    let key = DecodingKey::from_secret(secret.as_bytes());
    let mut v = Validation::default();
    v.validate_exp = true;
    v.leeway = 60;

    let data = decode::<Claims>(token, &key, &v).map_err(|e| {
        if e.kind() == &jsonwebtoken::errors::ErrorKind::ExpiredSignature {
            "token expired"
        } else {
            "invalid token"
        }
    })?;

    // Match authenticate_access_token: refresh, scoped-tool, and step-up
    // credentials cannot become account sessions. Missing type remains a
    // legacy access token; step-up tokens themselves use type "access".
    if !matches!(data.claims.token_type.as_str(), "" | "access") || data.claims.stepup {
        return Err("account access token required");
    }

    let user_id = data.claims.sub.parse::<i64>().map_err(|_| "invalid user id")?;
    if user_id <= 0 {
        return Err("invalid user id");
    }

    Ok(SioIdentity {
        user_id,
        username: data.claims.username,
        is_guest: data.claims.is_guest,
        sign_in: crate::state::RevocationStore::sign_in_of(&data.claims.jti).map(str::to_owned),
        token_id: data.claims.jti,
    })
}

/// Read the handshake-validated `SioIdentity` from socket extensions.
/// Returns `None` if the socket was not authenticated at handshake time.
pub(crate) fn resolve_sio_identity(socket: &SocketRef) -> Option<SioIdentity> {
    socket.extensions.get::<SioIdentity>().map(|x| x.clone())
}

/// Compute the stable user id string from the handshake-validated identity.
/// Falls back to the raw socket id for unauthenticated connections (should
/// not happen after handshake enforcement, but kept for defence-in-depth).
pub(crate) fn get_stable_id(socket: &SocketRef) -> String {
    if let Some(id) = socket.extensions.get::<SioIdentity>() {
        format!("user-{}", id.user_id)
    } else {
        socket.id.to_string()
    }
}

// ---------------------------------------------------------------------------
// Shared real-time state
// ---------------------------------------------------------------------------

/// Info about a connected socket's user identity.
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct ConnectedUser {
    pub stable_id: String,
    pub db_user_id: Option<i64>,
    pub username: String,
    pub color: String,
    /// Self-selected presence (multi-tab inherited on join, owned by
    /// `set-presence`). Invisible is broadcast as "offline".
    pub presence: UserPresence,
    /// Unix microseconds of the last activity (connect, message, or
    /// periodic heartbeat). The periodic sweep uses this to remove
    /// entries that are stale (e.g. on_disconnect never fired because
    /// the socket was lost without a clean close).
    ///
    /// WABI_AUDIT_REPORT.md finding #3.
    pub last_seen_micros: i64,
}

/// Self-selected user presence. Lives here because ConnectedUser carries it
/// across sockets; `set-presence` owns mutations.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[allow(dead_code)]
pub enum UserPresence {
    Active,
    Away,
    Busy,
    Invisible,
}

impl UserPresence {
    #[allow(dead_code)]
    pub fn parse(raw: &str) -> UserPresence {
        match raw {
            "away" => UserPresence::Away,
            "busy" => UserPresence::Busy,
            "invisible" | "offline" => UserPresence::Invisible,
            _ => UserPresence::Active,
        }
    }

    #[allow(dead_code)]
    pub fn as_str(&self) -> &'static str {
        match self {
            UserPresence::Active => "active",
            UserPresence::Away => "away",
            UserPresence::Busy => "busy",
            UserPresence::Invisible => "invisible",
        }
    }
}

/// socket_id → ConnectedUser for all live sockets.
#[allow(dead_code)]
pub type ConnectedUsers = Arc<RwLock<HashMap<String, ConnectedUser>>>;

/// A participant currently in a voice channel.
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct VoiceParticipant {
    pub socket_id: String,
    pub stable_id: String,
    pub username: String,
    #[allow(dead_code)]
    pub color: String,
    /// Client-declared mic state (Discord-style chip). Self-mute is client
    /// authority; admin `voice-mute` kicks instead of flipping this.
    pub is_muted: bool,
    pub is_deafened: bool,
    pub transmit_mode: String,
    /// True for participants that only listen to a voice channel (multi-listen
    /// / TeamSpeak-style) without transmitting. A socket can be `primary` in one
    /// channel and `listening` in several others.
    pub is_listening_only: bool,
    pub profile_picture: Option<String>,
}

/// channel_id → Vec<VoiceParticipant>.
#[allow(dead_code)]
pub type VoiceChannels = Arc<RwLock<HashMap<String, Vec<VoiceParticipant>>>>;

/// Ephemeral call consent is device-owned. Account membership is durable in
/// WabiDB, but another logged-in device must not borrow this socket's consent,
/// and an old socket disconnect must not remove its replacement's admission.
#[derive(Clone, Debug, Default)]
pub struct GroupCallParticipants(HashMap<String, HashSet<String>>);

impl GroupCallParticipants {
    pub fn join(&mut self, account: &str, socket: &str) {
        self.0.entry(account.to_string()).or_default().insert(socket.to_string());
    }
    pub fn contains(&self, account: &str) -> bool { self.0.contains_key(account) }
    pub fn contains_socket(&self, account: &str, socket: &str) -> bool {
        self.0.get(account).is_some_and(|sockets| sockets.contains(socket))
    }
    pub fn len(&self) -> usize { self.0.len() }
    pub fn is_empty(&self) -> bool { self.0.is_empty() }
    pub fn iter(&self) -> impl Iterator<Item = &String> { self.0.keys() }
    /// Membership removal deliberately revokes ALL of the account's devices.
    pub fn remove(&mut self, account: &str) -> bool { self.0.remove(account).is_some() }
    /// Returns the departing account and whether its last admitted device left.
    pub fn leave_socket(&mut self, socket: &str) -> Option<(String, bool)> {
        let account = self.0.iter().find(|(_, sockets)| sockets.contains(socket))?.0.clone();
        let sockets = self.0.get_mut(&account).expect("account found above");
        sockets.remove(socket);
        let last = sockets.is_empty();
        if last { self.0.remove(&account); }
        Some((account, last))
    }
}

/// State for an active group/DM-group call. Not a postcard-encoded record.
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct GroupCallSession {
    #[allow(dead_code)]
    pub channel_id: String,
    pub channel_name: String,
    pub initiator_stable_id: String,
    pub is_video_call: bool,
    pub has_ever_established: bool,
    pub last_invite_sender_id: String,
    /// Whom it still rings for.
    pub invited_participants: HashMap<String, OpenRing>,
    pub connected_participants: GroupCallParticipants,
}

/// channel_id → GroupCallSession.
#[allow(dead_code)]
pub type GroupCallSessions = Arc<RwLock<HashMap<String, GroupCallSession>>>;

/// An in-memory breakout room session. WabiDB has no breakout table yet, so
/// breakout metadata (which voice channels are breakouts, under which parent)
/// lives here and is lost on server restart. The channels themselves are
/// persisted to WabiDB as ordinary voice channels.
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct BreakoutRoomState {
    pub id: String,
    pub name: String,
    pub parent_channel_id: String,
    pub breakout_index: u32,
    pub created_at_micros: i64,
}

/// parent_channel_id → breakout rooms created under it.
#[allow(dead_code)]
pub type BreakoutRooms = Arc<RwLock<HashMap<String, Vec<BreakoutRoomState>>>>;

#[derive(Clone)]
#[allow(dead_code)]
pub struct SioState {
    pub app: Arc<AppState>,
    pub connected_users: ConnectedUsers,
    pub voice_channels: VoiceChannels,
    pub group_call_sessions: GroupCallSessions,
    pub breakout_rooms: BreakoutRooms,
    pub roster_cache: Arc<TokioMutex<Option<RosterSnapshot>>>,
    pub event_budgets: crate::event_budget::EventBudgets,
}

pub struct RosterSnapshot {
    pub revision: u64,
    pub(crate) guest_media: crate::api::user::GuestMediaPolicy,
    pub built_at: Instant,
    pub members: Vec<Value>,
}

impl RosterSnapshot {
    pub fn reusable(&self, revision: u64) -> bool {
        self.revision == revision && self.built_at.elapsed() < Duration::from_secs(30)
    }
}

/// Periodic sweep of stale Socket.IO state. Safety net for on_disconnect
/// failures (network errors, panics, missed events). Run every 60s from
/// the server's startup task.
///
/// WABI_AUDIT_REPORT.md findings #3 (connected_users), #4 (group call
/// sessions), #5 (voice channels).
///
/// Removes:
/// - voice_channels entries with no participants (channel went empty
///   but on_disconnect didn't catch it).
/// - group_call_sessions entries with empty `connected_participants`.
/// - connected_users entries whose `last_seen_micros` is older than
///   `CONNECTED_USER_STALE_AFTER_MICROS` (5 min). Catches the case
///   where a socket is lost without a clean close, so on_disconnect
///   never fires and the entry sits in the map forever.
#[allow(dead_code)]
pub async fn sweep_stale_state(
    connected_users: &ConnectedUsers,
    voice_channels: &VoiceChannels,
    group_call_sessions: &GroupCallSessions,
) -> (usize, usize, usize) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0);

    // HashMap::retain returns (), so we count before/after.
    let users_removed = {
        let mut users = connected_users.write().await;
        let before = users.len();
        users.retain(|_, u| now - u.last_seen_micros < CONNECTED_USER_STALE_AFTER_MICROS);
        before - users.len()
    };
    let voice_removed = {
        let mut voice = voice_channels.write().await;
        let before = voice.len();
        voice.retain(|_, members| !members.is_empty());
        before - voice.len()
    };
    let groups_removed = {
        let mut groups = group_call_sessions.write().await;
        let before = groups.len();
        groups.retain(|_, session| !session.connected_participants.is_empty());
        before - groups.len()
    };
    (users_removed, voice_removed, groups_removed)
}

/// A connected_user with `last_seen_micros` older than this is considered
/// stale and removed by `sweep_stale_state`. 5 minutes.
#[allow(dead_code)]
pub const CONNECTED_USER_STALE_AFTER_MICROS: i64 = 5 * 60 * 1_000_000;

/// Grace window before the guest reaper considers a never-connected guest
/// account dead. Covers the gap between POST /api/auth/guest returning and
/// the client opening its socket, plus restart reconnects.
#[allow(dead_code)]
pub const GUEST_REAP_GRACE_MICROS: i64 = 5 * 60 * 1_000_000;

/// End the guest accounts nobody comes back to: 24 hours after the guest was
/// first found gone, or at once when nobody can come back (`guest_places`).
/// Runs every minute and shortly after the start, so a crash or a restart
/// leaves no guest behind for good.
///
/// Returns how many it ended. Members are never touched: a guest has no
/// password, and `end_guest` looks again before it deletes.
pub async fn reap_disconnected_guests(state: &SioState) -> usize {
    let now_micros = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0);
    reap_disconnected_guests_at(state, now_micros).await
}

/// [`reap_disconnected_guests`] with an explicit clock, so tests can move past
/// the creation grace window without waiting it out.
#[doc(hidden)]
pub async fn reap_disconnected_guests_at(state: &SioState, now_micros: i64) -> usize {
    if crate::guest_departure::keeps_absent_guests(&state.app, now_micros).await { return 0; }
    if state.app.get_blacklist().await.is_some_and(|list| list.excuses_absence(now_micros, GUEST_REAP_GRACE_MICROS)) { return 0; }
    let Ok(users) = state.app.wdb.list_users().await else {
        tracing::warn!("[guest-reap] list_users failed; skipping pass");
        return 0;
    };

    let mut connected: std::collections::HashSet<i64> = state
        .connected_users
        .read()
        .await
        .values()
        .filter_map(|u| u.db_user_id)
        .collect();
    // Presence snapshots can lag socket admission/cleanup. The namespace is
    // the transport liveness authority, including idle signed guest sessions.
    if let Some(io) = state.app.socket_io() {
        connected.extend(io.sockets().iter().filter(|socket| socket.connected()).filter_map(|socket|
            socket.extensions.get::<SioIdentity>().map(|identity| identity.user_id)));
    }

    let (here, gone): (Vec<_>, Vec<_>) = users.into_iter()
        .filter(crate::guest_departure::is_guest_row)
        .partition(|user| connected.contains(&(user.user_id as i64))
            // Just made: its connection may still be on its way.
            || now_micros - user.created_at_micros < GUEST_REAP_GRACE_MICROS);
    let ids = |rows: &[wabidb::domain::User]| rows.iter().map(|user| user.user_id as i64).collect::<HashSet<i64>>();
    let mut over: HashSet<i64> = state.app.guest_places.look(&ids(&here), &ids(&gone), now_micros).into_iter().collect();
    for user in &gone {
        if crate::guest_places::nobody_comes_back(&state.app, user).await { over.insert(user.user_id as i64); }
    }
    let mut ended = 0;
    for guest in over {
        if end_guest(state, guest).await { ended += 1; }
    }
    if ended > 0 {
        tracing::info!("[guest-reap] ended {ended} guest account(s) nobody came back to");
    }
    ended
}

/// Delete a guest's account, unless it got a password in the meantime: then it
/// is a member's. Both hold GRANTS, so they never cross. Nobody may call this
/// with the membership gate: GRANTS comes first.
pub(crate) async fn end_guest(state: &SioState, guest: i64) -> bool {
    let _grants = crate::api::invites::GRANTS.lock().await;
    let _membership = state.app.membership_gate.read().await;
    match state.app.wdb.get_user(guest as u64).await {
        Ok(Some(row)) if crate::guest_departure::is_guest_row(&row) => {}
        Ok(_) => return false,
        Err(error) => {
            warn!("[guest-reap] guest {guest} could not be read: {error}");
            return false;
        }
    }
    // No socket layer means no connected client to tell.
    let deleted = match state.app.socket_io() {
        Some(io) => delete_user_announcing_groups(state, &io, guest as u64).await,
        None => state.app.wdb.delete_user(guest as u64).await,
    };
    if let Err(error) = &deleted { warn!("[guest-reap] guest {guest} could not be deleted: {error}"); }
    if deleted.is_ok() { state.app.livekit_removals().guest_deleted(guest); }
    deleted.is_ok()
}

/// The live socket state for code that holds only `AppState`; `None` when no
/// Socket.IO layer is installed.
pub(crate) fn live_state(app: &AppState) -> Option<SioState> {
    app.socket_state.read().expect("socket state handle lock poisoned").clone()?
        .downcast_ref::<SweepState>()?.upgrade()
}

/// The open connections of an account go on under its new name, as after a rename
/// over the live connection.
pub(crate) async fn name_changed(app: &AppState, user_id: i64, name: &str) {
    let Some(state) = live_state(app) else { return; };
    for user in state.connected_users.write().await.values_mut() {
        if user.db_user_id == Some(user_id) { user.username = name.to_owned(); }
    }
}

/// Idle sweep scheduling must not keep an otherwise stopped Authority alive.
/// Each upgraded state remains strongly owned through the existing accepted
/// instance operation; only the waits between complete sweeps are weak.
struct SweepState {
    app: std::sync::Weak<AppState>,
    connected_users: ConnectedUsers,
    voice_channels: VoiceChannels,
    group_call_sessions: GroupCallSessions,
    breakout_rooms: BreakoutRooms,
    roster_cache: Arc<TokioMutex<Option<RosterSnapshot>>>,
    event_budgets: crate::event_budget::EventBudgets,
}
impl SweepState {
    fn new(state: SioState) -> Self {
        let SioState { app, connected_users, voice_channels,
            group_call_sessions, breakout_rooms, roster_cache, event_budgets } = state;
        Self { app: Arc::downgrade(&app), connected_users, voice_channels,
            group_call_sessions, breakout_rooms, roster_cache, event_budgets }
    }
    fn upgrade(&self) -> Option<SioState> {
        Some(SioState { app: self.app.upgrade()?,
            connected_users: self.connected_users.clone(),
            voice_channels: self.voice_channels.clone(),
            group_call_sessions: self.group_call_sessions.clone(),
            breakout_rooms: self.breakout_rooms.clone(),
            roster_cache: self.roster_cache.clone(),
            event_budgets: self.event_budgets.clone() })
    }
}

async fn run_boot_sweep(owner: &SweepState) -> bool {
    let Some(state) = owner.upgrade() else { return false; };
    state.app.instance_operations.run(async {
        crate::guest_departure::enforce_guest_admission(&state.app).await;
        reap_disconnected_guests(&state).await;
    }).await;
    true
}

/// Sign guests out at once if guest access is closed when the server starts
/// (question 2): a restart while closed must not let guests back in until
/// the first sweep, 60 s later.
async fn run_startup_guest_enforcement(owner: &SweepState) -> bool {
    let Some(state) = owner.upgrade() else { return false; };
    state.app.instance_operations.run(
        crate::guest_departure::enforce_guest_admission(&state.app)).await;
    true
}

/// Spawn the periodic sweep task. Call from server startup.
/// The returned handle observes actual task completion. Idle scheduling uses a
/// weak Authority reference; accepted work retains its original strong owner.
#[allow(dead_code)]
pub fn spawn_sweep_loop(state: SioState) -> tokio::task::JoinHandle<()> {
    let owner = SweepState::new(state);
    tokio::spawn(async move {
        if !run_startup_guest_enforcement(&owner).await { return; }
        // Boot sweep: wait one interval so sockets reconnecting after a
        // restart land in connected_users first, then clear every guest
        // row left over from the previous process.
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        if !run_boot_sweep(&owner).await { return; }

        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        // The boot sweep above already handled the startup pass.
        interval.tick().await;
        loop {
            interval.tick().await;
            let Some(state) = owner.upgrade() else { return; };
            state.app.instance_operations.run(async {
                if let Some(io) = state.app.socket_io() {
                    let live: HashSet<_> = io.sockets().iter().map(|socket| socket.id.to_string()).collect();
                    let now = now_micros();
                    for (socket_id, user) in state.connected_users.write().await.iter_mut() {
                        if live.contains(socket_id) { user.last_seen_micros = now; }
                    }
                }
                let (u, v, g) = sweep_stale_state(
                    &state.connected_users,
                    &state.voice_channels,
                    &state.group_call_sessions,
                )
                .await;
                if u > 0 || v > 0 || g > 0 {
                    tracing::info!("[sweep] removed {} stale connected users, {} empty voice channels, {} empty group call sessions", u, v, g);
                }
                // Guest access closed by a hand-edited file, raid mode
                // running out the other way, or a damaged setting.
                crate::guest_departure::enforce_guest_admission(&state.app).await;
                // Guest reconciliation: catches disconnects on_disconnect
                // missed and guests whose stale socket entry was just swept.
                reap_disconnected_guests(&state).await;
                close_empty_private_media_rooms(&state.app, Instant::now()).await;
            }).await;
        }
    })
}

#[cfg(all(test, target_os = "linux"))]
mod sweep_lifetime_tests {
    use super::*;
    use crate::config::{LoreAddonConfig, ServerConfig, ServerRole};
    use std::fs::{File, OpenOptions};
    use std::path::{Path, PathBuf};
    use std::os::unix::fs::MetadataExt;

    // The outer bounded runner removes this private fixture only after the
    // actual test process is terminal, including on panic. No lock is unlinked
    // to make an old Authority appear stopped.
    async fn fixture() -> (PathBuf, Arc<AppState>, axum::Router) {
        for name in ["WABIDB_ROOT_KEY", "WABI_CHECKPOINT_DIR",
            "WABI_CHECKPOINT_RECIPIENT", "WABI_CHECKPOINT_SOURCE_CONTEXT"] {
            assert!(std::env::var_os(name).is_none(), "isolated sweep fixture required: {name}");
        }
        let root = tempfile::tempdir().unwrap().keep();
        let data = root.join("data");
        let state = Arc::new(AppState::new(ServerConfig {
            host: "127.0.0.1".into(), port: 0,
            data_dir: data.to_string_lossy().into(),
            uploads_dir: root.join("uploads").to_string_lossy().into(),
            jwt_secret: uuid::Uuid::new_v4().simple().to_string(),
            turn_enabled: false, turn_uri: None, turn_secret: None,
            node_id: "sweep-lifetime-fixture".into(), is_primary: true,
            server_role: ServerRole::Authority, authority_url: None,
            admin_user_ids: vec![], blacklist_file: data.join("blacklist").to_string_lossy().into(),
            max_body_size: None, mesh_enabled: false, mesh_peers: vec![],
            lore: LoreAddonConfig::default(),
        }).await.unwrap());
        let router = crate::app_router::build_app_router(state.clone());
        (root, state, router)
    }
    fn inode(path: &Path) -> (u64, u64) {
        let m = std::fs::symlink_metadata(path).unwrap();
        assert!(m.is_file() && !m.file_type().is_symlink());
        (m.dev(), m.ino())
    }
    async fn original_engine_stopped(path: &Path, original: (u64, u64)) -> File {
        assert_eq!(inode(path), original);
        let file = OpenOptions::new().read(true).write(true).open(path).unwrap();
        assert_eq!((file.metadata().unwrap().dev(), file.metadata().unwrap().ino()), original);
        tokio::time::timeout(Duration::from_secs(20), async {
            while !fs4::fs_std::FileExt::try_lock_exclusive(&file).unwrap() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("original engine owners must actually release the existing lock");
        assert_eq!(inode(path), original);
        file
    }
    async fn close_transport(state: &AppState) {
        let io = state.sio.write().unwrap().take();
        if let Some(io) = io { io.close().await; }
        state.tailcat.shutdown().await;
    }
    async fn wait_retired(state: &std::sync::Weak<AppState>) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while state.upgrade().is_some() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("idle full-router sweep must not retain an Authority");
    }
    fn sweep_owner(state: Arc<AppState>) -> SweepState {
        SweepState::new(SioState {
            app: state, connected_users: Arc::new(RwLock::new(HashMap::new())),
            voice_channels: Arc::new(RwLock::new(HashMap::new())),
            group_call_sessions: Arc::new(RwLock::new(HashMap::new())),
            breakout_rooms: Arc::new(RwLock::new(HashMap::new())),
            roster_cache: Arc::new(TokioMutex::new(None)),
            event_budgets: Default::default(),
        })
    }

    #[tokio::test]
    async fn full_router_idle_sweep_releases_authority_and_original_engine_lock() {
        let (root, state, router) = fixture().await;
        let lock = root.join("data/wabidb/.lock");
        let original = inode(&lock);
        let weak = Arc::downgrade(&state);
        close_transport(&state).await;
        drop(router);
        drop(state);
        // Two seconds is less than the actual sixty-second boot wait. The
        // production full router is retained; no partial API router is used.
        wait_retired(&weak).await;
        let _stopped = original_engine_stopped(&lock, original).await;
    }

    #[tokio::test]
    async fn admitted_boot_sweep_retains_authority_until_guarded_work_finishes() {
        let (root, state, router) = fixture().await;
        let lock = root.join("data/wabidb/.lock");
        let original = inode(&lock);
        let weak = Arc::downgrade(&state);
        let operations = state.instance_operations.clone();
        let pause = operations.quiesce().await.unwrap();
        let owner = sweep_owner(state.clone());
        // This is the exact boot-work function called by the production
        // scheduler, queued behind its real instance-operation admission.
        let task = tokio::spawn(async move { run_boot_sweep(&owner).await });
        tokio::time::timeout(Duration::from_secs(2), async {
            while operations.waiting_operations() == 0 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        }).await.expect("actual boot sweep must reach the owned operation gate");
        close_transport(&state).await;
        drop(router);
        drop(state);
        assert!(weak.upgrade().is_some(), "accepted sweep must retain its Authority");
        let probe = OpenOptions::new().read(true).write(true).open(&lock).unwrap();
        assert!(!fs4::fs_std::FileExt::try_lock_exclusive(&probe).unwrap(),
            "original engine lock must remain held while accepted work waits");
        drop(probe);
        drop(pause);
        assert!(tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap());
        wait_retired(&weak).await;
        let _stopped = original_engine_stopped(&lock, original).await;
    }
}

// ---------------------------------------------------------------------------
// JWT helpers
// ---------------------------------------------------------------------------

#[allow(dead_code)]
fn username_from_token(token: &str, secret: &str) -> Option<String> {
    use jsonwebtoken::{decode, DecodingKey, Validation};
    #[derive(Deserialize)]
    struct C {
        username: String,
    }
    let key = DecodingKey::from_secret(secret.as_bytes());
    let mut v = Validation::default();
    v.validate_exp = true;
    v.leeway = 60; // 60 second grace period for clock skew
    decode::<C>(token, &key, &v).ok().map(|d| d.claims.username)
}

#[allow(dead_code)]
fn user_id_from_token(token: &str, secret: &str) -> Option<i64> {
    use jsonwebtoken::{decode, DecodingKey, Validation};
    #[derive(Deserialize)]
    struct C {
        sub: String,
    }
    let key = DecodingKey::from_secret(secret.as_bytes());
    let mut v = Validation::default();
    v.validate_exp = true;
    v.leeway = 60; // 60 second grace period for clock skew
    decode::<C>(token, &key, &v)
        .ok()
        .and_then(|d| d.claims.sub.parse().ok())
}

/// Resolved socket identity from a validated bearer token.
#[derive(Clone, Debug)]
pub struct SocketIdentity {
    pub user_id: i64,
    pub username: String,
    pub is_guest: bool,
    pub jti: String,
    pub iat: i64,
    // Also retain proof for direct/internal handler invocations. Production
    // callbacks keep a shared copy in their owned event scope, including when
    // a helper uses only `resolve_identity(...).is_some()`.
    credential: Option<SocketCredentialProof>,
}

impl SocketIdentity {
    /// The revocation reader this event's identity was checked under. It is
    /// held for the whole event, so a sign-out that revokes a credential
    /// waits for the event to finish. Use it instead of taking a second
    /// reader, which a queued writer would block for good.
    pub(crate) fn revocations(&self) -> Option<&crate::state::RevocationStore> {
        self.credential.as_ref().map(|proof| &**proof.reader)
    }
}

#[derive(Clone)]
struct SocketCredentialProof {
    store: Arc<RwLock<crate::state::RevocationStore>>,
    reader: Arc<tokio::sync::OwnedRwLockReadGuard<crate::state::RevocationStore>>,
}

impl std::fmt::Debug for SocketCredentialProof {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("SocketCredentialProof(..)")
    }
}

tokio::task_local! {
    static SOCKET_EVENT_CREDENTIAL: Arc<tokio::sync::OnceCell<SocketCredentialProof>>;
}

/// Whether a socket's connect step has finished. Handlers are installed in
/// connect middleware, before the library inserts the socket and sends the
/// connect packet; their bodies wait here until the connect handler has run,
/// so an event sent right after "40" is held rather than dropped.
#[derive(Clone, Copy, PartialEq, Eq)]
enum GateState {
    Pending,
    Open,
    Closed,
}

#[derive(Clone)]
struct ConnectGate(tokio::sync::watch::Receiver<GateState>);

/// Kept in the socket's extensions for its whole life, so receivers never
/// see the sender dropped.
#[derive(Clone)]
struct ConnectGateTx(Arc<tokio::sync::watch::Sender<GateState>>);

fn install_connect_gate(socket: &SocketRef) {
    let (tx, rx) = tokio::sync::watch::channel(GateState::Pending);
    socket.extensions.insert(ConnectGateTx(Arc::new(tx)));
    socket.extensions.insert(ConnectGate(rx));
}

fn settle_connect_gate(socket: &SocketRef, settled: GateState) {
    if let Some(ConnectGateTx(tx)) = socket.extensions.get::<ConnectGateTx>() {
        // Only Pending changes: a closed socket stays closed.
        tx.send_if_modified(|state| {
            if *state == GateState::Pending {
                *state = settled;
                true
            } else {
                false
            }
        });
    }
}

/// Called last in the connect handler, after insertion, the connect packet
/// and `set_connected`, so a released body can emit.
fn open_connect_gate(socket: &SocketRef) {
    settle_connect_gate(socket, GateState::Open);
}

/// Called on disconnect: held bodies of a socket that never finished its
/// connect step are discarded.
fn close_connect_gate(socket: &SocketRef) {
    settle_connect_gate(socket, GateState::Closed);
}

/// How long an authorised socket may stay in its connect step before
/// [`drop_unsettled_socket`] checks it.
const CONNECT_SETTLE_TIMEOUT: Duration = Duration::from_secs(5);

/// The library inserts an authorised socket before it sends "40". When that
/// send fails (the engine closed mid-handshake) it returns without closing the
/// socket, and the engine's own disconnect ran before insertion, so the socket
/// would stay in the namespace for good. Spawned from the installer
/// middleware, after the disconnect handler is registered: a socket whose gate
/// is still pending after the timeout and that never became connected is
/// closed here, which runs that handler and removes it from the namespace.
/// No operation lease is held while waiting; the handler takes its own.
async fn drop_unsettled_socket(socket: SocketRef) {
    let Some(ConnectGate(mut rx)) = socket.extensions.get::<ConnectGate>() else {
        return;
    };
    let settled = tokio::time::timeout(
        CONNECT_SETTLE_TIMEOUT,
        rx.wait_for(|state| *state != GateState::Pending),
    )
    .await;
    if settled.is_err() && !socket.connected() {
        cut_off(socket);
    }
}

/// Wait until the socket's connect step has finished. True when it opened;
/// false when the socket closed first. A socket without a gate (bare test
/// fixtures only) counts as open.
pub(crate) async fn connect_gate_open(socket: &SocketRef) -> bool {
    let Some(ConnectGate(mut rx)) = socket.extensions.get::<ConnectGate>() else {
        return true;
    };
    let settled = rx.wait_for(|state| *state != GateState::Pending).await.map(|state| *state);
    matches!(settled, Ok(GateState::Open))
}

/// Retain a single credential reader through the existing owned callback.
/// Identity resolution happens after membership admission inside the future;
/// repeated checks reuse this reader even when a denial writer is queued.
/// It first waits for the socket's connect gate, before taking any lease or
/// credential reader, so a held body pins nothing a denial writer needs.
///
/// Before that comes the budget of the account (`event_budget`). Its ticket is taken
/// here, while the connection is read, and not in the future: so work keeps the
/// order in which it came.
fn scoped_socket_event<F>(
    event: crate::event_budget::Event,
    operations: crate::instance_operations::InstanceOperations,
    socket: SocketRef,
    future: F,
) -> impl std::future::Future<Output = ()> + Send + 'static
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let entry = enter_event(&socket, &event);
    run_scoped_event(event, entry, operations, socket, future)
}

fn enter_event(socket: &SocketRef, event: &crate::event_budget::Event) -> crate::event_budget::Entry {
    // SEC-1: sound and picture have a bucket for each connection. It is asked before
    // anything else, or somebody in no call could send without any limit.
    if event.kind == crate::event_budget::Kind::Media && !media_rate_allow(&socket.id.to_string(), event.bytes) {
        return crate::event_budget::Entry::LeftOut;
    }
    let budget = socket.extensions.get::<Arc<crate::event_budget::EventBudget>>().map(|budget| Arc::clone(&budget));
    // Bare test fixtures have none.
    budget.map_or(crate::event_budget::Entry::Goes(None), |budget| budget.enter(event))
}

/// Count how long an answer to this account was.
fn answered(socket: &SocketRef, messages: &[Value]) {
    if let Some(budget) = socket.extensions.get::<Arc<crate::event_budget::EventBudget>>() {
        budget.answered(messages.iter().map(crate::event_budget::Weight::bytes).sum());
    }
}

async fn run_scoped_event<F>(
    event: crate::event_budget::Event,
    entry: crate::event_budget::Entry,
    operations: crate::instance_operations::InstanceOperations,
    socket: SocketRef,
    future: F,
) where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    use crate::event_budget::Entry;
    if !connect_gate_open(&socket).await {
        return;
    }
    let _until_done = match entry {
        Entry::LeftOut => {
            if let Some((name, answer)) = event.left_out() {
                let _ = socket.emit(name, &answer);
            }
            return;
        }
        Entry::Refused => {
            for (name, answer) in event.refusals() {
                let _ = socket.emit(name, &answer);
            }
            return;
        }
        Entry::Goes(None) => None,
        Entry::Goes(Some(ticket)) => Some(ticket.turn().await),
    };
    if event.kind.only_answers() && !socket.connected() {
        return;
    }
    let context = SOCKET_EVENT_CREDENTIAL
        .try_with(Arc::clone)
        .unwrap_or_else(|_| Arc::new(tokio::sync::OnceCell::new()));
    crate::instance_operations::scoped(operations, async move {
        SOCKET_EVENT_CREDENTIAL.scope(context, future).await
    })
    .await
}

/// An event with a second part that waits for the membership gate. The first
/// part checks the sign-in and keeps that proof to its end; a ban holds the
/// gate and waits for the proof. So the second part starts without it.
fn scoped_socket_event_then<F, T, N, G>(
    event: crate::event_budget::Event,
    operations: crate::instance_operations::InstanceOperations,
    socket: SocketRef,
    first: F,
    next: N,
) -> impl std::future::Future<Output = ()> + Send + 'static
where
    F: std::future::Future<Output = Option<T>> + Send + 'static,
    T: Send + 'static,
    N: FnOnce(T) -> G + Send + 'static,
    G: std::future::Future<Output = ()> + Send + 'static,
{
    let entry = enter_event(&socket, &event);
    async move {
        // Its own task: what the first part saved is finished also when the
        // dispatcher disappears in between.
        let _ = tokio::spawn(async move {
            let (found, later) = tokio::sync::oneshot::channel();
            run_scoped_event(event, entry, operations.clone(), socket, async move {
                if let Some(value) = first.await {
                    let _ = found.send(value);
                }
            })
            .await;
            if let Ok(value) = later.await {
                crate::instance_operations::scoped(operations, next(value)).await;
            }
        })
        .await;
    }
}

/// The sign-ins this event already holds. Asking for them a second time would
/// wait behind a sign-out, which waits for this event.
pub(crate) fn held_sign_ins(app: &AppState) -> Option<Arc<tokio::sync::OwnedRwLockReadGuard<crate::state::RevocationStore>>> {
    let context = SOCKET_EVENT_CREDENTIAL.try_with(Arc::clone).ok()?;
    let proof = context.get()?;
    Arc::ptr_eq(&proof.store, &app.revocations).then(|| proof.reader.clone())
}

/// Test-only stall inside the connect step: (engine sid, entered, release).
#[cfg(test)]
pub(crate) static CONNECT_HANDLER_TEST_HOOK: std::sync::Mutex<
    Option<(String, tokio::sync::oneshot::Sender<()>, std::sync::mpsc::Receiver<()>)>,
> = std::sync::Mutex::new(None);

#[cfg(test)]
fn connect_handler_test_hook(socket: &SocketRef) {
    let armed = {
        let mut slot = CONNECT_HANDLER_TEST_HOOK.lock().unwrap();
        match slot.as_ref() {
            Some((sid, _, _)) if *sid == socket.id.to_string() => slot.take(),
            _ => None,
        }
    };
    if let Some((_, entered, release)) = armed {
        let _ = entered.send(());
        // block_in_place: a plain blocking recv could strand tasks queued in
        // this worker's LIFO slot.
        let _ = tokio::task::block_in_place(|| release.recv_timeout(Duration::from_secs(10)));
    }
}

async fn socket_credential_reader(app: &AppState) -> Option<SocketCredentialProof> {
    let context = SOCKET_EVENT_CREDENTIAL.try_with(Arc::clone).ok();
    let acquire = || async {
        SocketCredentialProof {
            store: app.revocations.clone(),
            reader: Arc::new(app.revocations.clone().read_owned().await),
        }
    };
    let proof = match context {
        Some(context) => context.get_or_init(acquire).await.clone(),
        None => acquire().await,
    };
    Arc::ptr_eq(&proof.store, &app.revocations).then_some(proof)
}

/// Resolve the socket's identity from the handshake-validated `SioIdentity`
/// extension, then check revocation and ban status. Returns `None` on any
/// failure; the caller emits an error event and returns. For revoked tokens
/// this emits `auth-revoked` and disconnects the socket before returning
/// `None`.
///
/// Token signature/expiry and current principal are validated by handshake
/// middleware. Established events check revocation, current account and bans
/// again, without expiring an otherwise healthy long-lived call.
pub async fn resolve_identity(socket: &SocketRef, state: &SioState) -> Option<SocketIdentity> {
    let proof = socket_credential_reader(&state.app).await?;
    let mut identity = resolve_identity_under(socket, state, &proof.reader).await?;
    identity.credential = Some(proof);
    Some(identity)
}

/// Run once a connected socket is in the namespace. The handshake read guard
/// is released when authorisation returns, because a connect that fails after
/// it (engine closed mid-handshake) never reaches a handler that could release
/// it. This read is taken after insertion, so a denial published before it is
/// seen here, and a denial whose writer runs after it finds the socket in its
/// own sweep (`disconnect_revoked_sockets` or the admin ban loop).
pub(crate) async fn recheck_admitted_socket(socket: SocketRef, state: SioState) {
    let revocations = state.app.revocations.read().await;
    let _ = resolve_identity_under(&socket, &state, &revocations).await;
}

/// Account-denial callbacks supply their already-held writer here. They must
/// not enter the ordinary callback reader scope or call resolve_identity.
async fn resolve_identity_under(
    socket: &SocketRef,
    state: &SioState,
    revocations: &crate::state::RevocationStore,
) -> Option<SocketIdentity> {
    let sio = socket.extensions.get::<SioIdentity>().map(|x| x.clone());

    let (user_id, is_guest) = if let Some(ref id) = sio {
        (id.user_id, id.is_guest)
    } else {
        // Fallback: no handshake identity (e.g. legacy connection).
        // Apply the same credential policy as a fresh handshake.
        let token = socket
            .extensions
            .get::<AuthToken>()
            .map(|t| t.0.clone())
            .unwrap_or_default();
        if token.is_empty() {
            return None;
        }
        let identity = validate_token_sync(&token, &state.app.config.jwt_secret).ok()?;
        (identity.user_id, identity.is_guest)
    };

    // Revoked tokens get a disconnect, not just a rejected handler.
    let token = socket
        .extensions
        .get::<AuthToken>()
        .map(|t| t.0.clone())
        .unwrap_or_default();
    if socket_token_revoked_by(&token, &state.app.config.jwt_secret, revocations) {
        let _ = socket.emit(
            "auth-revoked",
            &json!({ "reason": "session revoked; please sign in again" }),
        );
        cut_off(socket.clone());
        return None;
    }

    // The name of today, not the one the sign-in was made with: after a rename
    // somebody else may carry the old one.
    let Ok(username) = crate::auth_extractor::current_human_name(&state.app, user_id).await else {
        let _ = socket.emit("auth-revoked", &json!({ "reason": "account access unavailable; please sign in again" }));
        cut_off(socket.clone());
        return None;
    };

    // What is drawn from the list of connected people shows that name too. Only
    // tried: whoever holds the list may be waiting for what is held here.
    let socket_id = socket.id.to_string();
    let renamed = state.connected_users.try_read().is_ok_and(|connected| connected.get(&socket_id).is_some_and(|user| user.username != username));
    if renamed {
        if let Ok(mut connected) = state.connected_users.try_write() {
            if let Some(user) = connected.get_mut(&socket_id) { user.username = username.clone(); }
        }
    }

    // Banned users are rejected at the socket-event level too (not just REST).
    let Some(blacklist) = state.app.get_blacklist().await else {
        let _ = socket.emit("auth-revoked", &json!({ "reason": "Ban enforcement unavailable" }));
        cut_off(socket.clone());
        return None;
    };
    if blacklist.is_user_banned(user_id).await.is_some() {
        let _ = socket.emit("ban", &json!({ "reason": "You are banned from this server" }));
        cut_off(socket.clone());
        return None;
    }

    Some(SocketIdentity {
        user_id,
        // The name of now. The sign-in may be older than the last rename.
        username,
        is_guest,
        jti: String::new(),
        iat: 0,
        credential: None,
    })
}

/// Same persisted channel boundary as REST. In particular GroupDm does not
/// inherit the ordinary-channel owner/admin override.
pub async fn can_access_channel(state: &SioState, user_id: i64, channel_id: &str) -> bool {
    crate::channel_access::require_access(&state.app, user_id, channel_id).await.is_ok()
}

/// Kept as a compatibility entry point for existing DM call sites. The shared
/// policy handles BOTH conversation kinds and never parses IDs as authority.
pub async fn can_access_dm(state: &SioState, user_id: i64, channel_id: &str) -> bool {
    can_access_channel(state, user_id, channel_id).await
}

async fn require_socket_channel(socket: &SocketRef, state: &SioState, channel_id: &str, error_event: &str) -> Option<SocketIdentity> {
    let identity = resolve_identity(socket, state).await?;
    if !can_access_channel(state, identity.user_id, channel_id).await {
        let _ = socket.emit(error_event, &json!({"channelId": channel_id, "error": "Channel access denied"}));
        return None;
    }
    Some(identity)
}

/// Channel IDs supplied alongside nested message IDs are not authority. Check
/// the durable message's parent even for administrators and original authors.
/// A message that is hidden from this person (a DM they deleted once) is not
/// in the channel for them.
async fn message_in_channel(state: &SioState, user_id: i64, channel_id: &str, message_id: &str) -> crate::error::Result<bool> {
    if let Some(cutoff) = dm_cutoff(state, user_id, channel_id).await? {
        match crate::message_content::message_time(&state.app, channel_id, message_id).await? {
            Some(written) if written >= cutoff => {}
            _ => return Ok(false),
        }
    }
    Ok(match state.app.wdb.get_message_typed(message_id).await? {
        Some(message) => message.channel_id == channel_id && !message.is_deleted,
        None => state.app.session_messages.read().await.get(channel_id)
            .is_some_and(|messages| messages.iter().any(|m| m.get("id").and_then(Value::as_str) == Some(message_id))),
    })
}

/// Why nothing can be done with this message, as the app is told, or `None` when it is there.
/// A lookup that failed is an answer of its own: from "not found" an app learns that the
/// message is gone, and lets go of what somebody wanted to change.
async fn message_missing(state: &SioState, user_id: i64, channel_id: &str, message_id: &str) -> Option<Value> {
    match message_in_channel(state, user_id, channel_id, message_id).await {
        Ok(true) => None,
        Ok(false) => Some(json!({"messageId": message_id, "error": "Message not found in channel"})),
        Err(error) => {
            warn!("[sio] could not look for message {message_id}: {error}");
            Some(json!({"messageId": message_id, "code": "authorization_unavailable", "error": "The message could not be looked up. Nothing was changed."}))
        }
    }
}

/// Check a previously authenticated socket's original bearer against current
/// revocation state. New handshakes still enforce expiration. Established
/// sockets may outlive exp (including healthy calls), but expiration must never
/// hide their original subject/iat from later user or global revocation floors.
/// Invalid signatures/claims fail closed; signed guest credentials use the same
/// rule. Individual-jti entries remain subject to the existing exp+1h pruning
/// limit; unlike user/global floors they are not retained indefinitely.
fn socket_token_revoked_by(token: &str, secret: &str, revocations: &crate::state::RevocationStore) -> bool {
    if token.is_empty() { return true; }
    use jsonwebtoken::{decode, DecodingKey, Validation};
    #[derive(Deserialize)]
    struct C {
        sub: String,
        // Legacy account access tokens may lack a per-token identifier. Their
        // signed subject and issuance time still obey account/global floors.
        #[serde(default)]
        jti: String,
        iat: i64,
        exp: i64,
    }
    let key = DecodingKey::from_secret(secret.as_bytes());
    let mut v = Validation::default();
    // Signature verification and required claims stay enabled. Only temporal
    // expiry is irrelevant to this established-session revocation lookup.
    v.validate_exp = false;
    match decode::<C>(token, &key, &v) {
        Ok(d) => {
            let Ok(sub) = d.claims.sub.parse::<i64>() else { return true; };
            // A negative iat would wrap to u64 inside the floor comparison.
            if sub <= 0 || d.claims.iat < 0 { return true; }
            revocations.is_revoked(&d.claims.jti, sub, d.claims.iat)
                || revocations.from_before_a_restore(sub, d.claims.iat, d.claims.exp, 0)
        }
        Err(_) => true,
    }
}

#[cfg(test)]
mod socket_authentication_tests {
    use super::*;

    const SECRET: &str = "socket-authentication-test-only";

    fn claims() -> Value {
        json!({
            "sub": "7", "username": "fixture", "is_guest": false,
            "token_type": "access", "stepup": false,
            "iat": 1_500_000_000_i64, "exp": 9_999_999_999_i64,
            "jti": "socket-fixture"
        })
    }

    fn signed(claims: &Value, secret: &str) -> String {
        jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            claims,
            &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()),
        )
        .unwrap()
    }

    #[test]
    fn account_and_legacy_access_credentials_keep_their_identity() {
        for is_guest in [false, true] {
            for token_type in [Some("access"), Some(""), None] {
                for stepup in [Some(false), None] {
                    let mut payload = claims();
                    payload["is_guest"] = json!(is_guest);
                    match token_type {
                        Some(kind) => payload["token_type"] = json!(kind),
                        None => {
                            payload.as_object_mut().unwrap().remove("token_type");
                        }
                    }
                    if stepup.is_none() {
                        payload.as_object_mut().unwrap().remove("stepup");
                    }
                    let identity = validate_token_sync(&signed(&payload, SECRET), SECRET).unwrap();
                    assert_eq!(identity.user_id, 7);
                    assert_eq!(identity.username, "fixture");
                    assert_eq!(identity.is_guest, is_guest);
                }
            }
        }
    }

    #[test]
    fn refresh_scoped_and_unknown_credentials_cannot_open_account_sockets() {
        for token_type in ["refresh", "lore", "unknown", "Access"] {
            let mut payload = claims();
            payload["token_type"] = json!(token_type);
            assert_eq!(
                validate_token_sync(&signed(&payload, SECRET), SECRET).unwrap_err(),
                "account access token required",
                "credential type {token_type} must not become an account session"
            );
        }
    }

    #[test]
    fn stepup_credentials_cannot_open_sockets_even_when_the_type_is_access_or_legacy() {
        for token_type in [Some("access"), Some(""), None] {
            let mut payload = claims();
            payload["stepup"] = json!(true);
            match token_type {
                Some(kind) => payload["token_type"] = json!(kind),
                None => {
                    payload.as_object_mut().unwrap().remove("token_type");
                }
            }
            assert_eq!(
                validate_token_sync(&signed(&payload, SECRET), SECRET).unwrap_err(),
                "account access token required"
            );
        }
    }

    #[test]
    fn malformed_credentials_do_not_gain_legacy_access_defaults() {
        for (field, value) in [
            ("token_type", Value::Null),
            ("token_type", json!(7)),
            ("stepup", Value::Null),
            ("stepup", json!("false")),
        ] {
            let mut payload = claims();
            payload[field] = value;
            assert_eq!(
                validate_token_sync(&signed(&payload, SECRET), SECRET).unwrap_err(),
                "invalid token",
                "invalid {field} must fail closed"
            );
        }
    }

    #[test]
    fn access_policy_preserves_signature_expiry_and_subject_validation() {
        assert_eq!(
            validate_token_sync("", SECRET).unwrap_err(),
            "missing token"
        );
        for token in ["malformed.jwt".into(), signed(&claims(), "different-key")] {
            assert_eq!(
                validate_token_sync(&token, SECRET).unwrap_err(),
                "invalid token"
            );
        }
        let mut expired = claims();
        expired["exp"] = json!(1_500_000_100_i64);
        assert_eq!(
            validate_token_sync(&signed(&expired, SECRET), SECRET).unwrap_err(),
            "token expired"
        );
        let mut missing_expiry = claims();
        missing_expiry.as_object_mut().unwrap().remove("exp");
        assert_eq!(
            validate_token_sync(&signed(&missing_expiry, SECRET), SECRET).unwrap_err(),
            "invalid token"
        );
        for subject in ["0", "-7", "not-an-id", "9223372036854775808"] {
            let mut payload = claims();
            payload["sub"] = json!(subject);
            assert_eq!(
                validate_token_sync(&signed(&payload, SECRET), SECRET).unwrap_err(),
                "invalid user id"
            );
        }
    }
}

#[cfg(test)]
mod socket_revocation_tests {
    use super::*;
    use crate::state::RevocationStore;

    const SECRET: &str = "established-socket-revocation-test-only";
    fn claims() -> Value {
        json!({"sub":"7","username":"fixture","is_guest":false,"token_type":"access",
            "iat":1_500_000_000_i64,"exp":1_500_000_100_i64,"jti":"socket-fixture"})
    }
    fn signed(claims: &Value, secret: &str) -> String {
        jsonwebtoken::encode(&jsonwebtoken::Header::default(), claims,
            &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes())).unwrap()
    }

    #[test]
    fn expired_established_credentials_keep_continuity_but_cannot_start_a_new_socket() {
        for is_guest in [false, true] {
            let mut payload = claims(); payload["is_guest"] = json!(is_guest);
            let token = signed(&payload, SECRET);
            assert_eq!(validate_token_sync(&token, SECRET).unwrap_err(), "token expired");
            assert!(!socket_token_revoked_by(&token, SECRET, &RevocationStore::default()),
                "token expiry alone must not tear down an established healthy call");
        }
    }

    #[test]
    fn expired_established_credentials_still_obey_every_retained_revocation_rule() {
        let token = signed(&claims(), SECRET);
        let mut revoked = RevocationStore::default();
        assert!(!socket_token_revoked_by(&token, SECRET, &revoked));
        revoked.user_iat_revoked.insert(7, 1_500_000_001);
        assert!(socket_token_revoked_by(&token, SECRET, &revoked), "later account revocation must not disappear after exp");
        revoked.user_jti_exemptions.insert(7, HashSet::from(["socket-fixture".into()]));
        assert!(!socket_token_revoked_by(&token, SECRET, &revoked), "existing explicit same-session exemption stays valid");
        revoked.epoch = 1_500_000_001;
        assert!(socket_token_revoked_by(&token, SECRET, &revoked), "global revocation overrides the exemption");
        revoked = RevocationStore::default(); revoked.users.insert(7);
        assert!(socket_token_revoked_by(&token, SECRET, &revoked));
        revoked = RevocationStore::default(); revoked.jtis.insert("socket-fixture".into(), u64::MAX);
        assert!(socket_token_revoked_by(&token, SECRET, &revoked), "a retained per-token revocation remains effective");
    }

    #[test]
    fn legacy_missing_jti_preserves_continuity_without_bypassing_account_floors() {
        let mut payload = claims(); payload.as_object_mut().unwrap().remove("jti");
        let token = signed(&payload, SECRET); let mut revoked = RevocationStore::default();
        assert!(!socket_token_revoked_by(&token, SECRET, &revoked));
        revoked.user_iat_revoked.insert(7, 1_500_000_001);
        assert!(socket_token_revoked_by(&token, SECRET, &revoked));
    }

    #[test]
    fn invalid_signature_or_claims_cannot_turn_into_unrevoked_cached_identity() {
        let revoked = RevocationStore::default();
        for token in [String::new(), "malformed.jwt".into(), signed(&claims(), "different-key")] {
            assert!(socket_token_revoked_by(&token, SECRET, &revoked));
        }
        for (field, value) in [("sub", json!("0")), ("sub", json!("-7")), ("sub", json!("not-an-id")),
            ("sub", json!("9223372036854775808")), ("iat", json!(-1)), ("iat", Value::Null), ("jti", json!(7))] {
            let mut payload = claims(); payload[field] = value;
            assert!(socket_token_revoked_by(&signed(&payload, SECRET), SECRET, &revoked), "invalid {field}");
        }
        for field in ["sub", "iat", "exp"] {
            let mut payload = claims(); payload.as_object_mut().unwrap().remove(field);
            assert!(socket_token_revoked_by(&signed(&payload, SECRET), SECRET, &revoked), "missing required {field}");
        }
    }
}

// ---------------------------------------------------------------------------
// Protocol mapping helpers
// ---------------------------------------------------------------------------

#[cfg(test)]
mod socket_event_admission_tests {
    use super::*;
    use crate::{
        api::routes::create_api_router,
        auth_extractor::JwtClaims,
        config::{LoreAddonConfig, ServerConfig, ServerRole},
    };
    use axum::{
        body::{to_bytes, Body},
        http::{Method, Request, StatusCode},
        Router,
    };
    // The same polling reader the integration tests use, not a copy.
    use crate::socket_connect::{read_connect_batch, within_connect_deadline};
    use tower::ServiceExt;
    use wabidb::domain::{ChannelKind, MemberRole};

    #[test]
    fn connect_answer_is_read_from_any_packet_of_a_poll() {
        let answer = r#"40{"sid":"abc"}"#;
        let event = r#"42["hello",1]"#;
        let cases = [
            ("2".to_string(), None, 1, 0),
            (format!("2\u{1e}{answer}"), Some(answer), 1, 0),
            (format!("{answer}\u{1e}2"), Some(answer), 1, 0),
            (answer.to_string(), Some(answer), 0, 0),
            (format!("{event}\u{1e}2\u{1e}{answer}"), Some(answer), 1, 1),
        ];
        let mut wrong = Vec::new();
        for (body, expected, pings, kept) in cases {
            let mut events = Vec::new();
            let read = read_connect_batch(&body, &mut events);
            let (got, seen_pings) = (read.answer, read.pings);
            if (got.as_deref(), seen_pings, events.len()) != (expected, pings, kept) {
                wrong.push(format!(
                    "{body:?}: answer {got:?} pings {seen_pings} events {}, \
                     want answer {expected:?} pings {pings} events {kept}",
                    events.len()
                ));
            }
        }
        assert!(wrong.is_empty(), "misread polls:\n{}", wrong.join("\n"));
    }

    async fn transport(app: &Router, method: Method, path: &str, body: String) -> String {
        let response = tokio::time::timeout(
            Duration::from_secs(5),
            app.clone().oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("content-type", "text/plain;charset=UTF-8")
                    .body(Body::from(body))
                    .unwrap(),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        String::from_utf8(
            to_bytes(response.into_body(), 1024 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap()
    }

    async fn fixture_app() -> (
        tempfile::TempDir,
        Arc<AppState>,
        Router,
        String,
        String,
        JwtClaims,
    ) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        let app_state = Arc::new(
            AppState::new(ServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                data_dir: path.to_string_lossy().into_owned(),
                uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
                jwt_secret: "socket-event-admission-fixture".into(),
                turn_enabled: false,
                turn_uri: None,
                turn_secret: None,
                node_id: "socket-event-test".into(),
                is_primary: true,
                server_role: ServerRole::Authority,
                authority_url: None,
                admin_user_ids: vec![],
                blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
                max_body_size: None,
                mesh_enabled: false,
                mesh_peers: vec![],
                lore: LoreAddonConfig::default(),
            })
            .await
            .unwrap(),
        );
        let uid = app_state
            .wdb
            .create_user("event-owner", None, "registered-hash")
            .await
            .unwrap();
        app_state.wdb.claim_owner(uid).await.unwrap();
        *app_state.owner_user_id.write().await = Some(uid as i64);
        let channel = app_state
            .wdb
            .create_channel("event-admission-canary", ChannelKind::Text, uid, false)
            .await
            .unwrap();
        app_state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
        let now = chrono::Utc::now().timestamp();
        let claims = JwtClaims {
            sub: uid.to_string(),
            username: "event-owner".into(),
            is_guest: false,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        };
        let token = jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(app_state.config.jwt_secret.as_bytes()),
        )
        .unwrap();
        let app = create_api_router(app_state.clone())
            .with_state(app_state.clone())
            .layer(create_socket_layer(app_state.clone()));
        (directory, app_state, app, token, channel, claims)
    }

    /// The hook has one slot shared by every test; wait until the previous
    /// test's connect handler has taken it rather than overwrite it.
    async fn arm_connect_handler_hook(
        sid: String,
        entered: tokio::sync::oneshot::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
    ) {
        let mut armed = Some((sid, entered, release));
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                {
                    let mut slot = CONNECT_HANDLER_TEST_HOOK.lock().unwrap();
                    if slot.is_none() {
                        *slot = armed.take();
                        return;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("another test never released the connect handler hook");
    }

    async fn fixture() -> (
        tempfile::TempDir,
        SioState,
        SocketRef,
        SocketIo,
        String,
        JwtClaims,
    ) {
        let (directory, app_state, app, token, channel, claims) = fixture_app().await;
        let open = transport(
            &app,
            Method::GET,
            "/socket.io/?EIO=4&transport=polling",
            String::new(),
        )
        .await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let path = format!(
            "/socket.io/?EIO=4&transport=polling&sid={}",
            handshake["sid"].as_str().unwrap()
        );
        transport(
            &app,
            Method::POST,
            &path,
            format!("40{}", json!({"token": token})),
        )
        .await;
        // The whole wait for the answer, pings included, fails at the
        // fixture's one deadline.
        let connected = within_connect_deadline(async {
            let mut events = Vec::new();
            loop {
                let body = transport(&app, Method::GET, &path, String::new()).await;
                let read = read_connect_batch(&body, &mut events);
                for _ in 0..read.pings {
                    transport(&app, Method::POST, &path, "3".to_string()).await;
                }
                if let Some(answer) = read.answer {
                    return answer;
                }
            }
        })
        .await;
        assert!(connected.starts_with("40"), "{connected}");
        let io = app_state.socket_io().unwrap();
        let socket = io.sockets().into_iter().next().unwrap();
        let state = SioState {
            app: app_state,
            connected_users: Arc::new(RwLock::new(HashMap::new())),
            voice_channels: Arc::new(RwLock::new(HashMap::new())),
            group_call_sessions: Arc::new(RwLock::new(HashMap::new())),
            breakout_rooms: Arc::new(RwLock::new(HashMap::new())),
            roster_cache: Arc::new(TokioMutex::new(None)),
            event_budgets: Default::default(),
        };
        (directory, state, socket, io, channel, claims)
    }

    /// GRANTS comes before the membership gate everywhere. A closing connection that
    /// waited for GRANTS with the gate in hand would stop the whole server as soon as
    /// somebody held GRANTS and waited for the gate.
    #[tokio::test]
    async fn a_visit_that_ends_does_not_wait_for_grants_with_the_membership_gate() {
        let (directory, app_state, app, _, _, mut claims) = fixture_app().await;
        let guests_get_in = r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#;
        std::fs::write(directory.path().join("admin_policies.json"), guests_get_in).unwrap();
        let guest = app_state.wdb.create_user("Guest_leaving", None, "").await.unwrap();
        claims.sub = guest.to_string();
        claims.is_guest = true;
        let token = jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(app_state.config.jwt_secret.as_bytes()),
        )
        .unwrap();
        let open = transport(&app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let path = format!("/socket.io/?EIO=4&transport=polling&sid={}", handshake["sid"].as_str().unwrap());
        transport(&app, Method::POST, &path, format!("40{}", json!({"token": token}))).await;
        let answer = within_connect_deadline(async {
            loop {
                let read = read_connect_batch(&transport(&app, Method::GET, &path, String::new()).await, &mut Vec::new());
                if let Some(answer) = read.answer { return answer; }
            }
        })
        .await;
        assert!(answer.starts_with("40"), "{answer}");
        transport(&app, Method::POST, &path, "42[\"join\",\"ignored\"]".into()).await;
        let here = |wanted: bool| {
            let state = live_state(&app_state).unwrap();
            async move {
                tokio::time::timeout(Duration::from_secs(10), async {
                    while state.connected_users.read().await.values().any(|user| user.db_user_id == Some(guest as i64)) != wanted {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                })
                .await
                .expect("the connection did not get there");
            }
        };
        here(true).await;

        let grants = crate::api::invites::GRANTS.lock().await;
        app_state.guest_places.visit_ended(guest as i64);
        transport(&app, Method::POST, &path, "41".into()).await;
        here(false).await;
        let gate = tokio::time::timeout(Duration::from_secs(5), app_state.membership_gate.write()).await;
        assert!(gate.is_ok(), "the closing connection kept the gate while it waited for GRANTS");
        drop(gate);
        drop(grants);
        tokio::time::timeout(Duration::from_secs(10), async {
            while app_state.wdb.get_user(guest).await.unwrap().is_some() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the visit did not end");
    }

    #[tokio::test]
    async fn failed_connect_after_authorisation_does_not_hold_the_revocations_lock() {
        let (_directory, app_state, app, token, _, _) = fixture_app().await;
        let open = transport(
            &app,
            Method::GET,
            "/socket.io/?EIO=4&transport=polling",
            String::new(),
        )
        .await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let sid = handshake["sid"].as_str().unwrap().to_string();
        // Park the connect middleware at its revocations read, so the engine
        // close in the same body is processed before authorisation finishes.
        let held = app_state.revocations.clone().write_owned().await;
        transport(
            &app,
            Method::POST,
            &format!("/socket.io/?EIO=4&transport=polling&sid={sid}"),
            format!("40{}\u{1e}1", json!({"token": token})),
        )
        .await;
        drop(held);
        let io = app_state.socket_io().unwrap();
        // The library inserts the authorised socket, then fails to send the
        // connect packet on the closed session; no connect handler runs.
        tokio::time::timeout(Duration::from_secs(5), async {
            while !io.sockets().iter().any(|socket| socket.id.to_string() == sid) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(
            app_state.revocations.try_write().is_ok(),
            "a failed connect kept the revocations read guard"
        );
    }

    #[tokio::test]
    async fn failed_connect_after_authorisation_does_not_leave_an_orphan_socket() {
        let (_directory, app_state, app, token, _, _) = fixture_app().await;
        let open = transport(
            &app,
            Method::GET,
            "/socket.io/?EIO=4&transport=polling",
            String::new(),
        )
        .await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let sid = handshake["sid"].as_str().unwrap().to_string();
        let held = app_state.revocations.clone().write_owned().await;
        transport(
            &app,
            Method::POST,
            &format!("/socket.io/?EIO=4&transport=polling&sid={sid}"),
            format!("40{}\u{1e}1", json!({"token": token})),
        )
        .await;
        drop(held);
        let io = app_state.socket_io().unwrap();
        // The library inserts the authorised socket and then fails to send
        // the connect packet on the closed session...
        tokio::time::timeout(Duration::from_secs(5), async {
            while !io.sockets().iter().any(|socket| socket.id.to_string() == sid) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        // ...so the settle check must close it and take it out of the namespace.
        tokio::time::timeout(CONNECT_SETTLE_TIMEOUT + Duration::from_secs(5), async {
            while io.sockets().iter().any(|socket| socket.id.to_string() == sid) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("an aborted authorised connect left its socket in the namespace");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn join_sent_right_after_connected_is_handled_while_the_connect_step_is_stalled() {
        let (_directory, _app_state, app, token, _, _) = fixture_app().await;
        let open = transport(
            &app,
            Method::GET,
            "/socket.io/?EIO=4&transport=polling",
            String::new(),
        )
        .await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let sid = handshake["sid"].as_str().unwrap().to_string();
        let path = format!("/socket.io/?EIO=4&transport=polling&sid={sid}");
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        arm_connect_handler_hook(sid, entered_tx, release_rx).await;
        transport(
            &app,
            Method::POST,
            &path,
            format!("40{}", json!({"token": token})),
        )
        .await;
        // The library sends the connect packet before its connect handler.
        // The engine's first ping can be queued ahead of it; answer and poll on.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let body = transport(&app, Method::GET, &path, String::new()).await;
                if body.split('\u{1e}').any(|packet| packet.starts_with("40")) {
                    return;
                }
                assert!(
                    body.split('\u{1e}').all(|packet| packet == "2"),
                    "unexpected packets before the connect packet: {body}"
                );
                transport(&app, Method::POST, &path, "3".to_string()).await;
            }
        })
        .await
        .expect("connect packet never arrived");
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("connect handler never reached")
            .unwrap();
        // The POST dispatches the event inline before it answers, so it has
        // been handled or dropped by the time this returns.
        transport(
            &app,
            Method::POST,
            &path,
            r#"42["join","event-owner"]"#.to_string(),
        )
        .await;
        release_tx.send(()).unwrap();
        let init = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let response = app
                    .clone()
                    .oneshot(
                        Request::builder()
                            .method(Method::GET)
                            .uri(&path)
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                let body = String::from_utf8(
                    to_bytes(response.into_body(), 1024 * 1024).await.unwrap().to_vec(),
                )
                .unwrap();
                if body.contains(r#"42["init""#) {
                    return;
                }
                if body.split('\u{1e}').any(|packet| packet == "2") {
                    transport(&app, Method::POST, &path, "3".to_string()).await;
                }
            }
        })
        .await;
        assert!(init.is_ok(), "join sent after the connect packet was dropped");
    }

    #[tokio::test]
    async fn connect_gate_holds_bodies_until_open_and_drops_them_when_closed() {
        let (_directory, state, socket, _, _, _) = fixture().await;
        let operations = state.app.instance_operations.clone();

        install_connect_gate(&socket);
        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = ran.clone();
        let mut held = Box::pin(scoped_socket_event(crate::event_budget::Event::new(crate::event_budget::Kind::Ordinary, "test", &()), operations.clone(), socket.clone(), async move {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        }));
        assert!(futures::poll!(held.as_mut()).is_pending());
        assert!(!ran.load(std::sync::atomic::Ordering::SeqCst), "body ran before the gate opened");
        open_connect_gate(&socket);
        tokio::time::timeout(Duration::from_secs(5), held).await.unwrap();
        assert!(ran.load(std::sync::atomic::Ordering::SeqCst), "body never ran after the gate opened");

        install_connect_gate(&socket);
        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = ran.clone();
        let mut held = Box::pin(scoped_socket_event(crate::event_budget::Event::new(crate::event_budget::Kind::Ordinary, "test", &()), operations, socket.clone(), async move {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        }));
        assert!(futures::poll!(held.as_mut()).is_pending());
        close_connect_gate(&socket);
        tokio::time::timeout(Duration::from_secs(5), held).await.unwrap();
        assert!(!ran.load(std::sync::atomic::Ordering::SeqCst), "body of a closed socket ran");

        open_connect_gate(&socket);
        assert!(!connect_gate_open(&socket).await, "a closed gate reopened");
    }

    #[test]
    fn every_socket_event_body_waits_for_the_connect_gate() {
        let wiring = include_str!("wiring.rs");
        let chunks: Vec<&str> = wiring.split("socket.on(").collect();
        assert!(chunks.len() - 1 >= 98, "expected every handler, found {}", chunks.len() - 1);
        for chunk in &chunks[1..] {
            assert!(
                ["scoped_socket_event(Event::new(", "scoped_socket_event_then(Event::new("].iter().any(|call| chunk.contains(call)) || chunk.contains("connect_gate_open("),
                "handler body does not wait for the connect gate: {}",
                chunk.lines().next().unwrap_or_default()
            );
        }
        // Only the sound and picture of calls go past the budget of the account, and only
        // what the next one replaces may be left out.
        let of = |kind: &str| -> Vec<&str> { chunks[1..].iter().filter(|chunk| chunk.contains(&format!("Kind::{kind},"))).filter_map(|chunk| chunk.split('"').nth(1)).collect() };
        assert_eq!(of("Media"), ["wabidb-media"]);
        assert_eq!(of("Live"), ["typing", "whiteboard:patch", "whiteboard:cursor"]);
        assert_eq!(of("Message"), ["message"]);
        // One place waits for the gate and takes the turn, before the event runs.
        let shared = include_str!("shared.rs");
        let body = |name: &str| shared.split(&format!("fn {name}<")).nth(1).unwrap().split("\n}\n").next().unwrap();
        let run = body("run_scoped_event");
        let place = |what: &str| run.find(what).unwrap_or_else(|| panic!("no {what} in {run}"));
        assert!(place("connect_gate_open(&socket)") < place("ticket.turn()") && place("ticket.turn()") < place("instance_operations::scoped("), "{run}");
        for name in ["scoped_socket_event", "scoped_socket_event_then"] {
            let body = body(name);
            assert!(body.find("enter_event(&socket, &event)").unwrap() < body.find("run_scoped_event(event, entry,").unwrap(), "{body}");
        }
    }

    #[tokio::test]
    async fn recheck_disconnects_an_admitted_socket_whose_token_was_revoked_before_insertion() {
        let (_directory, state, socket, io, _, claims) = fixture().await;
        assert!(io.sockets().iter().any(|admitted| admitted.id == socket.id));
        {
            // A denial whose own sweep ran before this socket was inserted.
            let mut revocations = state.app.revocations.write().await;
            crate::auth_credentials::publish_operation(
                &mut revocations,
                wabidb::projections::auth_revocations::Operation::Token {
                    jti: claims.jti.clone(),
                    expires_at: claims.exp as u64,
                },
            );
        }
        recheck_admitted_socket(socket.clone(), state.clone()).await;
        assert!(
            !io.sockets().iter().any(|admitted| admitted.id == socket.id),
            "the re-check left a revoked socket in the namespace"
        );
    }

    /// Somebody who stops reading keeps the outgoing queue full, and the
    /// library then refuses to disconnect. Ending the sign-in must still end
    /// the connection, whatever ends it.
    #[tokio::test]
    async fn a_client_that_does_not_read_is_still_cut_off_when_its_sign_in_ends() {
        for road in ["sweep", "ban", "event"] {
            let (_directory, app_state, app, token, _, claims) = fixture_app().await;
            let open = transport(&app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
            let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
            let path = format!("/socket.io/?EIO=4&transport=polling&sid={}", handshake["sid"].as_str().unwrap());
            transport(&app, Method::POST, &path, format!("40{}", json!({"token": token}))).await;
            let io = app_state.socket_io().unwrap();
            let socket = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let Some(socket) = io.sockets().into_iter().find(|socket| socket.connected()) {
                        return socket;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
            assert!(connect_gate_open(&socket).await);
            let state = live_state(&app_state).unwrap();
            socket.join("a-private-room");
            let mut waiting = 0;
            while socket.emit("news", &json!({ "n": waiting })).is_ok() {
                waiting += 1;
                assert!(waiting < 10_000, "the queue never filled");
            }
            crate::auth_credentials::publish_operation(
                &mut *app_state.revocations.write().await,
                wabidb::projections::auth_revocations::Operation::Token {
                    jti: claims.jti.clone(),
                    expires_at: claims.exp as u64,
                },
            );
            match road {
                "sweep" => disconnect_revoked_sockets(&io, &app_state.config.jwt_secret, &app_state.revocations).await,
                "ban" => evict_server_user(&io, claims.sub.parse().unwrap()),
                _ => assert!(resolve_identity(&socket, &state).await.is_none()),
            }
            let heard = io.to("a-private-room").sockets().len();
            // The person reads again, so that there is room in the queue.
            transport(&app, Method::GET, &path, String::new()).await;
            tokio::time::timeout(Duration::from_secs(5), async {
                while io.sockets().iter().any(|admitted| admitted.id == socket.id) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("{road}: the connection of an ended sign-in stayed open"));
            assert_eq!(heard, 0, "{road}: the connection still heard its rooms");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connect_handler_rechecks_a_socket_revoked_between_authorisation_and_insertion() {
        let (_directory, app_state, app, token, _, claims) = fixture_app().await;
        let open = transport(
            &app,
            Method::GET,
            "/socket.io/?EIO=4&transport=polling",
            String::new(),
        )
        .await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let sid = handshake["sid"].as_str().unwrap().to_string();
        let path = format!("/socket.io/?EIO=4&transport=polling&sid={sid}");
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        arm_connect_handler_hook(sid.clone(), entered_tx, release_rx).await;
        transport(
            &app,
            Method::POST,
            &path,
            format!("40{}", json!({"token": token})),
        )
        .await;
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("connect handler never reached")
            .unwrap();
        let io = app_state.socket_io().unwrap();
        assert!(
            io.sockets().iter().any(|socket| socket.id.to_string() == sid),
            "the connect handler ran before the socket was inserted"
        );
        {
            // Authorisation has passed. This denial's own sweep is taken to
            // have run before insertion and missed the socket, so none runs
            // here: only the connect handler's re-check can remove it.
            let mut revocations = app_state.revocations.write().await;
            crate::auth_credentials::publish_operation(
                &mut revocations,
                wabidb::projections::auth_revocations::Operation::Token {
                    jti: claims.jti.clone(),
                    expires_at: claims.exp as u64,
                },
            );
        }
        release_tx.send(()).unwrap();
        // No further client event: an idle revoked socket must still leave.
        tokio::time::timeout(Duration::from_secs(5), async {
            while io.sockets().iter().any(|socket| socket.id.to_string() == sid) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("connect handler did not re-check: revoked socket stayed in the namespace");
    }

    #[tokio::test]
    async fn an_event_asks_about_another_sign_in_behind_a_queued_sign_out() {
        let (_directory, state, socket, _io, _channel, _) = fixture().await;
        let app = state.app.clone();
        SOCKET_EVENT_CREDENTIAL.scope(Arc::new(tokio::sync::OnceCell::new()), async {
            let user = resolve_sio_identity(&socket).unwrap().user_id;
            let _held = socket_credential_reader(&app).await.unwrap();
            let mut sign_out = Box::pin(app.revocations.clone().write_owned());
            assert!(futures::poll!(sign_out.as_mut()).is_pending());
            tokio::time::timeout(Duration::from_secs(3), app.is_token_revoked("ai-session", user, chrono::Utc::now().timestamp()))
                .await
                .expect("the event waits for a sign-out that waits for the event");
        }).await;
    }

    #[tokio::test]
    async fn message_waiting_on_retention_keeps_current_credential_until_actual_publication() {
        let (_directory, state, socket, io, channel, _) = fixture().await;
        let app = state.app.clone();
        let _membership = app.membership_gate.clone().read_owned().await;
        let policy = app.retention_policy_lock.write().await;
        // Match the production callback's credential context. The post-gate
        // channel check must reuse its first proof behind a queued denial,
        // rather than acquire a second fair reader while retaining the first.
        let mut callback = Box::pin(SOCKET_EVENT_CREDENTIAL.scope(
            Arc::new(tokio::sync::OnceCell::new()),
            on_message(
                socket,
                json!({
                    "channelId": channel, "text": "credential-canary", "clientMessageId": "credential-canary"
                }),
                state,
                io,
            ),
        ));
        // All preceding identity/channel lookups use ready projection state;
        // this exact handler poll parks at the deliberately held policy mutex.
        assert!(futures::poll!(callback.as_mut()).is_pending());
        assert!(app
            .wdb
            .list_messages_typed(&channel, 100)
            .await
            .unwrap()
            .is_empty());
        let mut denial = Box::pin(app.revocations.clone().write_owned());
        assert!(
            futures::poll!(denial.as_mut()).is_pending(),
            "revocation can finish while an authenticated message waits to publish"
        );
        drop(policy);
        tokio::time::timeout(Duration::from_secs(5), callback)
            .await
            .unwrap();
        let _denial = tokio::time::timeout(Duration::from_secs(5), denial)
            .await
            .unwrap();
        let messages = app.wdb.list_messages_typed(&channel, 100).await.unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "credential-canary");
    }

    /// Runs one event as the live connection does, with its own proof of who sent it.
    async fn event<F: std::future::Future>(callback: F) -> F::Output {
        tokio::time::timeout(
            Duration::from_secs(5),
            SOCKET_EVENT_CREDENTIAL.scope(Arc::new(tokio::sync::OnceCell::new()), callback),
        )
        .await
        .expect("the event must not wait for a save in another room")
    }

    fn message(channel: &str, text: &str) -> Value {
        json!({"channelId": channel, "text": text, "clientMessageId": text})
    }

    /// Every room used to wait for the one save that was going on anywhere on
    /// the server. The rules of a room still cannot change under a save.
    #[tokio::test]
    async fn a_save_in_one_room_does_not_hold_up_another_but_a_rule_change_waits() {
        let (_directory, state, socket, io, channel, _) = fixture().await;
        let app = state.app.clone();
        let elsewhere = app.retention_policy_lock.read().await;
        event(on_message(socket.clone(), message(&channel, "meanwhile"), state.clone(), io.clone())).await;
        assert_eq!(app.wdb.list_messages_typed(&channel, 100).await.unwrap().len(), 1);
        drop(elsewhere);

        // Now nobody holds the lock but a message that waits for its turn.
        let turn = crate::channel_access::publication_gate(&app, &channel).lock().await;
        let mut waiting = Box::pin(event(on_message(socket, message(&channel, "its turn"), state, io)));
        assert!(futures::poll!(waiting.as_mut()).is_pending());
        assert!(futures::poll!(Box::pin(app.retention_policy_lock.write())).is_pending(), "the rules changed under a message");
        drop(turn);
        waiting.await;
        assert_eq!(app.wdb.list_messages_typed(&channel, 100).await.unwrap().len(), 2);
        assert!(app.retention_policy_lock.try_write().is_ok());
    }

    /// The sound of a call, joining it and a mute need the room's gate as well.
    #[tokio::test]
    async fn a_call_waits_for_one_message_of_its_room_and_not_for_all_of_them() {
        let (_directory, state, socket, io, channel, _) = fixture().await;
        let app = state.app.clone();
        let gate = crate::channel_access::publication_gate(&app, &channel);
        let held = gate.lock().await;
        let mut messages: Vec<_> = ["one", "two", "three"]
            .map(|text| Box::pin(event(on_message(socket.clone(), message(&channel, text), state.clone(), io.clone()))))
            .into();
        for sent in &mut messages {
            assert!(futures::poll!(sent.as_mut()).is_pending());
        }
        let sound = async {
            let _gate = gate.lock().await;
            app.wdb.list_messages_typed(&channel, 100).await.unwrap().len()
        };
        tokio::pin!(sound);
        assert!(futures::poll!(sound.as_mut()).is_pending());
        drop(held);
        let (_, stored_before) = tokio::join!(futures::future::join_all(messages), sound);
        assert_eq!(stored_before, 1);
        assert_eq!(app.wdb.list_messages_typed(&channel, 100).await.unwrap().len(), 3);
    }

    /// An edit or a pin may wait behind many messages, and a ban does not wait for them.
    #[tokio::test]
    async fn an_edit_or_a_pin_that_waited_asks_again_whether_it_may() {
        let (_directory, state, socket, io, channel, claims) = fixture().await;
        let app = state.app.clone();
        event(on_message(socket.clone(), message(&channel, "first"), state.clone(), io.clone())).await;
        let id = app.wdb.list_messages_typed(&channel, 1).await.unwrap()[0].message_id.clone();
        let held = crate::channel_access::publication_gate(&app, &channel).lock().await;
        let edit = json!({"channelId": channel, "messageId": id, "newText": "second"});
        let pin = json!({"channelId": channel, "messageId": id});
        let mut edit = Box::pin(event(on_edit_message(socket.clone(), edit, state.clone(), io.clone())));
        let mut pin = Box::pin(event(on_toggle_pin(socket, pin, state, io)));
        assert!(futures::poll!(edit.as_mut()).is_pending() && futures::poll!(pin.as_mut()).is_pending());
        // Nobody can ban the owner, so this one stops being it first.
        *app.owner_user_id.write().await = None;
        let list = app.get_blacklist().await.unwrap();
        list.restrict_channel_by_rule(&channel, claims.sub.parse().unwrap(), "out", None).await.unwrap();
        drop(held);
        tokio::join!(edit, pin);
        assert_eq!(app.wdb.get_message_typed(&id).await.unwrap().unwrap().content, "first");
        assert!(app.wdb.pinned_messages(&channel).await.unwrap().is_empty());
    }

    /// The room was told about an edit, and saw it until the next restart,
    /// although the database had refused it.
    #[tokio::test]
    async fn an_edit_that_could_not_be_saved_changes_nothing() {
        let (_directory, state, socket, io, channel, _) = fixture().await;
        let app = state.app.clone();
        event(on_message(socket.clone(), json!({"channelId": channel, "text": "first", "clientMessageId": "first"}), state.clone(), io.clone())).await;
        let id = app.wdb.list_messages_typed(&channel, 1).await.unwrap()[0].message_id.clone();
        let edit = |text: &str| json!({"channelId": channel, "messageId": id, "newText": text});
        event(on_edit_message(socket.clone(), edit("second"), state.clone(), io.clone())).await;
        app.wdb.engine().fence_local_writer().await.unwrap();
        event(on_edit_message(socket, edit("third"), state, io)).await;
        assert_eq!(app.wdb.get_message_typed(&id).await.unwrap().unwrap().content, "second");
        assert_eq!(app.session_messages.read().await[&channel][0]["text"], "second");
    }

    #[tokio::test]
    async fn callback_reuses_one_credential_reader_behind_a_queued_denial_and_preserves_call_expiry_policy(
    ) {
        let (_directory, state, socket, _, _, mut claims) = fixture().await;
        let app = state.app.clone();
        // Model an already-admitted call whose original signed credential has
        // aged past exp. Fresh handshakes still reject this same credential.
        claims.iat = chrono::Utc::now().timestamp() - 7200;
        claims.exp = chrono::Utc::now().timestamp() - 3600;
        let token = jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(app.config.jwt_secret.as_bytes()),
        )
        .unwrap();
        assert!(validate_token_sync(&token, &app.config.jwt_secret).is_err());
        socket.extensions.insert(AuthToken(token));
        scoped_socket_event(crate::event_budget::Event::new(crate::event_budget::Kind::Ordinary, "test", &()), app.instance_operations.clone(), socket.clone(), async move {
            let _membership = state.app.membership_gate.clone().read_owned().await;
            assert!(resolve_identity(&socket, &state).await.is_some());
            // The temporary identity above has already dropped; the callback
            // context must still own its proof and reuse it on the next check.
            let mut denial = Box::pin(state.app.revocations.clone().write_owned());
            assert!(futures::poll!(denial.as_mut()).is_pending());
            assert!(
                tokio::time::timeout(Duration::from_secs(5), resolve_identity(&socket, &state))
                    .await
                    .unwrap()
                    .is_some(),
                "nested reader waited behind its own denial writer"
            );
            drop(denial);
        })
        .await;
        assert!(
            app.revocations.try_write().is_ok(),
            "callback leaked its credential reader"
        );
    }

    #[tokio::test]
    async fn aborted_callback_keeps_credential_and_membership_through_durable_message_before_revocation(
    ) {
        let (_directory, state, socket, io, channel, claims) = fixture().await;
        let app = state.app.clone();
        let operations = app.instance_operations.clone();
        let (started, started_rx) = tokio::sync::oneshot::channel();
        let (release, release_rx) = tokio::sync::oneshot::channel();
        let message_channel = channel.clone();
        let caller = tokio::spawn(async move {
            scoped_socket_event(crate::event_budget::Event::new(crate::event_budget::Kind::Ordinary, "test", &()), operations, socket.clone(), async move {
                let _membership = state.app.membership_gate.clone().read_owned().await;
                assert!(resolve_identity(&socket, &state).await.is_some());
                started.send(()).unwrap();
                release_rx.await.unwrap();
                // This re-enters identity resolution behind the queued denial
                // writer before submitting the real durable message command.
                on_message(
                    socket,
                    json!({"channelId": message_channel,
                    "text":"owned-credential-canary", "clientMessageId":"owned-credential-canary"}),
                    state,
                    io,
                )
                .await;
            })
            .await;
        });
        tokio::time::timeout(Duration::from_secs(5), started_rx)
            .await
            .unwrap()
            .unwrap();
        assert!(app.membership_gate.try_write().is_err());
        let writer = app.clone();
        let mut denial =
            tokio::spawn(async move { writer.revoke_token_with_exp(claims.jti, claims.exp).await });
        tokio::time::timeout(Duration::from_secs(5), async {
            while app.revocations.try_read().is_ok() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(
            !denial.is_finished(),
            "revocation overtook the admitted callback"
        );
        caller.abort();
        assert!(caller.await.unwrap_err().is_cancelled());
        assert!(app.membership_gate.try_write().is_err());
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), &mut denial)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let messages = app.wdb.list_messages_typed(&channel, 100).await.unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "owned-credential-canary");
        assert!(app
            .session_messages
            .read()
            .await
            .get(&channel)
            .unwrap()
            .iter()
            .any(|message| message["text"] == "owned-credential-canary"));
        let checkpoint =
            tokio::time::timeout(Duration::from_secs(5), app.instance_operations.quiesce())
                .await
                .unwrap()
                .unwrap();
        drop(checkpoint);
    }
}

#[allow(dead_code)]
fn row_to_channel_view(row: &HashMap<String, Value>) -> Value {
    json!({
        "id":        row.get("channel_id").or_else(|| row.get("id")).and_then(|v| v.as_str()).unwrap_or(""),
        "name":      row.get("name").and_then(|v| v.as_str()).unwrap_or(""),
        "createdAt": row.get("created_at").and_then(|v| v.as_i64()).unwrap_or(0),
        "type":      row.get("channel_type").or_else(|| row.get("type")).and_then(|v| v.as_str()).unwrap_or("text"),
        "description": row.get("description").and_then(|v| v.as_str()),
        "members":   row.get("members"),
        "parentChannelId": row.get("parent_channel_id").and_then(|v| v.as_str()),
        "persistMessages": row.get("persist_messages").and_then(|v| v.as_bool()),
        // The sender renders its own optimistic message before the server echo.
        // A covered sticker must stay silent from that first frame.
        "forceSpoiler": row.get("force_spoiler").and_then(Value::as_bool).unwrap_or(false),
        "minRole":   row.get("min_role").and_then(|v| v.as_str()),
        "position":  row.get("position").and_then(|v| v.as_i64()).map(|v| v as i32),
        "parentId":  row.get("parent_id").and_then(|v| v.as_str()),
    })
}

#[allow(dead_code)]
fn highest_role(db_id: Option<i64>, owner_id: Option<i64>) -> &'static str {
    if owner_id.is_some() && db_id == owner_id {
        "owner"
    } else if db_id.is_some() {
        "member"
    } else {
        "guest"
    }
}

/// Snapshot and incremental user views must use the same live RBAC authority
/// as command authorization, not infer every non-owner account to be Member.
/// Role precedence: owner > admin > developer > moderator > artist > member.
/// Artist/Developer are orthogonal workspace tiers (Lore access), never
/// moderation/admin powers — they are read here by exact stored-role match,
/// NOT via the rank-based `has_role` (where every unknown role ranks 0).
async fn effective_user_role(state: &SioState, db_id: Option<i64>, is_registered: bool) -> &'static str {
    let Some(user_id) = db_id.filter(|id| *id > 0) else { return "guest"; };
    if !is_registered { return "guest"; }
    server_role_of(&state.app, user_id).await
}

async fn server_role_of(app: &AppState, user_id: i64) -> &'static str {
    if app.is_owner(user_id).await { return "owner"; }
    if app.is_admin(user_id).await { return "admin"; }
    // Exact stored-role match (not rank-based `has_role`, where every
    // unknown role ranks 0): developer outranks moderator, artist sits
    // below it. Single-role store, so at most one arm fires.
    match app.wdb.get_user_role("default-workspace", user_id as u64).await {
        Ok(Some(stored)) if stored.eq_ignore_ascii_case("developer") => return "developer",
        Ok(Some(stored)) if stored.eq_ignore_ascii_case("artist") => return "artist",
        _ => {}
    }
    if app.has_role(user_id, "Moderator").await { return "mod"; }
    "member"
}

/// After the server changed hands: the open apps of both people, and the lists of the
/// others, show who the owner is now. Ask with no lock held.
pub(crate) async fn publish_new_owner(app: &AppState, io: &SocketIo, former: i64, owner: i64) {
    for user_id in [former, owner] {
        let role = server_role_of(app, user_id).await;
        emit_staff_action(io, user_id, "user-role-updated", &json!({ "dbUserId": user_id, "highestRole": role, "roles": [role] }));
    }
    emit_staff_action(io, owner, "channel-access-policy-updated", &json!({ "roleChangedUserId": owner }));
}

/// Used for serverMembers snapshot — all registered users, status unset (offline by default).
#[allow(dead_code)]
fn row_to_user_view(row: &HashMap<String, Value>, owner_id: Option<i64>) -> Value {
    let db_id = row.get("user_id").and_then(|v| v.as_i64());
    let stable_id = db_id
        .map(|id| format!("user-{}", id))
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let role = highest_role(db_id, owner_id);
    json!({
        "id":          stable_id,
        "username":    row.get("username").and_then(|v| v.as_str()).unwrap_or(""),
        "handle":      row.get("handle").and_then(|v| v.as_str()),
        "color":       row.get("color").and_then(|v| v.as_str()).unwrap_or("#98D8C8"),
        "status":      "offline",
        "dbUserId":    db_id,
        "roles":       [role],
        "highestRole": role,
    })
}

#[allow(dead_code)]
async fn connected_user_to_view(user: &ConnectedUser, _owner_id: Option<i64>, state: &SioState) -> Value {
    connected_user_to_view_with(user, state, None).await
}

/// `guest_media` is what guests may show, if the caller read it already; it is
/// read here for a guest otherwise.
async fn connected_user_to_view_with(user: &ConnectedUser, state: &SioState, guest_media: Option<&crate::api::user::GuestMediaPolicy>) -> Value {
    let (profile_picture, username_font, bio, status_message, is_registered) = if let Some(db_id) = user.db_user_id {
        if db_id > 0 {
            if let Ok(Some(db_user)) = state.app.wdb.get_user(db_id as u64).await {
                (
                    db_user.profile_picture,
                    db_user.username_font.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
                    db_user.bio,
                    db_user.status_message,
                    Some(!db_user.password_hash.is_empty()),
                )
            } else {
                (None, None, None, None, None)
            }
        } else {
            (None, None, None, None, None)
        }
    } else {
        (None, None, None, None, None)
    };

    let role = effective_user_role(state, user.db_user_id, is_registered.unwrap_or(false)).await;
    let (banner_url, overlay_url, overlay_scale, overlay_ox, overlay_oy, profile_page) = if let Some(db_id) = user.db_user_id {
        let stored = state
            .app
            .wdb
            .get_user_layout(db_id as u64)
            .await
            .ok()
            .flatten()
            .and_then(|l| serde_json::from_str::<Value>(&l.layout_json).ok());
        let media = stored
            .and_then(|root| root.get("profile_media").cloned())
            .and_then(|m| m.as_object().cloned())
            .map(crate::api::user::sanitize_stored_profile_media)
            .unwrap_or_default();
        let num = |key: &str, default: f64| -> f64 {
            media.get(key).and_then(|v| v.as_f64()).unwrap_or(default)
        };
        (
            media.get("banner_url").and_then(|v| v.as_str()).map(String::from),
            media.get("overlay_url").and_then(|v| v.as_str()).map(String::from),
            num("overlay_scale", 1.0).clamp(0.5, 3.0),
            num("overlay_offset_x", 0.0).clamp(-200.0, 200.0),
            num("overlay_offset_y", 0.0).clamp(-200.0, 200.0),
            crate::api::profile_page::hint(&media),
        )
    } else {
        (None, None, 1.0, 0.0, 0.0, Value::Null)
    };

    let badges = badges_json_for(state, user.db_user_id.unwrap_or(0)).await;
    let is_bot = match user.db_user_id {
        Some(db_id) if db_id > 0 => state.app.is_bot_user(db_id as u64).await,
        _ => false,
    };

    // Same masking as set-presence: Invisible reads as offline, with no status.
    let invisible = user.presence == UserPresence::Invisible;
    let status_message = if invisible { None } else { status_message };
    let mut view = json!({
        "id":          user.stable_id,
        "username":    user.username,
        "color":       user.color,
        "status":      if invisible { "offline" } else { user.presence.as_str() },
        "handle":      null,
        "profilePicture": profile_picture,
        "bannerUrl":   banner_url,
        "overlayUrl":  overlay_url,
        "overlayScale": overlay_scale,
        "overlayOffsetX": overlay_ox,
        "overlayOffsetY": overlay_oy,
        "profilePage": profile_page,
        "usernameFont": username_font,
        "bio":         bio,
        "statusMessage": status_message,
        "dbUserId":    user.db_user_id,
        "roles":       [role],
        "highestRole": role,
        "badges":      badges,
        "isRegistered": is_registered,
        "isBot": is_bot,
    });
    if is_registered != Some(true) {
        match guest_media {
            Some(policy) => policy.apply_to_view(&mut view),
            None => state.app.guest_media_policy().await.apply_to_view(&mut view),
        }
    }
    view
}

#[allow(dead_code)]
fn voice_participant_to_view(p: &VoiceParticipant) -> Value {
    json!({
        "userId":     p.stable_id,
        "socketId":   p.socket_id,
        "username":   p.username,
        "isMuted":    p.is_muted,
        "isDeafened": p.is_deafened,
        "transmitMode": p.transmit_mode,
        "isListeningOnly": p.is_listening_only,
        "profilePicture": p.profile_picture,
    })
}

#[allow(dead_code)]
fn row_to_message_view(row: &HashMap<String, Value>) -> Value {
    let sender_id = row
        .get("sender_id")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    json!({
        "id":            row.get("message_id").and_then(|v| v.as_str()).unwrap_or(""),
        "user":          row.get("sender_username").and_then(|v| v.as_str()).unwrap_or(""),
        "userId":        sender_id,
        "senderStableId": sender_id,
        "color":         row.get("sender_color").and_then(|v| v.as_str()),
        "text":          row.get("content").and_then(|v| v.as_str()).unwrap_or(""),
        "timestamp":     row.get("created_at").and_then(|v| v.as_i64()).unwrap_or(0),
        "type":          row.get("message_type").and_then(|v| v.as_str()).unwrap_or("text"),
        "encrypted":     row.get("is_encrypted").and_then(|v| v.as_bool()),
        "iv":            row.get("encryption_iv").and_then(|v| v.as_str()),
        "isPinned":      row.get("is_pinned").and_then(|v| v.as_bool()),
        "isEdited":      row.get("is_edited").and_then(|v| v.as_bool()),
        "isSpoiler":     row.get("is_spoiler").and_then(|v| v.as_bool()),
        "replyTo":       row.get("reply_to").and_then(|v| v.as_str()),
    })
}

#[allow(dead_code)]
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[allow(dead_code)]
fn new_message_id(channel_id: &str, username: &str) -> String {
    let rand: u32 = rand::random();
    format!("msg:{}:{}:{}:{:x}", username, channel_id, now_ms(), rand)
}

// ---------------------------------------------------------------------------
// Call helpers
// ---------------------------------------------------------------------------

#[allow(dead_code)]
fn get_my_stable_id(socket: &SocketRef, jwt_secret: &str) -> String {
    if let Some(id) = socket.extensions.get::<SioIdentity>() {
        return format!("user-{}", id.user_id);
    }
    // Fallback for legacy connections without handshake identity.
    let token = socket
        .extensions
        .get::<AuthToken>()
        .map(|t| t.0.clone())
        .unwrap_or_default();
    let uid = user_id_from_token(&token, jwt_secret).unwrap_or(-1);
    if uid > 0 {
        format!("user-{}", uid)
    } else {
        socket.id.to_string()
    }
}

#[allow(dead_code)]
fn is_stable_connected(connected: &HashMap<String, ConnectedUser>, stable_id: &str) -> bool {
    connected.values().any(|u| u.stable_id == stable_id)
}

#[cfg(test)]
mod tests {
    //! WABI_AUDIT_REPORT.md findings #3, #4, #5 — periodic sweep tests.
    //!
    //! The sweep runs in a 60s loop at server startup. These tests assert
    //! the sweep logic itself: empty channels and empty group call
    //! sessions are removed, non-empty ones survive.

    use super::*;
    use std::collections::HashSet;

    #[test]
    fn room_snapshot_carries_force_spoiler_to_the_composer() {
        let mut row = HashMap::new();
        assert_eq!(row_to_channel_view(&row)["forceSpoiler"], false);
        for covered in [true, false] {
            row.insert("force_spoiler".to_owned(), json!(covered));
            assert_eq!(row_to_channel_view(&row)["forceSpoiler"], covered);
        }
    }

    fn test_voice_channels() -> VoiceChannels {
        Arc::new(RwLock::new(HashMap::new()))
    }

    fn test_group_sessions() -> GroupCallSessions {
        Arc::new(RwLock::new(HashMap::new()))
    }

    fn test_connected_users() -> ConnectedUsers {
        Arc::new(RwLock::new(HashMap::new()))
    }

    fn make_user(stable_id: &str, last_seen_micros: i64) -> ConnectedUser {
        ConnectedUser {
            stable_id: stable_id.to_string(),
            db_user_id: None,
            username: stable_id.to_string(),
            color: "#fff".to_string(),
            presence: UserPresence::Active,
            last_seen_micros,
        }
    }

    #[tokio::test]
    async fn sweep_removes_empty_voice_channels() {
        let voice = test_voice_channels();
        // Empty channel — should be removed
        voice.write().await.insert("ch-empty".to_string(), vec![]);
        // Non-empty channel — should survive
        voice.write().await.insert(
            "ch-active".to_string(),
            vec![VoiceParticipant {
                socket_id: "s1".to_string(),
                stable_id: "user-1".to_string(),
                username: "alice".to_string(),
                color: "#fff".to_string(),
                is_muted: false,
                is_deafened: false,
                transmit_mode: "primary".to_string(),
                is_listening_only: false,
                profile_picture: None,
            }],
        );

        let groups = test_group_sessions();
        let users = test_connected_users();
        let (u_removed, v_removed, g_removed) =
            sweep_stale_state(&users, &voice, &groups).await;

        assert_eq!(u_removed, 0);
        assert_eq!(v_removed, 1);
        assert_eq!(g_removed, 0);
        let after = voice.read().await;
        assert_eq!(after.len(), 1);
        assert!(after.contains_key("ch-active"));
        assert!(!after.contains_key("ch-empty"));
    }

    #[tokio::test]
    async fn sweep_removes_empty_group_call_sessions() {
        let groups = test_group_sessions();
        // Session with no connected participants — should be removed
        let mut invited = HashMap::new();
        invited.insert("user-1".to_string(), OpenRing::new(json!({})));
        groups.write().await.insert(
            "ch-dead".to_string(),
            GroupCallSession {
                channel_id: "ch-dead".to_string(),
                channel_name: "dead call".to_string(),
                initiator_stable_id: "user-1".to_string(),
                is_video_call: false,
                has_ever_established: false,
                last_invite_sender_id: "user-1".to_string(),
                invited_participants: invited,
                connected_participants: GroupCallParticipants::default(),
            },
        );
        // Active session — should survive
        let mut connected = GroupCallParticipants::default();
        connected.join("user-2", "sock-2");
        groups.write().await.insert(
            "ch-active".to_string(),
            GroupCallSession {
                channel_id: "ch-active".to_string(),
                channel_name: "active call".to_string(),
                initiator_stable_id: "user-2".to_string(),
                is_video_call: false,
                has_ever_established: true,
                last_invite_sender_id: "user-2".to_string(),
                invited_participants: HashMap::from([("user-2".to_string(), OpenRing::new(json!({})))]),
                connected_participants: connected,
            },
        );

        let voice = test_voice_channels();
        let users = test_connected_users();
        let (u_removed, v_removed, g_removed) =
            sweep_stale_state(&users, &voice, &groups).await;

        assert_eq!(u_removed, 0);
        assert_eq!(v_removed, 0);
        assert_eq!(g_removed, 1);
        let after = groups.read().await;
        assert_eq!(after.len(), 1);
        assert!(after.contains_key("ch-active"));
        assert!(!after.contains_key("ch-dead"));
    }

    #[tokio::test]
    async fn sweep_removes_stale_connected_users_keeps_fresh() {
        let users = test_connected_users();
        // Stale: 10 minutes ago
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_micros() as i64)
            .unwrap_or(0);
        let stale = now - 10 * 60 * 1_000_000;
        let fresh = now;
        users.write().await.insert(
            "sock-stale".to_string(),
            make_user("user-stale", stale),
        );
        users.write().await.insert(
            "sock-fresh".to_string(),
            make_user("user-fresh", fresh),
        );
        assert_eq!(users.read().await.len(), 2);

        let voice = test_voice_channels();
        let groups = test_group_sessions();
        let (u_removed, v_removed, g_removed) =
            sweep_stale_state(&users, &voice, &groups).await;

        assert_eq!(u_removed, 1);
        assert_eq!(v_removed, 0);
        assert_eq!(g_removed, 0);
        let after = users.read().await;
        assert_eq!(after.len(), 1);
        assert!(after.contains_key("sock-fresh"));
        assert!(!after.contains_key("sock-stale"));
    }
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------
