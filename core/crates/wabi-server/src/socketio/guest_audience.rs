// Live events about people, as guests may receive them (crate::guest_visibility).
//
// Registered members and bots get every event in one broadcast, as before.
// Guests stand in one Socket.IO room, are left out of that broadcast, and are
// sent the event only when they share a joined room with the person it is
// about. With no guest connected nothing extra is read.

/// Every socket of a guest is in this room from before its connect answer.
const GUEST_SOCKETS: &str = "viewers:guests";

/// Set at the handshake on a guest's socket.
#[derive(Clone)]
struct GuestViewer;

fn connected_guests(io: &SocketIo) -> HashSet<i64> {
    io.within(GUEST_SOCKETS).sockets().iter()
        .filter_map(|socket| socket.extensions.get::<SioIdentity>().map(|identity| identity.user_id))
        .collect()
}

/// Which of the connected guests may hear about one person.
struct GuestAudience {
    considered: HashSet<i64>,
    seeing: Vec<String>,
    subject: i64,
    rounds: u8,
}

impl GuestAudience {
    /// Reads the store and the role settings, so work it out before taking
    /// `connected_users`, then check `covers` under that guard.
    async fn about(app: &AppState, io: &SocketIo, subject: i64) -> Self {
        let mut audience = Self { considered: HashSet::new(), seeing: Vec::new(), subject, rounds: 0 };
        audience.consider_newcomers(app, io).await;
        audience
    }

    /// Look at the guests that connected since the last look, and only those.
    async fn consider_newcomers(&mut self, app: &AppState, io: &SocketIo) {
        self.rounds += 1;
        for guest in connected_guests(io) {
            if !self.considered.insert(guest) { continue; }
            match crate::guest_visibility::guest_sees(app, guest, self.subject).await {
                Ok(true) => self.seeing.push(format!("user-{guest}")),
                Ok(false) => {}
                // The strict side: that guest is not told.
                Err(error) => warn!("[sio] rooms of guest {guest} unreadable; event about {} left out: {error}", self.subject),
            }
        }
    }

    /// False when a guest connected since: `consider_newcomers`, then look
    /// again. After a few rounds it is true regardless, so a rush of guests
    /// never holds a member up; a guest left out catches up when it reconnects.
    fn covers(&self, io: &SocketIo) -> bool {
        self.rounds >= 3 || connected_guests(io).is_subset(&self.considered)
    }

    /// Send `event` to every other viewer, and to the guests who may hear it.
    /// `skip` is a room to leave out: one socket's id, or an account's room.
    async fn emit(&self, io: &SocketIo, skip: Option<&str>, event: &'static str, payload: &Value) {
        let mut others = vec![GUEST_SOCKETS.to_string()];
        others.extend(skip.map(str::to_string));
        if let Err(error) = io.except(others).emit(event, payload).await {
            warn!(event, %error, "live event about a person could not be sent to everybody");
        }
        if self.seeing.is_empty() { return; }
        let guests = io.to(self.seeing.clone());
        let _ = match skip {
            Some(skip) => guests.except(skip.to_string()).emit(event, payload).await,
            None => guests.emit(event, payload).await,
        };
    }
}

/// Send an event about `subject` where no presence order has to be kept.
pub(crate) async fn emit_about_account(app: &AppState, io: &SocketIo, subject: i64, event: &'static str, payload: &Value) {
    GuestAudience::about(app, io, subject).await.emit(io, None, event, payload).await;
}

/// An AI was connected, for the first time or again: open windows list it at once. A guest
/// is told when the AI comes into one of its rooms.
pub(crate) async fn announce_account(app: &AppState, id: i64) {
    let (Some(state), Some(io)) = (live_state(app), app.socket_io()) else { return };
    if let Some(view) = member_views_with_presence(&state, &HashSet::from([id])).await.remove(&id) {
        emit_about_account(app, &io, id, "members-visible", &json!({ "members": [view] })).await;
    }
}

/// Somebody was added to a room. If it is a guest, it is sent everybody it now
/// shares the room with; every other guest in the room is sent the newcomer.
/// Registered members get nothing new, except that the newcomer hears of the room's
/// meetings. The addition stands whatever happens
/// here, and nobody waits for it: it runs on its own.
pub fn announce_new_shared_members(app: &AppState, channel_id: &str, joiner: i64) {
    tell_newcomer_of_meetings(app, channel_id, (joiner != EVERYBODY).then_some(joiner));
    let (Some(state), Some(io)) = (live_state(app), app.socket_io()) else { return };
    let guests = connected_guests(&io);
    if guests.is_empty() { return; }
    let channel_id = channel_id.to_string();
    let operations = state.app.instance_operations.clone();
    operations.spawn(async move { send_new_shared_members(&state, &io, guests, &channel_id, joiner).await; });
}

