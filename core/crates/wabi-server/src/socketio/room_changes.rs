/// The event that tells an open page to look again. It carries the room's id
/// and which page changed, and nothing about what was written.
const ROOM_CHANGED: &str = "room-content-changed";

/// Announce every saved change of a forum, wiki, gallery or card board, on a
/// task of its own: a writer never waits for it and cannot be failed by it.
/// The task holds the Authority weakly and ends when the store is dropped.
fn announce_room_changes(app: &Arc<AppState>) {
    let mut changes = app.wdb.take_room_changes();
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        while let Some(first) = changes.recv().await {
            // Whatever else is already waiting needs no second announcement.
            let mut waiting = vec![first];
            while let Ok(next) = changes.try_recv() {
                if !waiting.contains(&next) {
                    waiting.push(next);
                }
            }
            let Some(state) = app.upgrade() else { return };
            for change in waiting {
                announce_room_change(&state, &change).await;
            }
        }
    });
}

/// Somebody came into a room. Their page read the meetings of the rooms they were in
/// before, and asks for no others: it is told to look at this one, if it has any.
fn tell_newcomer_of_meetings(state: &AppState, channel_id: &str, newcomer: i64) {
    if !state.wdb.meetings_now(chrono::Utc::now().timestamp_millis()).iter().any(|meeting| meeting.channel_id == channel_id) { return; }
    let Some(io) = state.socket_io().and_then(|io| io.of("/")) else { return };
    for device in io.sockets() {
        if device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == newcomer) {
            let _ = device.emit(ROOM_CHANGED, &json!({ "channelId": channel_id, "kind": "meetings" }));
        }
    }
}

async fn announce_room_change(state: &AppState, change: &crate::adapter::room_changes::RoomChange) {
    let channel_id = change.channel_id.as_str();
    tell_readers(state, channel_id, ROOM_CHANGED, &json!({ "channelId": channel_id, "kind": change.kind.as_str() })).await;
}

/// Sends to each device whose account could open the room's pages right now:
/// `require_access`, the rule those pages are read with. The audience of
/// `emit_to_channel_viewers` is wider (an ordinary room's name is in every
/// account's list, also a guest's), and would tell people who are not in a room
/// that somebody is writing there. Any doubt means no event.
pub(crate) async fn tell_readers(state: &AppState, channel_id: &str, event: &str, payload: &Value) {
    // `io.sockets()` panics while the namespace is not there yet, and a panic
    // would end this task, and with it every later announcement.
    let Some(io) = state.socket_io().and_then(|io| io.of("/")) else { return };
    // Removals and bans finish either before this check or after the sending.
    let _membership = state.membership_gate.read().await;
    let _channel = crate::channel_access::publication_gate(state, channel_id).lock().await;
    let mut audience: HashMap<i64, bool> = HashMap::new();
    for device in io.sockets() {
        let Some(identity) = device.extensions.get::<SioIdentity>() else { continue };
        let user_id = identity.user_id;
        let may_read = match audience.get(&user_id) {
            Some(may_read) => *may_read,
            None => {
                let may_read = crate::channel_access::require_access(state, user_id, channel_id).await.is_ok();
                audience.insert(user_id, may_read);
                may_read
            }
        };
        if may_read {
            let _ = device.emit(event, payload);
        }
    }
}
