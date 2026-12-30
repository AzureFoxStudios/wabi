// Who is told that a room changed (docs/plans/2026-12-22-room-news.md).
//
// A change can take a room away, and afterwards nobody can tell who had it. So
// it is noted before the change which connected accounts see the rooms, by the
// rule of the room list itself (`channel_access::shown_in_room_list`). Whoever
// saw a room is told; whoever did not hears nothing; and where the check
// failed, the account gets `channel-access-policy-updated {}`, which names no
// room and makes its app ask for its list again.

use crate::room_news::{RoomsSeen, Sight};

fn connected_accounts(io: &SocketIo, whose: Option<i64>) -> HashSet<i64> {
    io.sockets().iter()
        .filter_map(|device| device.extensions.get::<SioIdentity>().map(|identity| identity.user_id))
        .filter(|user_id| whose.is_none_or(|only| only == *user_id))
        .collect()
}

/// Which of these rooms every connected account (`None`) or one of them sees
/// now. Make the note before the membership gate and pass it to `confirm_seen`
/// under it: sign-ins and messages wait for that gate. Never call this while
/// the role settings are locked for writing; the check reads them.
pub async fn rooms_seen(state: &AppState, io: &SocketIo, whose: Option<i64>, rooms: Vec<String>) -> RoomsSeen {
    let revision = crate::room_news::current();
    RoomsSeen::look(state, revision, whose, connected_accounts(io, whose), rooms.into_iter().collect()).await
}

/// The note as it holds under the membership gate, before the change is saved.
/// It is made again only when room access changed since, or when the change
/// turns out to touch other rooms.
pub async fn confirm_seen(seen: RoomsSeen, state: &AppState, io: &SocketIo, rooms: &[String]) -> RoomsSeen {
    if seen.holds_for(rooms) { return seen; }
    rooms_seen(state, io, seen.whose, seen.asked.iter().chain(rooms).cloned().collect()).await
}

/// `rooms_seen` and `confirm_seen` for the routes, where no socket layer may be
/// running and then nobody listens.
pub async fn note_rooms(state: &AppState, io: &Option<SocketIo>, whose: Option<i64>, rooms: &[String]) -> Option<RoomsSeen> {
    match io {
        Some(io) => Some(rooms_seen(state, io, whose, rooms.to_vec()).await),
        None => None,
    }
}

pub async fn confirm_note(seen: Option<RoomsSeen>, state: &AppState, io: &Option<SocketIo>, rooms: &[String]) -> Option<RoomsSeen> {
    match (seen, io) {
        (Some(seen), Some(io)) => Some(confirm_seen(seen, state, io, rooms).await),
        _ => None,
    }
}

/// This note with the answers for `changed` as they are after the change.
async fn seen_after_change(before: RoomsSeen, state: &AppState, io: &SocketIo, changed: impl IntoIterator<Item = String>) -> RoomsSeen {
    let changed = changed.into_iter().filter(|room| before.asked.contains(room)).collect();
    rooms_seen(state, io, before.whose, changed).await.over(before)
}

/// "Ask for your room list again", naming nothing.
fn emit_bare_refresh(device: &SocketRef) {
    let _ = device.emit("channel-access-policy-updated", &json!({}));
}

/// The bare refresh for every account of the note that could not be checked,
/// or that lost a room the note does not cover. For a change whose other
/// events do not reach those accounts.
pub fn refresh_unsure(io: &SocketIo, seen: &RoomsSeen) {
    let owed = seen.take_owed();
    for device in io.sockets() {
        let Some(identity) = device.extensions.get::<SioIdentity>() else { continue };
        if seen.whose.is_some_and(|only| only != identity.user_id) { continue; }
        if owed.contains(&identity.user_id) || !seen.is_sure_of(identity.user_id) {
            emit_bare_refresh(&device);
        }
    }
}

/// Every voice room inside another room: what a change to a voice room, or to
/// the roles, can close besides the rooms it names.
pub async fn breakout_ids(state: &AppState) -> Vec<String> {
    state.wdb.list_channels(None).await.unwrap_or_default().into_iter()
        .filter(|channel| channel.channel_kind == wabidb::domain::ChannelKind::Voice && channel.parent_id.is_some())
        .map(|channel| channel.channel_id).collect()
}

/// These rooms are gone. `first` leads the list for everybody who saw it.
pub fn emit_channels_deleted(io: &SocketIo, seen: &RoomsSeen, first: &str, gone: &[String]) {
    for device in io.sockets() {
        let Some(identity) = device.extensions.get::<SioIdentity>() else { continue };
        let Some(rooms) = seen.seen_of(identity.user_id, gone) else { emit_bare_refresh(&device); continue };
        let Some(lead) = rooms.iter().find(|room| *room.as_str() == *first).or(rooms.first()) else { continue };
        let _ = device.emit("channel-deleted", &json!({ "channelId": lead, "channelIds": rooms }));
    }
}

/// An event about one room, for everybody who saw it before the change or
/// sees it now.
pub async fn emit_to_viewers_of_change(
    io: &SocketIo, state: &AppState, before: &RoomsSeen, room: &str, event: &'static str, payload: &Value,
) {
    let after = rooms_seen(state, io, None, vec![room.to_string()]).await;
    for device in io.sockets() {
        let Some(identity) = device.extensions.get::<SioIdentity>() else { continue };
        match (before.sight(identity.user_id, room), after.sight(identity.user_id, room)) {
            (Sight::Unsure, _) | (_, Sight::Unsure) => emit_bare_refresh(&device),
            (Sight::Hidden, Sight::Hidden) => {}
            _ => { let _ = device.emit(event, payload); }
        }
    }
}