/// A room may have become shared again (a gate removed, a ban lifted): send
/// each guest in it the people it shares the room with now, and tell everybody
/// who can read it again to look at its meetings.
pub(crate) fn announce_room_shared_again(app: &AppState, channel_id: &str) {
    announce_new_shared_members(app, channel_id, EVERYBODY);
}

/// Stands for "the whole room" where a newcomer is named.
const EVERYBODY: i64 = 0;

async fn send_new_shared_members(state: &SioState, io: &SocketIo, guests: HashSet<i64>, channel_id: &str, joiner: i64) {
    let app = &state.app;
    let members: HashSet<i64> = match app.wdb.list_channel_members(channel_id).await {
        Ok(members) => members.into_iter().map(|member| member.user_id as i64).collect(),
        Err(error) => { warn!("[sio] members of {channel_id} unreadable; guests not told of a newcomer: {error}"); return; }
    };
    let mut views: Option<HashMap<i64, Value>> = None;
    for guest in guests.intersection(&members) {
        // The guest that joined gets everybody; the others only the newcomer.
        let whole_room = joiner == *guest || joiner == EVERYBODY;
        let visible = if whole_room {
            crate::guest_visibility::guest_visible_user_ids(app, *guest).await
        } else {
            crate::guest_visibility::guest_sees(app, *guest, joiner).await
                .map(|sees| sees.then_some(joiner).into_iter().collect())
        };
        let visible = match visible {
            Ok(visible) => visible,
            Err(error) => { warn!("[sio] rooms of guest {guest} unreadable; newcomers not sent: {error}"); continue; }
        };
        if views.is_none() {
            views = Some(member_views_with_presence(state, &members).await);
        }
        let shown: Vec<&Value> = views.iter().flatten()
            .filter(|(id, _)| visible.contains(id) && if whole_room { *id != guest } else { **id == joiner })
            .map(|(_, view)| view).collect();
        if !shown.is_empty() {
            let _ = io.to(format!("user-{guest}")).emit("members-visible", &json!({ "members": shown })).await;
        }
        // Who is in a voice room is told only to guests who joined it: this one just did.
        if joiner == *guest {
            let talking: Vec<Value> = state.voice_channels.read().await.get(channel_id).into_iter().flatten()
                .map(voice_participant_to_view).collect();
            if !talking.is_empty() {
                let _ = io.to(format!("user-{guest}")).emit("voice-channel-state", &json!({ "channelId": channel_id, "members": talking })).await;
            }
        }
    }
}

/// The member list's views of these accounts, with the presence others are
/// told. Not connected and Invisible look exactly the same.
async fn member_views_with_presence(state: &SioState, members: &HashSet<i64>) -> HashMap<i64, Value> {
    let roster = server_members_snapshot(state).await;
    let mut shown: HashMap<i64, &'static str> = HashMap::new();
    for user in state.connected_users.read().await.values() {
        if let (Some(id), true) = (user.db_user_id, user.presence != UserPresence::Invisible) {
            shown.insert(id, user.presence.as_str());
        }
    }
    roster.into_iter().filter_map(|mut view| {
        let id = view["dbUserId"].as_i64().filter(|id| members.contains(id))?;
        match shown.get(&id) {
            Some(presence) => view["status"] = json!(presence),
            None => { view["status"] = json!("offline"); view["statusMessage"] = Value::Null; }
        }
        Some((id, view))
    }).collect()
}

/// Whom each connected guest shares these rooms with. Before they lose a room,
/// or right after; `announce_hidden_since` then looks who is still shared.
/// A guest that does not see a room is left out, or it would learn who is in
/// it: `had` names the guests that lost it only now.
pub(crate) async fn guests_sharing(
    app: &AppState, channel_ids: &[String], lost_by: Option<i64>, had: &HashSet<(i64, String)>,
) -> HashMap<i64, HashSet<i64>> {
    let mut sharing: HashMap<i64, HashSet<i64>> = HashMap::new();
    let (Some(io), Some(blacklist)) = (app.socket_io(), app.get_blacklist().await) else { return sharing };
    let guests = connected_guests(&io);
    if guests.is_empty() { return sharing; }
    for channel_id in channel_ids {
        let Ok(members) = app.wdb.list_channel_members(channel_id).await else { continue };
        let Ok(Some(channel)) = app.wdb.get_channel(channel_id).await else { continue };
        let mut people: HashSet<i64> = members.iter().map(|member| member.user_id as i64).collect();
        people.extend(lost_by);
        for guest in guests.intersection(&people) {
            if !had.contains(&(*guest, channel_id.clone()))
                && !matches!(crate::channel_access::shown_in_room_list(app, &blacklist, *guest, &channel).await, Ok(true)) { continue; }
            sharing.entry(*guest).or_default().extend(&people);
        }
    }
    sharing
}

