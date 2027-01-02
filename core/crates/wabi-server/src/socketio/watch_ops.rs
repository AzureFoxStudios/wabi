// Watch together: who may, who is there, and telling them. The rooms themselves
// (`crate::watch_together`) live in this process's state and are never stored.
// What goes wrong is said with a short code; the page has the words.

use crate::watch_together::{rooms_of, sweep, WatchRoom, Wish, VOTE_LIFE};

fn watch_error(socket: &SocketRef, channel_id: &str, code: &str) {
    let _ = socket.emit("watch-error", &json!({ "channelId": channel_id, "code": code }));
}

fn watch_channel(data: &Value) -> Option<String> {
    data.get("channelId").and_then(Value::as_str).map(str::to_string)
}

/// Whoever may open the channel may watch: a text or voice room, and not during a
/// timeout, as in voice rooms. Private chats are left out on purpose, because the
/// server would learn what people watch there.
async fn may_watch(state: &SioState, channel_id: &str, user_id: i64) -> Result<(), &'static str> {
    let channel = crate::channel_access::require_access(&state.app, user_id, channel_id).await.map_err(|_| "no_access")?;
    match channel.channel_kind {
        wabidb::domain::ChannelKind::Text | wabidb::domain::ChannelKind::Voice => {}
        wabidb::domain::ChannelKind::Dm | wabidb::domain::ChannelKind::GroupDm => return Err("private"),
        _ => return Err("wrong_kind"),
    }
    match voice_timeout(state, channel_id, user_id).await {
        Ok(None) => Ok(()),
        Ok(Some(_)) => Err("timed_out"),
        Err(()) => Err("no_access"),
    }
}

/// Changing anything asks what writing a message there asks.
async fn may_change_watch(state: &SioState, channel_id: &str, user_id: i64) -> bool {
    crate::channel_access::require_contribution(&state.app, user_id, false, channel_id).await.is_ok()
}

async fn require_watch_change(socket: &SocketRef, state: &SioState, channel_id: &str) -> Option<SocketIdentity> {
    let identity = resolve_identity(socket, state).await?;
    let refused = match may_watch(state, channel_id, identity.user_id).await {
        Err(code) => code,
        Ok(()) if may_change_watch(state, channel_id, identity.user_id).await => return Some(identity),
        Ok(()) => "cannot_write",
    };
    watch_error(socket, channel_id, refused);
    None
}

async fn watch_staff(state: &SioState, user_id: i64) -> bool {
    matches!(state.app.staff_rank(user_id).await, Some(rank) if rank >= 1)
}

/// Something changed: everybody in the room hears of it, and the others get the line
/// above their messages. The first change goes out at once; what follows within
/// `BROADCAST_GAP` goes out together.
async fn watch_changed(io: &SocketIo, app: &Arc<AppState>, channel_id: &str) {
    let rooms = rooms_of(app);
    let wait = {
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(channel_id) else { return };
        // Whoever waits already takes this one along.
        if room.pending { return; }
        let wait = room.wait_to_tell();
        room.pending = !wait.is_zero();
        wait
    };
    if wait.is_zero() { return tell_watchers(io, app, channel_id).await; }
    let (io, app, channel_id) = (io.clone(), Arc::downgrade(app), channel_id.to_string());
    tokio::spawn(async move {
        tokio::time::sleep(wait).await;
        if let Some(app) = app.upgrade() { tell_watchers(&io, &app, &channel_id).await; }
    });
}

async fn tell_watchers(io: &SocketIo, app: &AppState, channel_id: &str) {
    let (state, notice, sockets) = {
        let rooms = rooms_of(app);
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(channel_id) else { return };
        let (state, notice) = room.tell();
        (state, notice, room.sockets())
    };
    let _ = emit_to_rooms_nonempty(io, sockets, "watch-state", &state).await;
    if let Some(notice) = notice { emit_voice_roster(io, app, &[channel_id], None, "watch-notice", &notice).await; }
}

async fn on_watch_time(data: Value, ack: AckSender) {
    let _ = ack.send(&json!({ "t0": data.get("t0"), "serverTimeMs": crate::watch_together::now_ms() }));
}

async fn on_watch_join(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = watch_channel(&data) else { return };
    let Some(identity) = resolve_identity(&socket, &state).await else { return };
    {
        // Under the gate, as in voice rooms: whoever is being put out of the channel or
        // timed out is either refused here or on the list that is cleared.
        let _channel = crate::channel_access::publication_gate(&state.app, &channel_id).lock().await;
        if let Err(code) = may_watch(&state, &channel_id, identity.user_id).await {
            return watch_error(&socket, &channel_id, code);
        }
        let rooms = rooms_of(&state.app);
        let mut rooms = rooms.write().await;
        // A connection that ended meanwhile has been taken off already.
        if !socket.connected() { return; }
        let room = rooms.entry(channel_id.clone()).or_insert_with(|| WatchRoom::new(channel_id.clone()));
        room.join(identity.user_id, identity.username.clone(), socket.id.to_string());
        // Whoever comes needs the second now, whatever the others wait for.
        let _ = socket.emit("watch-state", &room.state(crate::watch_together::now_ms()));
    }
    watch_changed(&io, &state.app, &channel_id).await;
}

