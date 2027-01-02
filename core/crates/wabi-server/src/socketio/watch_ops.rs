// Watch together: Socket.IO admission, presence and control. State lives on
// this process's AppState and is never written to the database.

fn watch_error(socket: &SocketRef, channel_id: &str, code: &str) {
    let _ = socket.emit("watch-error", &json!({ "channelId": channel_id, "code": code }));
}

async fn watch_channel_ok(state: &SioState, channel_id: &str) -> Result<(), &'static str> {
    let channel = state.app.wdb.get_channel(channel_id).await.map_err(|_| "unreadable")?;
    let Some(channel) = channel else { return Err("missing") };
    match channel.channel_kind {
        wabidb::domain::ChannelKind::Text | wabidb::domain::ChannelKind::Voice => Ok(()),
        wabidb::domain::ChannelKind::Dm | wabidb::domain::ChannelKind::GroupDm => Err("private"),
        _ => Err("wrong_kind"),
    }
}

async fn require_watch_open(socket: &SocketRef, state: &SioState, channel_id: &str) -> Option<SocketIdentity> {
    let identity = require_socket_channel(socket, state, channel_id, "watch-error").await?;
    if let Err(code) = watch_channel_ok(state, channel_id).await {
        watch_error(socket, channel_id, code);
        return None;
    }
    Some(identity)
}

async fn require_watch_write(socket: &SocketRef, state: &SioState, channel_id: &str) -> Option<SocketIdentity> {
    let identity = require_watch_open(socket, state, channel_id).await?;
    if crate::channel_access::require_contribution(&state.app, identity.user_id, false, channel_id).await.is_err() {
        watch_error(socket, channel_id, "cannot_write");
        return None;
    }
    Some(identity)
}

async fn watch_staff(state: &SioState, user_id: i64) -> bool {
    matches!(state.app.staff_rank(user_id).await, Some(rank) if rank >= 1)
}

fn rooms(app: &AppState) -> crate::watch_together::WatchRooms {
    crate::watch_together::rooms_of(app)
}

async fn emit_watch_notice(io: &SocketIo, state: &SioState, channel_id: &str, notice: &Value) {
    let encoded = notice.to_string();
    {
        let rooms = rooms(&state.app);
        let mut rooms = rooms.write().await;
        if let Some(room) = rooms.get_mut(channel_id) {
            if room.last_notice.as_deref() == Some(encoded.as_str()) {
                return;
            }
            room.last_notice = Some(encoded);
        }
    }
    emit_voice_roster(io, &state.app, &[channel_id], None, "watch-notice", notice).await;
}

async fn push_watch_state(io: &SocketIo, room: &crate::watch_together::WatchRoom) {
    let payload = room.state();
    let sockets: Vec<String> = room.viewers.values().flat_map(|viewer| viewer.sockets.iter().cloned()).collect();
    for socket_id in sockets {
        let _ = io.to(socket_id).emit("watch-state", &payload).await;
    }
}

async fn emit_watch_state(io: &SocketIo, state: &SioState, room: &crate::watch_together::WatchRoom, force: bool) {
    let wait = {
        let rooms = rooms(&state.app);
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
        let app = state.app.clone();
        let channel_id = room.channel_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            let rooms = rooms(&app);
            let snapshot = {
                let mut rooms = rooms.write().await;
                let Some(live) = rooms.get_mut(&channel_id) else { return };
                if !live.pending { return; }
                live.pending = false;
                live.last_broadcast = Instant::now();
                live.clone()
            };
            push_watch_state(&io, &snapshot).await;
        });
        return;
    }
    push_watch_state(io, room).await;
}

async fn after_watch_change(io: &SocketIo, state: &SioState, channel_id: &str, force: bool) {
    let rooms = rooms(&state.app);
    let snapshot = {
        let rooms = rooms.read().await;
        rooms.get(channel_id).cloned()
    };
    let Some(room) = snapshot else {
        emit_watch_notice(io, state, channel_id, &json!({ "channelId": channel_id, "running": false })).await;
        return;
    };
    emit_watch_state(io, state, &room, force).await;
    emit_watch_notice(io, state, channel_id, &room.notice()).await;
}

fn may_control(room: &crate::watch_together::WatchRoom, user_id: i64, _staff: bool) -> bool {
    match room.control {
        crate::watch_together::Control::Everybody => true,
        crate::watch_together::Control::Starter => room.starter_id == Some(user_id),
        crate::watch_together::Control::Vote => false,
    }
}

async fn on_watch_time(socket: SocketRef, data: Value, ack: AckSender) {
    let _ = socket;
    let t0 = data.get("t0").cloned().unwrap_or(Value::Null);
    let _ = ack.send(&json!({ "t0": t0, "serverTimeMs": crate::watch_together::now_ms() }));
}