/// Rooms that opened to somebody because voice rooms moved: their app does not
/// know them yet, so it is told once to ask for its list.
async fn emit_rooms_gained(io: &SocketIo, state: &AppState, before: &RoomsSeen, rooms: &[String]) {
    let after = rooms_seen(state, io, None, rooms.to_vec()).await;
    for device in io.sockets() {
        let Some(user_id) = device.extensions.get::<SioIdentity>().map(|identity| identity.user_id) else { continue };
        let gained = rooms.iter().find(|room| before.sight(user_id, room) == Sight::Hidden && after.sight(user_id, room) == Sight::Seen);
        if let Some(room) = gained { let _ = device.emit("channel-access-policy-updated", &json!({ "channelId": room })); }
    }
}

/// `channels-reordered` for each device but the caller's: only the rooms its
/// account sees, and nothing when none of those is in `moved`. The owner gets
/// the whole batch.
///
/// Where a room stands inside one the account does not see, `parentId` is left
/// out: apps then keep what they have. A null would say that it stands at the
/// top, and a moderator's app sends that back with its next sorting. If such a
/// room moved, the app is asked to load its list.
async fn emit_channels_reordered(
    io: &SocketIo, state: &AppState, seen: &RoomsSeen, skip_socket: Option<&str>, entries: &[Value], moved: &HashSet<String>,
) {
    let owner = *state.owner_user_id.read().await;
    let mut payloads: HashMap<i64, Option<(Value, bool)>> = HashMap::new();
    for device in io.sockets() {
        if skip_socket.is_some_and(|skip| device.id.to_string() == skip) { continue; }
        let Some(user_id) = device.extensions.get::<SioIdentity>().map(|identity| identity.user_id) else { continue };
        if owner == Some(user_id) {
            let _ = device.emit("channels-reordered", &json!({ "channels": entries }));
            continue;
        }
        if !seen.is_sure_of(user_id) { emit_bare_refresh(&device); continue; }
        let payload = payloads.entry(user_id).or_insert_with(|| {
            let sees = |id: &Value| id.as_str().is_some_and(|id| seen.sight(user_id, id) == Sight::Seen);
            let mut rooms: Vec<Value> = entries.iter().filter(|entry| sees(&entry["id"])).cloned().collect();
            if !rooms.iter().any(|entry| entry["id"].as_str().is_some_and(|id| moved.contains(id))) { return None; }
            let mut reload = false;
            for entry in rooms.iter_mut().filter(|entry| !entry["parentId"].is_null() && !sees(&entry["parentId"])) {
                reload |= entry["id"].as_str().is_some_and(|id| moved.contains(id));
                if let Some(entry) = entry.as_object_mut() { entry.remove("parentId"); }
            }
            Some((json!({ "channels": rooms }), reload))
        });
        if let Some((payload, reload)) = payload {
            let _ = device.emit("channels-reordered", &*payload);
            if *reload { emit_bare_refresh(&device); }
        }
    }
}

/// Rooms that left a folder which is about to go.
pub async fn emit_rooms_moved_out(io: &SocketIo, state: &AppState, seen: &RoomsSeen, places: &[(String, i32)]) {
    let entries: Vec<Value> = places.iter()
        .map(|(id, position)| json!({ "id": id, "position": position, "parentId": null })).collect();
    let moved = places.iter().map(|(id, _)| id.clone()).collect();
    if !entries.is_empty() { emit_channels_reordered(io, state, seen, None, &entries, &moved).await; }
}

fn view_id(room: &Value) -> &str {
    room["id"].as_str().unwrap_or_default()
}

/// Breakout rooms were opened or closed: each account hears of those it sees.
/// A member who sees the voice room but was not let in sees none of them.
/// `asked` is the room whose answer in `seen` holds for a breakout.
fn emit_breakout_rooms<'a>(
    io: &SocketIo, seen: &RoomsSeen, skip_socket: Option<&str>, parent: &str, event: &'static str, rooms: &'a [Value],
    asked: impl Fn(&'a Value) -> &'a str,
) {
    for device in io.sockets() {
        if skip_socket.is_some_and(|skip| device.id.to_string() == skip) { continue; }
        let Some(user_id) = device.extensions.get::<SioIdentity>().map(|identity| identity.user_id) else { continue };
        if seen.whose.is_some_and(|only| only != user_id) { continue; }
        if !seen.is_sure_of(user_id) { emit_bare_refresh(&device); continue; }
        let shown: Vec<&Value> = rooms.iter().filter(|room| seen.sight(user_id, asked(room)) == Sight::Seen).collect();
        if !shown.is_empty() { let _ = device.emit(event, &json!({ "parentChannelId": parent, "rooms": shown })); }
    }
}

// ─── Staff actions on a named member ────────────────────────────────────────

/// Whether a device hears that staff did something to `target`: a guest only
/// when it is about itself. The owner was open to either (question 6 of the
/// fifth reply, 10 December 2026); this is the agent's choice. To reverse it,
/// make this return true.
fn staff_action_reaches(device: &SocketRef, target: i64) -> bool {
    device.extensions.get::<SioIdentity>().is_some_and(|identity|
        identity.user_id == target || !(identity.is_guest || device.extensions.get::<GuestViewer>().is_some()))
}

/// One person's own devices ask for their room list again: a room came back to them.
pub fn refresh_account(io: &SocketIo, user_id: i64) {
    for device in io.sockets() {
        if device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id) { emit_bare_refresh(&device); }
    }
}

/// A ban, an unban or a role change that staff made.
pub fn emit_staff_action(io: &SocketIo, target: i64, event: &'static str, payload: &Value) {
    for device in io.sockets() {
        if staff_action_reaches(&device, target) { let _ = device.emit(event, payload); }
    }
}
