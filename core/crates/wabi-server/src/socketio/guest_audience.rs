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
}

impl GuestAudience {
    /// Reads the store and the role settings, so work it out before taking
    /// `connected_users`, then check `covers` under that guard.
    async fn about(app: &AppState, io: &SocketIo, subject: i64) -> Self {
        let considered = connected_guests(io);
        let mut seeing = Vec::new();
        for guest in &considered {
            match crate::guest_visibility::guest_sees(app, *guest, subject).await {
                Ok(true) => seeing.push(format!("user-{guest}")),
                Ok(false) => {}
                // The strict side: that guest is not told.
                Err(error) => warn!("[sio] rooms of guest {guest} unreadable; event about {subject} left out: {error}"),
            }
        }
        Self { considered, seeing }
    }

    /// False when a guest connected since: work the audience out again.
    fn covers(&self, io: &SocketIo) -> bool {
        connected_guests(io).is_subset(&self.considered)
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

/// Somebody was added to a room. If it is a guest, it is sent everybody it now
/// shares the room with; every other guest in the room is sent the newcomer.
/// Registered members get nothing new. The addition stands whatever happens
/// here, and nobody waits for it: it runs on its own.
pub fn announce_new_shared_members(app: &AppState, channel_id: &str, joiner: i64) {
    let (Some(state), Some(io)) = (live_state(app), app.socket_io()) else { return };
    let guests = connected_guests(&io);
    if guests.is_empty() { return; }
    let channel_id = channel_id.to_string();
    let operations = state.app.instance_operations.clone();
    operations.spawn(async move { send_new_shared_members(&state, &io, guests, &channel_id, joiner).await; });
}

async fn send_new_shared_members(state: &SioState, io: &SocketIo, guests: HashSet<i64>, channel_id: &str, joiner: i64) {
    let app = &state.app;
    let members: HashSet<i64> = match app.wdb.list_channel_members(channel_id).await {
        Ok(members) => members.into_iter().map(|member| member.user_id as i64).collect(),
        Err(error) => { warn!("[sio] members of {channel_id} unreadable; guests not told of a newcomer: {error}"); return; }
    };
    let mut views: Option<HashMap<i64, Value>> = None;
    for guest in guests.intersection(&members) {
        // The guest that joined gets everybody; the others only the newcomer.
        let visible = if joiner == *guest {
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
            .filter(|(id, _)| visible.contains(id) && if joiner == *guest { *id != guest } else { **id == joiner })
            .map(|(_, view)| view).collect();
        if !shown.is_empty() {
            let _ = io.to(format!("user-{guest}")).emit("members-visible", &json!({ "members": shown })).await;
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

/// What each connected guest sees now, kept to compare with later.
pub(crate) async fn guests_view(app: &AppState) -> HashMap<i64, HashSet<i64>> {
    let mut seen = HashMap::new();
    let Some(io) = app.socket_io() else { return seen };
    for guest in connected_guests(&io) {
        if let Ok(visible) = crate::guest_visibility::guest_visible_user_ids(app, guest).await {
            seen.insert(guest, visible);
        }
    }
    seen
}

/// Tell each guest whom of the people it saw `before` it no longer shares a
/// room with. Ids only.
pub(crate) async fn announce_hidden_since(app: &AppState, before: HashMap<i64, HashSet<i64>>) {
    let Some(io) = app.socket_io() else { return };
    for (guest, seen) in before {
        send_hidden(app, &io, guest, seen).await;
    }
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
pub(crate) fn announce_hidden_after_loss(app: &AppState, channel_ids: Vec<String>, lost_by: Option<i64>) {
    let (Some(state), Some(io)) = (live_state(app), app.socket_io()) else { return };
    let guests = connected_guests(&io);
    if guests.is_empty() { return; }
    let operations = state.app.instance_operations.clone();
    operations.spawn(async move {
        let app = &state.app;
        let mut candidates: HashMap<i64, HashSet<i64>> = HashMap::new();
        for channel_id in &channel_ids {
            let Ok(members) = app.wdb.list_channel_members(channel_id).await else { continue };
            let mut people: HashSet<i64> = members.iter().map(|member| member.user_id as i64).collect();
            people.extend(lost_by);
            let Some(blacklist) = app.get_blacklist().await else { return };
            for guest in guests.intersection(&people) {
                // A guest banned from the room earlier learns nothing new about it.
                if lost_by != Some(*guest) && blacklist.is_channel_banned(channel_id, *guest).await.is_some() { continue; }
                candidates.entry(*guest).or_default().extend(&people);
            }
        }
        for (guest, people) in candidates {
            send_hidden(app, &io, guest, people).await;
        }
    });
}

/// Names for what a guest is about to be shown: a reaction, a post or a work
/// carries only a number, and its author may be somebody the guest shares no
/// room with (staff who never joined, or a person banned since). The guest is
/// sent that person's name and nothing else, as a message already carries it.
/// `authors` must come from something this guest was just allowed to read.
pub async fn name_authors_for_guest(app: &AppState, guest: i64, authors: impl IntoIterator<Item = i64>) {
    let authors: HashSet<i64> = authors.into_iter().filter(|id| *id > 0 && *id != guest).collect();
    let Some(io) = app.socket_io().filter(|_| !authors.is_empty()) else { return };
    let visible = crate::guest_visibility::guest_visible_user_ids(app, guest).await.unwrap_or_default();
    let mut people = Vec::new();
    for id in authors.difference(&visible) {
        if let Ok(Some(user)) = app.wdb.get_user(*id as u64).await {
            people.push(json!({ "dbUserId": id, "username": user.username }));
        }
    }
    if !people.is_empty() {
        let _ = io.to(format!("user-{guest}")).emit("people-named", &json!({ "people": people })).await;
    }
}

/// `name_authors_for_guest` for every guest who has this room open.
async fn name_author_in_room(app: &AppState, io: &SocketIo, channel_id: &str, author: i64) {
    let guests: HashSet<i64> = io.within(channel_id.to_string()).sockets().iter()
        .filter(|socket| socket.extensions.get::<GuestViewer>().is_some())
        .filter_map(|socket| socket.extensions.get::<SioIdentity>().map(|identity| identity.user_id))
        .collect();
    for guest in guests {
        name_authors_for_guest(app, guest, [author]).await;
    }
}

/// An event for every connected guest and nobody else.
pub(crate) async fn emit_to_guests(io: &SocketIo, event: &'static str, payload: &Value) {
    let _ = io.to(GUEST_SOCKETS).emit(event, payload).await;
}