async fn on_watch_join(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str).map(str::to_string) else { return };
    let Some(identity) = require_watch_open(&socket, &state, &channel_id).await else { return };
    let username = identity.username.clone();
    let rooms = rooms(&state.app);
    let snapshot = {
        let mut rooms = rooms.write().await;
        let room = rooms.entry(channel_id.clone()).or_insert_with(|| crate::watch_together::WatchRoom::new(channel_id.clone()));
        room.join(identity.user_id, username, socket.id.to_string());
        room.clone()
    };
    let _ = socket.join(format!("watch:{channel_id}"));
    let _ = socket.emit("watch-state", &snapshot.state());
    emit_watch_notice(&io, &state, &channel_id, &snapshot.notice()).await;
}

async fn on_watch_leave(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str).map(str::to_string) else { return };
    let Some(identity) = resolve_identity(&socket, &state).await else { return };
    let rooms = rooms(&state.app);
    {
        let mut rooms = rooms.write().await;
        if let Some(room) = rooms.get_mut(&channel_id) {
            room.leave_socket(identity.user_id, &socket.id.to_string());
        }
    }
    let _ = socket.leave(format!("watch:{channel_id}"));
    let _ = socket.emit("watch-left", &json!({ "channelId": channel_id }));
    after_watch_change(&io, &state, &channel_id, false).await;
}

async fn on_watch_add(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str).map(str::to_string) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let Some(video_id) = data.get("videoId").and_then(Value::as_str).and_then(crate::watch_together::youtube_id) else {
        watch_error(&socket, &channel_id, "bad_id");
        return;
    };
    let title = crate::watch_together::clip_title(data.get("title").and_then(Value::as_str).unwrap_or(""));
    let username = identity.username.clone();
    let rooms = rooms(&state.app);
    let result = {
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(&channel_id) else {
            watch_error(&socket, &channel_id, "join_first");
            return;
        };
        if !room.viewers.contains_key(&identity.user_id) {
            watch_error(&socket, &channel_id, "join_first");
            return;
        }
        room.add(video_id, title, identity.user_id, username)
    };
    if let Err(code) = result {
        watch_error(&socket, &channel_id, code);
        return;
    }
    after_watch_change(&io, &state, &channel_id, false).await;
}

async fn on_watch_remove(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str).map(str::to_string) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let Some(item_id) = data.get("itemId").and_then(Value::as_str) else { return };
    let staff = watch_staff(&state, identity.user_id).await;
    let rooms = rooms(&state.app);
    let result = {
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(&channel_id) else { return };
        room.remove_item(item_id, identity.user_id, staff)
    };
    if let Err(code) = result {
        watch_error(&socket, &channel_id, code);
        return;
    }
    after_watch_change(&io, &state, &channel_id, false).await;
}

async fn on_watch_move(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str).map(str::to_string) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let Some(item_id) = data.get("itemId").and_then(Value::as_str) else { return };
    let to = data.get("to").and_then(Value::as_u64).unwrap_or(0) as usize;
    let rooms = rooms(&state.app);
    let result = {
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(&channel_id) else { return };
        if !room.viewers.contains_key(&identity.user_id) { return; }
        room.move_item(item_id, to)
    };
    if let Err(code) = result {
        watch_error(&socket, &channel_id, code);
        return;
    }
    after_watch_change(&io, &state, &channel_id, false).await;
}

async fn apply_or_vote(
    socket: &SocketRef,
    state: &SioState,
    io: &SocketIo,
    channel_id: &str,
    user_id: i64,
    action: &str,
    position_sec: Option<f64>,
) {
    let staff = watch_staff(state, user_id).await;
    let rooms = rooms(&state.app);
    let outcome = {
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(channel_id) else { return };
        if !room.viewers.contains_key(&user_id) { return; }
        if room.control == crate::watch_together::Control::Vote {
            room.start_vote(user_id, action.to_string(), position_sec, None)
        } else if may_control(room, user_id, staff) {
            let now = crate::watch_together::now_ms();
            match action {
                "play" => room.clock.play(now, position_sec.map(crate::watch_together::sec_to_ms)),
                "pause" => room.clock.pause(now, position_sec.map(crate::watch_together::sec_to_ms)),
                "seek" => {
                    if let Some(position) = position_sec {
                        room.clock.seek(now, crate::watch_together::sec_to_ms(position));
                    }
                }
                "skip" => room.skip(),
                _ => {}
            }
            Ok(())
        } else {
            Err("not_allowed")
        }
    };
    if let Err(code) = outcome {
        watch_error(socket, channel_id, code);
        return;
    }
    after_watch_change(io, state, channel_id, false).await;
}

enum PlayAction { Play, Pause, Seek, Skip }

async fn on_watch_control(socket: SocketRef, data: Value, state: SioState, io: SocketIo, action: PlayAction) {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str).map(str::to_string) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let name = match action { PlayAction::Play => "play", PlayAction::Pause => "pause", PlayAction::Seek => "seek", PlayAction::Skip => "skip" };
    let position = data.get("positionSec").and_then(Value::as_f64);
    apply_or_vote(&socket, &state, &io, &channel_id, identity.user_id, name, position).await;
}