/// Tell each guest whom of these people it no longer shares a room with. Ids
/// only. Runs on its own: it reads every room of every guest.
pub(crate) fn announce_hidden_since(app: &AppState, before: HashMap<i64, HashSet<i64>>) {
    let (Some(state), Some(io)) = (live_state(app), app.socket_io()) else { return };
    if before.is_empty() { return; }
    let operations = state.app.instance_operations.clone();
    operations.spawn(async move {
        for (guest, people) in before {
            send_hidden(&state.app, &io, guest, people).await;
        }
    });
}

async fn send_hidden(app: &AppState, io: &SocketIo, guest: i64, candidates: HashSet<i64>) {
    let visible = match crate::guest_visibility::guest_visible_user_ids(app, guest).await {
        Ok(visible) => visible,
        Err(error) => { warn!("[sio] rooms of guest {guest} unreadable; it keeps old names until it reconnects: {error}"); return; }
    };
    let hidden: Vec<i64> = candidates.difference(&visible).copied().collect();
    if !hidden.is_empty() {
        let _ = io.to(format!("user-{guest}")).emit("members-hidden", &json!({ "dbUserIds": hidden })).await;
    }
}

/// Somebody lost a room (a channel ban, a role gate, a removal from a group).
/// Runs on its own, because callers may hold locks that room access reads.
/// `lost_by` is the account that lost it, or `None` when a gate closed it to
/// everyone who lacks the role.
pub(crate) fn announce_hidden_after_loss(app: &AppState, channel_ids: Vec<String>, lost_by: Option<i64>, had: HashSet<(i64, String)>) {
    let (Some(state), Some(io)) = (live_state(app), app.socket_io()) else { return };
    if connected_guests(&io).is_empty() { return; }
    let operations = state.app.instance_operations.clone();
    operations.spawn(async move {
        for (guest, people) in guests_sharing(&state.app, &channel_ids, lost_by, &had).await {
            send_hidden(&state.app, &io, guest, people).await;
        }
    });
}

/// Names for what a guest is about to be shown: a reaction, a post or a work
/// carries only a number, and its author may be somebody the guest shares no
/// room with (staff who never joined, or a person banned since). The guest is
/// sent the names and nothing else, as a message already carries one; the app
/// ignores those it knows. `authors` must come from something this guest was
/// just allowed to read.
pub async fn name_authors_for_guest(app: &AppState, guest: i64, authors: impl IntoIterator<Item = i64>) {
    let authors: HashSet<i64> = authors.into_iter().filter(|id| *id > 0 && *id != guest).collect();
    let Some(io) = app.socket_io().filter(|_| !authors.is_empty()) else { return };
    let Some(named) = names_of(app, authors).await else { return };
    // By account, not by the room `join` enters: a list can be asked for first.
    for socket in io.within(GUEST_SOCKETS).sockets() {
        if socket.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == guest) {
            let _ = socket.emit("people-named", &named);
        }
    }
}

async fn names_of(app: &AppState, people: HashSet<i64>) -> Option<Value> {
    let mut named = Vec::new();
    for id in people {
        if let Ok(Some(user)) = app.wdb.get_user(id as u64).await {
            let mut name = json!({ "dbUserId": id, "username": user.username });
            // Its old posts say that a bot wrote them, also when it is in no room any more.
            if app.is_bot_user(id as u64).await {
                name["isBot"] = json!(true);
            }
            named.push(name);
        }
    }
    (!named.is_empty()).then(|| json!({ "people": named }))
}

/// The same for one author, to every guest who has this room open. One lookup,
/// so a member who reacts does not wait for the guests.
async fn name_author_in_room(app: &AppState, io: &SocketIo, channel_id: &str, author: i64) {
    let guests: Vec<SocketRef> = io.within(channel_id.to_string()).sockets().into_iter()
        .filter(|socket| socket.extensions.get::<GuestViewer>().is_some()).collect();
    if guests.is_empty() { return; }
    let Some(named) = names_of(app, HashSet::from([author])).await else { return };
    for guest in guests {
        let _ = guest.emit("people-named", &named);
    }
}

/// An event for every connected guest and nobody else.
pub(crate) async fn emit_to_guests(io: &SocketIo, event: &'static str, payload: &Value) {
    let _ = io.to(GUEST_SOCKETS).emit(event, payload).await;
}