async fn on_watch_leave(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = watch_channel(&data) else { return };
    let Some(identity) = resolve_identity(&socket, &state).await else { return };
    let left = {
        let rooms = rooms_of(&state.app);
        let mut rooms = rooms.write().await;
        rooms.get_mut(&channel_id).is_some_and(|room| room.leave_socket(identity.user_id, &socket.id.to_string()))
    };
    let _ = socket.emit("watch-left", &json!({ "channelId": channel_id }));
    if left { watch_changed(&io, &state.app, &channel_id).await; }
}

/// Everything that changes a room: may this person, do it, tell everybody.
async fn change_watch(
    socket: SocketRef, data: &Value, state: SioState, io: SocketIo,
    change: impl FnOnce(&mut WatchRoom, &SocketIdentity, bool) -> Result<(), &'static str> + Send,
) {
    let Some(channel_id) = watch_channel(data) else { return };
    let Some(identity) = require_watch_change(&socket, &state, &channel_id).await else { return };
    let staff = watch_staff(&state, identity.user_id).await;
    let (done, vote) = {
        let rooms = rooms_of(&state.app);
        let mut rooms = rooms.write().await;
        match rooms.get_mut(&channel_id) {
            Some(room) if room.watches(identity.user_id) => {
                let before = room.vote.as_ref().map(|vote| vote.id);
                let done = change(room, &identity, staff);
                (done, room.vote.as_ref().map(|vote| vote.id).filter(|id| Some(*id) != before))
            }
            _ => (Err("join_first"), None),
        }
    };
    if let Err(code) = done { return watch_error(&socket, &channel_id, code); }
    watch_changed(&io, &state.app, &channel_id).await;
    if let Some(vote) = vote { end_vote_later(&io, &state.app, &channel_id, vote); }
}

/// Half a minute later the vote is over, and everybody hears that too.
fn end_vote_later(io: &SocketIo, app: &Arc<AppState>, channel_id: &str, vote: u64) {
    let (io, app, channel_id) = (io.clone(), Arc::downgrade(app), channel_id.to_string());
    tokio::spawn(async move {
        tokio::time::sleep(VOTE_LIFE).await;
        let Some(app) = app.upgrade() else { return };
        let over = {
            let rooms = rooms_of(&app);
            let mut rooms = rooms.write().await;
            rooms.get_mut(&channel_id).is_some_and(|room| room.vote.as_ref().is_some_and(|running| running.id == vote) && room.expire_vote())
        };
        if over { watch_changed(&io, &app, &channel_id).await; }
    });
}

async fn on_watch_add(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let video = data.get("videoId").and_then(Value::as_str).and_then(crate::watch_together::youtube_id);
    let title = watch_title(&data);
    change_watch(socket, &data, state, io, |room, who, _| {
        room.add(video.ok_or("bad_id")?, title, who.user_id, who.username.clone())
    }).await
}

fn watch_title(data: &Value) -> String {
    crate::watch_together::clip_title(data.get("title").and_then(Value::as_str).unwrap_or(""))
}

async fn on_watch_title(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let title = watch_title(&data);
    change_watch(socket, &data, state, io, |room, who, _| {
        // Nothing to say when it isn't theirs or has a title already: no button asked for this.
        room.name_item(watch_item(&data), title, who.user_id);
        Ok(())
    }).await
}

fn watch_item(data: &Value) -> &str {
    data.get("itemId").and_then(Value::as_str).unwrap_or("")
}

async fn on_watch_remove(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    change_watch(socket, &data, state, io, |room, who, staff| room.remove_item(watch_item(&data), who.user_id, staff)).await
}

async fn on_watch_move(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let to = data.get("to").and_then(Value::as_u64).unwrap_or(0) as usize;
    change_watch(socket, &data, state, io, |room, who, staff| room.move_item(watch_item(&data), to, who.user_id, staff)).await
}

/// Play, pause, jump, skip and who controls it, all asked for with a button.
async fn on_watch_press(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let position = data.get("positionSec").and_then(Value::as_f64).filter(|at| at.is_finite());
    let wish = match data.get("action").and_then(Value::as_str) {
        Some("play") => Some(Wish::Play),
        Some("pause") => Some(Wish::Pause),
        Some("seek") => position.map(Wish::Seek),
        Some("skip") => Some(Wish::Skip),
        Some("mode") => data.get("mode").and_then(Value::as_str).and_then(crate::watch_together::Control::parse).map(Wish::Mode),
        _ => None,
    };
    let Some(wish) = wish else { return };
    change_watch(socket, &data, state, io, |room, who, staff| room.press(who.user_id, wish, position, staff)).await
}

