// Watch together: Socket.IO admission, presence and control. State lives in
// `crate::watch_together` and is never written to the database.

fn watch_error(socket: &SocketRef, channel_id: &str, error: &str) {
    let _ = socket.emit("watch-error", &json!({ "channelId": channel_id, "error": error }));
}

async fn watch_channel_ok(state: &SioState, channel_id: &str) -> Result<(), &'static str> {
    let channel = state.app.wdb.get_channel(channel_id).await.map_err(|_| "Channel could not be read")?;
    let Some(channel) = channel else { return Err("Channel not found") };
    match channel.channel_kind {
        wabidb::domain::ChannelKind::Text | wabidb::domain::ChannelKind::Voice => Ok(()),
        wabidb::domain::ChannelKind::Dm | wabidb::domain::ChannelKind::GroupDm => {
            Err("Watch together is not offered in private chats")
        }
        _ => Err("Watch together is for text and voice channels"),
    }
}

async fn require_watch_open(socket: &SocketRef, state: &SioState, channel_id: &str) -> Option<SocketIdentity> {
    let identity = require_socket_channel(socket, state, channel_id, "watch-error").await?;
    if let Err(error) = watch_channel_ok(state, channel_id).await {
        watch_error(socket, channel_id, error);
        return None;
    }
    Some(identity)
}

async fn require_watch_write(socket: &SocketRef, state: &SioState, channel_id: &str) -> Option<SocketIdentity> {
    let identity = require_watch_open(socket, state, channel_id).await?;
    if crate::channel_access::require_unrestricted(&state.app, identity.user_id, channel_id).await.is_err() {
        watch_error(socket, channel_id, crate::channel_access::MUTED_TEXT);
        return None;
    }
    Some(identity)
}

async fn watch_staff(state: &SioState, user_id: i64) -> bool {
    matches!(state.app.staff_rank(user_id).await, Some(rank) if rank >= 1)
}

async fn emit_watch_notice(io: &SocketIo, state: &SioState, channel_id: &str, notice: &Value) {
    emit_voice_roster(io, &state.app, &[channel_id], None, "watch-notice", notice).await;
}

async fn emit_watch_state(io: &SocketIo, state: &SioState, room: &crate::watch_together::WatchRoom, force: bool) {
    let payload = room.state();
    let sockets: Vec<String> = room.viewers.values().flat_map(|viewer| viewer.sockets.iter().cloned()).collect();
    let wait = {
        let rooms = crate::watch_together::rooms();
        let mut rooms = rooms.write().await;
        let Some(live) = rooms.get_mut(&room.channel_id) else { return };
        if !force && live.last_broadcast.elapsed() < crate::watch_together::BROADCAST_GAP {
            live.pending = true;
            Some(crate::watch_together::BROADCAST_GAP.saturating_sub(live.last_broadcast.elapsed()))
        } else {
            live.pending = false;
            live.last_broadcast = Instant::now();
            None
        }
    };
    if let Some(wait) = wait {
        let io = io.clone();
        let state = state.clone();
        let channel_id = room.channel_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            let rooms = crate::watch_together::rooms();
            let snapshot = {
                let rooms = rooms.read().await;
                rooms.get(&channel_id).cloned()
            };
            if let Some(snapshot) = snapshot {
                if snapshot.pending {
                    emit_watch_state(&io, &state, &snapshot, true).await;
                }
            }
        });
        return;
    }
    for socket_id in sockets {
        let _ = io.to(socket_id).emit("watch-state", &payload).await;
    }
    emit_watch_notice(io, state, &room.channel_id, &room.notice()).await;
}

async fn with_watch_room<F>(channel_id: &str, change: F) -> Option<crate::watch_together::WatchRoom>
where
    F: FnOnce(&mut crate::watch_together::WatchRoom),
{
    let rooms = crate::watch_together::rooms();
    let mut rooms = rooms.write().await;
    crate::watch_together::drop_idle(&mut rooms, crate::watch_together::IDLE);
    let room = rooms.entry(channel_id.to_string()).or_insert_with(|| crate::watch_together::WatchRoom::new(channel_id.to_string()));
    change(room);
    Some(room.clone())
}

pub async fn watch_drop_idle() {
    let rooms = crate::watch_together::rooms();
    let mut rooms = rooms.write().await;
    crate::watch_together::drop_idle(&mut rooms, crate::watch_together::IDLE);
}

pub async fn watch_leave_socket(io: &SocketIo, state: &SioState, user_id: i64, socket_id: &str) {
    let rooms = crate::watch_together::rooms();
    let changed: Vec<crate::watch_together::WatchRoom> = {
        let mut rooms = rooms.write().await;
        let mut changed = Vec::new();
        for room in rooms.values_mut() {
            if room.leave_socket(user_id, socket_id) {
                changed.push(room.clone());
            }
        }
        changed
    };
    for room in changed {
        emit_watch_state(io, state, &room, true).await;
    }
}