async fn on_watch_ended(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str).map(str::to_string) else { return };
    let Some(identity) = require_watch_open(&socket, &state, &channel_id).await else { return };
    let Some(item_id) = data.get("itemId").and_then(Value::as_str) else { return };
    let staff = watch_staff(&state, identity.user_id).await;
    let rooms = rooms(&state.app);
    let changed = {
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(&channel_id) else { return };
        if !room.viewers.contains_key(&identity.user_id) { return; }
        let control = may_control(room, identity.user_id, staff)
            || (room.control == crate::watch_together::Control::Vote && (room.starter_id == Some(identity.user_id) || staff));
        match room.ended(item_id, identity.user_id, control) {
            Ok(changed) => changed,
            Err(_) => false,
        }
    };
    if changed {
        after_watch_change(&io, &state, &channel_id, false).await;
    }
}

async fn on_watch_mode(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str).map(str::to_string) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let Some(mode) = data.get("mode").and_then(Value::as_str).and_then(crate::watch_together::Control::parse) else {
        watch_error(&socket, &channel_id, "unknown_control");
        return;
    };
    let staff = watch_staff(&state, identity.user_id).await;
    let rooms = rooms(&state.app);
    let outcome = {
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(&channel_id) else { return };
        if !room.viewers.contains_key(&identity.user_id) { return; }
        if room.may_change_mode(identity.user_id, staff) {
            room.control = mode;
            room.vote = None;
            Ok(())
        } else if room.control == crate::watch_together::Control::Vote {
            room.start_vote(identity.user_id, "mode".into(), None, Some(mode.as_str().into()))
        } else {
            Err("not_allowed")
        }
    };
    if let Err(code) = outcome {
        watch_error(&socket, &channel_id, code);
        return;
    }
    after_watch_change(&io, &state, &channel_id, false).await;
}

async fn on_watch_vote(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = data.get("channelId").and_then(Value::as_str).map(str::to_string) else { return };
    let Some(identity) = require_watch_write(&socket, &state, &channel_id).await else { return };
    let approve = data.get("yes").and_then(Value::as_bool).or_else(|| data.get("approve").and_then(Value::as_bool)).unwrap_or(false);
    let rooms = rooms(&state.app);
    {
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(&channel_id) else { return };
        if !room.viewers.contains_key(&identity.user_id) { return; }
        room.cast_vote(identity.user_id, approve);
    }
    after_watch_change(&io, &state, &channel_id, false).await;
}

pub async fn watch_evict_account(io: &SocketIo, state: &AppState, channel_id: &str, user_id: i64) {
    let rooms = rooms(state);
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

pub async fn watch_evict_denied(io: &SocketIo, state: &AppState, channel_id: &str, socket_ids: &std::collections::HashSet<String>) {
    let mut users = std::collections::HashSet::new();
    for device in io.sockets() {
        if socket_ids.contains(&device.id.to_string()) {
            if let Some(identity) = device.extensions.get::<SioIdentity>() {
                users.insert(identity.user_id);
            }
        }
    }
    for user_id in users {
        watch_evict_account(io, state, channel_id, user_id).await;
    }
}

pub async fn watch_timeout_user(state: &AppState, user_id: i64) {
    let Some(io) = state.socket_io() else { return };
    let rooms = rooms(state);
    let channels: Vec<String> = {
        let rooms = rooms.read().await;
        rooms.iter().filter(|(_, room)| room.viewers.contains_key(&user_id)).map(|(id, _)| id.clone()).collect()
    };
    for channel_id in channels {
        watch_evict_account(&io, state, &channel_id, user_id).await;
    }
}

pub async fn watch_drop_channel(io: &SocketIo, state: &AppState, channel_id: &str) {
    let rooms = rooms(state);
    {
        let mut rooms = rooms.write().await;
        rooms.remove(channel_id);
    }
    emit_voice_roster(io, state, &[channel_id], None, "watch-notice", &json!({ "channelId": channel_id, "running": false })).await;
}

pub async fn watch_leave_socket(io: &SocketIo, state: &SioState, user_id: i64, socket_id: &str) {
    let rooms = rooms(&state.app);
    let changed: Vec<String> = {
        let mut rooms = rooms.write().await;
        rooms.iter_mut().filter_map(|(channel_id, room)| {
            room.leave_socket(user_id, socket_id).then(|| channel_id.clone())
        }).collect()
    };
    for channel_id in changed {
        after_watch_change(io, state, &channel_id, false).await;
    }
}

pub async fn watch_drop_idle(app: &AppState) {
    let rooms = rooms(app);
    let mut rooms = rooms.write().await;
    crate::watch_together::drop_idle(&mut rooms, crate::watch_together::IDLE);
}

pub async fn watch_notices_for(app: &AppState, visible: &std::collections::HashSet<String>) -> Value {
    let rooms = rooms(app);
    let rooms = rooms.read().await;
    let mut notices = serde_json::Map::new();
    for (channel_id, room) in rooms.iter() {
        let notice = room.notice();
        if notice.get("running").and_then(Value::as_bool) == Some(true) && visible.contains(channel_id) {
            notices.insert(channel_id.clone(), notice);
        }
    }
    Value::Object(notices)
}