async fn on_watch_vote(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let yes = data.get("yes").and_then(Value::as_bool).unwrap_or(false);
    let vote = data.get("vote").and_then(Value::as_u64);
    change_watch(socket, &data, state, io, |room, who, _| {
        // An answer that was on its way when the next vote began is not for that one.
        if room.vote.as_ref().map(|running| running.id) == vote { room.answer_vote(who.user_id, yes); }
        Ok(())
    }).await
}

/// Every app says so when a video came to its end, so nobody is told off for it.
async fn on_watch_ended(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(channel_id) = watch_channel(&data) else { return };
    let Some(identity) = resolve_identity(&socket, &state).await else { return };
    if may_watch(&state, &channel_id, identity.user_id).await.is_err() { return; }
    let may_change = may_change_watch(&state, &channel_id, identity.user_id).await;
    let changed = {
        let rooms = rooms_of(&state.app);
        let mut rooms = rooms.write().await;
        rooms.get_mut(&channel_id).is_some_and(|room| {
            let controls = may_change && room.may_control(identity.user_id);
            room.ended(watch_item(&data), identity.user_id, controls)
        })
    };
    if changed { watch_changed(&io, &state.app, &channel_id).await; }
}

/// Take these people out of a room, on all their devices, and tell them and the others.
async fn watch_evict(io: &SocketIo, app: &AppState, channel_id: &str, users: &HashSet<i64>) {
    let gone = {
        let rooms = rooms_of(app);
        let mut rooms = rooms.write().await;
        let Some(room) = rooms.get_mut(channel_id) else { return };
        let sockets: Vec<String> = room.viewers.values().filter(|viewer| users.contains(&viewer.user_id))
            .flat_map(|viewer| viewer.sockets.iter().cloned()).collect();
        for user_id in users { room.leave_account(*user_id); }
        sockets
    };
    if gone.is_empty() { return; }
    let _ = emit_to_rooms_nonempty(io, gone, "watch-gone", &json!({ "channelId": channel_id })).await;
    tell_watchers(io, app, channel_id).await;
}

pub async fn watch_evict_account(io: &SocketIo, state: &AppState, channel_id: &str, user_id: i64) {
    watch_evict(io, state, channel_id, &HashSet::from([user_id])).await;
}

/// A channel's role changed: whoever is on one of these connections may no longer open it.
async fn watch_evict_denied(io: &SocketIo, state: &AppState, channel_id: &str, denied: &HashSet<String>) {
    let users: HashSet<i64> = io.sockets().into_iter().filter(|device| denied.contains(&device.id.to_string()))
        .filter_map(|device| device.extensions.get::<SioIdentity>().map(|identity| identity.user_id)).collect();
    watch_evict(io, state, channel_id, &users).await;
}

async fn watch_evict_everywhere(io: &SocketIo, state: &AppState, user_id: i64) {
    let channels: Vec<String> = rooms_of(state).read().await.iter()
        .filter(|(_, room)| room.watches(user_id)).map(|(id, _)| id.clone()).collect();
    for channel_id in channels { watch_evict_account(io, state, &channel_id, user_id).await; }
}

/// The channel is deleted. Nobody can be asked about it any more, so those who watch are told directly.
pub async fn watch_drop_channel(io: &SocketIo, state: &AppState, channel_id: &str) {
    let Some(room) = rooms_of(state).write().await.remove(channel_id) else { return };
    let _ = emit_to_rooms_nonempty(io, room.sockets(), "watch-gone", &json!({ "channelId": channel_id })).await;
}

async fn watch_leave_socket(io: &SocketIo, state: &SioState, user_id: i64, socket_id: &str) {
    let changed: Vec<String> = rooms_of(&state.app).write().await.iter_mut()
        .filter_map(|(channel_id, room)| room.leave_socket(user_id, socket_id).then(|| channel_id.clone())).collect();
    for channel_id in changed { watch_changed(io, &state.app, &channel_id).await; }
}

async fn watch_sweep(app: &AppState) {
    sweep(&mut *rooms_of(app).write().await);
}

async fn watch_notices_for(app: &AppState, visible: &HashSet<String>) -> Value {
    rooms_of(app).read().await.iter()
        .filter(|(channel_id, _)| visible.contains(*channel_id))
        .map(|(channel_id, room)| (channel_id.clone(), room.notice()))
        .filter(|(_, notice)| notice["running"] == true)
        .collect::<serde_json::Map<_, _>>().into()
}