pub async fn watch_evict_account(io: &SocketIo, state: &AppState, channel_id: &str, user_id: i64) {
    let rooms = crate::watch_together::rooms();
    let snapshot = {
        let mut rooms = rooms.write().await;
        rooms.get_mut(channel_id).and_then(|room| room.leave_account(user_id).then(|| room.clone()))
    };
    if let Some(room) = snapshot {
        let payload = room.state();
        for viewer in room.viewers.values() {
            for socket_id in &viewer.sockets {
                let _ = io.to(socket_id.clone()).emit("watch-state", &payload).await;
            }
        }
        emit_voice_roster(io, state, &[channel_id], None, "watch-notice", &room.notice()).await;
        for device in io.sockets() {
            if device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id) {
                let _ = device.emit("watch-gone", &json!({ "channelId": channel_id }));
            }
        }
    }
}

pub async fn watch_notices_for(visible: &std::collections::HashSet<String>) -> Value {
    let rooms = crate::watch_together::rooms();
    let rooms = rooms.read().await;
    let mut map = serde_json::Map::new();
    for (channel_id, room) in rooms.iter() {
        if room.current.is_some() && visible.contains(channel_id) {
            map.insert(channel_id.clone(), room.notice());
        }
    }
    Value::Object(map)
}

fn channel_id_of(data: &Value) -> Option<String> {
    data.get("channelId").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_string)
}

async fn on_watch_join(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = channel_id_of(&data) else { return };
    let Some(identity) = require_watch_open(&socket, &state, &channel_id).await else { return };
    let _channel = crate::channel_access::publication_gate(&state.app, &channel_id).lock().await;
    if require_watch_open(&socket, &state, &channel_id).await.is_none() { return; }
    let room = with_watch_room(&channel_id, |room| {
        room.join(identity.user_id, identity.username.clone(), socket.id.to_string());
    }).await;
    if let Some(room) = room {
        let _ = socket.emit("watch-state", &room.state());
        emit_watch_state(&io, &state, &room, true).await;
    }
}

async fn on_watch_leave(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = channel_id_of(&data) else { return };
    let Some(identity) = resolve_identity(&socket, &state).await else { return };
    let rooms = crate::watch_together::rooms();
    let snapshot = {
        let mut rooms = rooms.write().await;
        rooms.get_mut(&channel_id).and_then(|room| room.leave_socket(identity.user_id, &socket.id.to_string()).then(|| room.clone()).or_else(|| Some(room.clone())))
    };
    if let Some(room) = snapshot {
        let _ = socket.emit("watch-left", &json!({ "channelId": channel_id }));
        emit_watch_state(&io, &state, &room, true).await;
    }
}

async fn on_watch_add(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = channel_id_of(&data) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let Some(video_id) = data.get("videoId").and_then(Value::as_str).and_then(crate::watch_together::youtube_id) else {
        watch_error(&socket, &channel_id, "Only a YouTube video id is accepted");
        return;
    };
    let title = crate::watch_together::clip_title(data.get("title").and_then(Value::as_str).unwrap_or(""));
    let title = if title.is_empty() { video_id.clone() } else { title };
    let rooms = crate::watch_together::rooms();
    let result = {
        let mut rooms = rooms.write().await;
        crate::watch_together::drop_idle(&mut rooms, crate::watch_together::IDLE);
        let room = rooms.entry(channel_id.clone()).or_insert_with(|| crate::watch_together::WatchRoom::new(channel_id.clone()));
        if !room.owns(identity.user_id) {
            room.join(identity.user_id, identity.username.clone(), socket.id.to_string());
        }
        room.add(video_id, title, identity.user_id, identity.username.clone()).map(|started| (started, room.clone()))
    };
    match result {
        Ok((_, room)) => emit_watch_state(&io, &state, &room, true).await,
        Err(error) => watch_error(&socket, &channel_id, error),
    }
}

async fn on_watch_remove(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = channel_id_of(&data) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let Some(item_id) = data.get("itemId").and_then(Value::as_str).map(str::to_string) else { return };
    let staff = watch_staff(&state, identity.user_id).await;
    let rooms = crate::watch_together::rooms();
    let result = {
        let mut rooms = rooms.write().await;
        match rooms.get_mut(&channel_id) {
            Some(room) if room.owns(identity.user_id) => room.remove_item(&item_id, identity.user_id, staff).map(|_| room.clone()),
            Some(_) => Err("Join first"),
            None => Err("Nothing is playing"),
        }
    };
    match result {
        Ok(room) => emit_watch_state(&io, &state, &room, true).await,
        Err(error) => watch_error(&socket, &channel_id, error),
    }
}

async fn on_watch_move(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = channel_id_of(&data) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let Some(item_id) = data.get("itemId").and_then(Value::as_str).map(str::to_string) else { return };
    let to = data.get("toIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
    let rooms = crate::watch_together::rooms();
    let result = {
        let mut rooms = rooms.write().await;
        match rooms.get_mut(&channel_id) {
            Some(room) if room.can_control(identity.user_id) || room.owns(identity.user_id) && room.control == crate::watch_together::Control::Everybody => {
                room.move_item(&item_id, to).map(|_| room.clone())
            }
            Some(room) if room.owns(identity.user_id) && watch_staff(&state, identity.user_id).await => {
                room.move_item(&item_id, to).map(|_| room.clone())
            }
            Some(_) => Err("You cannot move the queue"),
            None => Err("Nothing is playing"),
        }
    };
    match result {
        Ok(room) => emit_watch_state(&io, &state, &room, true).await,
        Err(error) => watch_error(&socket, &channel_id, error),
    }
}

enum PlayAction { Play, Pause, Seek, Skip }

async fn on_watch_control(socket: SocketRef, data: Value, state: SioState, io: SocketIo, action: PlayAction) {
    let Some(channel_id) = channel_id_of(&data) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let position = data.get("positionSec").and_then(Value::as_f64);
    let rooms = crate::watch_together::rooms();
    let result = {
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(&channel_id) else {
            watch_error(&socket, &channel_id, "Nothing is playing");
            return;
        };
        if !room.owns(identity.user_id) {
            Err("Join first")
        } else if room.control == crate::watch_together::Control::Vote {
            let name = match action { PlayAction::Play => "play", PlayAction::Pause => "pause", PlayAction::Seek => "seek", PlayAction::Skip => "skip" };
            room.start_vote(identity.user_id, name.into(), position);
            Ok(room.clone())
        } else if !room.can_control(identity.user_id) {
            Err("You cannot control this")
        } else {
            let now = crate::watch_together::now_ms();
            match action {
                PlayAction::Play => room.clock.play(now, position.map(crate::watch_together::sec_to_ms)),
                PlayAction::Pause => room.clock.pause(now, position.map(crate::watch_together::sec_to_ms)),
                PlayAction::Seek => {
                    let Some(position) = position else { return };
                    room.clock.seek(now, crate::watch_together::sec_to_ms(position));
                }
                PlayAction::Skip => room.skip(),
            }
            Ok(room.clone())
        }
    };
    match result {
        Ok(room) => emit_watch_state(&io, &state, &room, true).await,
        Err(error) => watch_error(&socket, &channel_id, error),
    }
}

async fn on_watch_ended(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = channel_id_of(&data) else { return };
    let Some(identity) = require_watch_open(&socket, &state, &channel_id).await else { return };
    let Some(video_id) = data.get("videoId").and_then(Value::as_str).and_then(crate::watch_together::youtube_id) else { return };
    let rooms = crate::watch_together::rooms();
    let snapshot = {
        let mut rooms = rooms.write().await;
        rooms.get_mut(&channel_id).and_then(|room| {
            if room.owns(identity.user_id) && room.ended(&video_id) { Some(room.clone()) } else { None }
        })
    };
    if let Some(room) = snapshot {
        emit_watch_state(&io, &state, &room, true).await;
    }
}

async fn on_watch_mode(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = channel_id_of(&data) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let Some(mode) = data.get("mode").and_then(Value::as_str).and_then(crate::watch_together::Control::parse) else {
        watch_error(&socket, &channel_id, "Unknown control");
        return;
    };
    let rooms = crate::watch_together::rooms();
    let result = {
        let mut rooms = rooms.write().await;
        match rooms.get_mut(&channel_id) {
            Some(room) if room.owns(identity.user_id) && (room.control == crate::watch_together::Control::Everybody || room.can_control(identity.user_id) || room.starter_id == Some(identity.user_id)) => {
                room.control = mode;
                if mode != crate::watch_together::Control::Vote { room.vote = None; }
                if mode == crate::watch_together::Control::Starter && room.starter_id.is_none() {
                    room.starter_id = Some(identity.user_id);
                    room.starter_name = identity.username.clone();
                }
                Ok(room.clone())
            }
            Some(_) => Err("You cannot change who controls this"),
            None => Err("Nothing is playing"),
        }
    };
    match result {
        Ok(room) => emit_watch_state(&io, &state, &room, true).await,
        Err(error) => watch_error(&socket, &channel_id, error),
    }
}

async fn on_watch_vote(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = channel_id_of(&data) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let approve = data.get("approve").and_then(Value::as_bool).unwrap_or(false);
    let rooms = crate::watch_together::rooms();
    let result = {
        let mut rooms = rooms.write().await;
        match rooms.get_mut(&channel_id) {
            Some(room) if room.owns(identity.user_id) && room.control == crate::watch_together::Control::Vote => {
                room.cast_vote(identity.user_id, approve);
                Ok(room.clone())
            }
            Some(_) => Err("There is no vote"),
            None => Err("Nothing is playing"),
        }
    };
    match result {
        Ok(room) => emit_watch_state(&io, &state, &room, true).await,
        Err(error) => watch_error(&socket, &channel_id, error),
    }
}
