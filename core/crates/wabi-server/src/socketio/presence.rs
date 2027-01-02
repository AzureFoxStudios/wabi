// WDB-compat shim: this file calls `state.app.wdb.X(...)` for
// methods the WDB doesn't have equivalents for yet
// (is_user_muted, get_channel_retention, mute_user, etc.).
// The compat WdbClient in `db/` returns no-op defaults for all
// of these. When WDB has the corresponding engine methods, this
// file can be migrated to use `state.app.wdb.X(...)` instead.
// The compat shim itself is a temporary layer and will be removed
// once the last socketio file is migrated.

/// Current Unix time in microseconds. Returns 0 if the system clock is
/// before the Unix epoch (effectively never on a sane system).
#[allow(dead_code)]
fn now_micros() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0)
}

#[allow(dead_code)]
async fn on_join(socket: SocketRef, username: String, state: SioState, io: SocketIo) {
    // Handshake-validated identity is already in extensions. If missing,
    // the socket was not authenticated at connect time.
    let Some(identity) = resolve_identity(&socket, &state).await else {
        let _ = socket.emit("auth-required", &json!({ "reason": "authentication required" }));
        return;
    };

    let user_id_num = identity.user_id;

    let stable_id = if user_id_num > 0 {
        format!("user-{}", user_id_num)
    } else {
        socket.id.to_string()
    };

    // Join a room named after stable_id so io.to(stable_id) routes here
    socket.join(stable_id.clone());

    // A bearer may predate a profile rename. Its subject remains the authority;
    // presentation comes from the current durable account, never the old name.
    let (authed_username, color) = match state.app.wdb.get_user(user_id_num as u64).await {
        Ok(Some(user)) => (user.username, user.color),
        _ => (identity.username, "#98D8C8".to_owned()),
    };

    // Inherit presence from another live socket of the same account
    // (multi-tab): a second tab shouldn't flip Invisible back to Active.
    // The first socket starts with the presence its handshake carried.
    // Read and register under one lock, so a concurrent set-presence either
    // sees this socket or is seen by it.
    {
        let mut connected = state.connected_users.write().await;
        // Closed meanwhile: its disconnect may already have looked for this entry,
        // and nothing would ever take it away again.
        if !socket.connected() { return; }
        let inherited_presence = connected
            .values()
            .find(|u| u.db_user_id == Some(user_id_num))
            .map(|u| u.presence)
            .or_else(|| socket.extensions.get::<HandshakePresence>().map(|p| p.0))
            .unwrap_or(UserPresence::Active);
        let connected_user = ConnectedUser {
            stable_id: stable_id.clone(),
            db_user_id: if user_id_num > 0 {
                Some(user_id_num)
            } else {
                None
            },
            username: authed_username.clone(),
            color: color.clone(),
            presence: inherited_presence,
            last_seen_micros: now_micros(),
        };
        connected.insert(socket.id.to_string(), connected_user);
    }

    let owner_id = *state.app.owner_user_id.read().await;

    // A full roster is still sent for the People/admin surfaces, but concurrent
    // joins share one build instead of repeating the per-user role/media/badge
    // projection reads. WabiDB writes that affect views invalidate the cache.
    let mut server_members = server_members_snapshot(&state).await;

    // A guest is shown itself and the people in rooms it has joined, from the
    // same shared list. If its rooms cannot be read it sees only itself.
    let guest = socket.extensions.get::<GuestViewer>().is_some();
    let guest_sees = if guest {
        Some(crate::guest_visibility::guest_visible_user_ids(&state.app, user_id_num).await.unwrap_or_else(|error| {
            warn!("[sio] rooms of guest {user_id_num} unreadable; it is shown only itself: {error}");
            HashSet::from([user_id_num])
        }))
    } else {
        None
    };
    if let Some(sees) = &guest_sees {
        server_members.retain(|view| view["dbUserId"].as_i64().is_some_and(|id| sees.contains(&id)));
        // Invisible to the others, not to itself.
        for view in server_members.iter_mut().filter(|view| view["dbUserId"].as_i64() == Some(user_id_num)) {
            view["nameOnly"] = json!(false);
        }
    }

    // Read once, before the lock, and only when a guest is there to be shown.
    let guest_media = if connected_guests(&io).is_empty() { None } else { Some(state.app.guest_media_policy().await) };
    let online_users: Vec<Value> = {
        let connected = state.connected_users.read().await;
        let mut views = Vec::new();
        for u in connected.values() {
            // An Invisible account is listed only to its own sockets.
            if u.presence == UserPresence::Invisible && u.db_user_id != Some(user_id_num) {
                continue;
            }
            if guest_sees.as_ref().is_some_and(|sees| !u.db_user_id.is_some_and(|id| sees.contains(&id))) {
                continue;
            }
            views.push(connected_user_to_view_with(u, &state, guest_media.as_ref()).await);
        }
        views
    };

    let visible = match crate::channel_access::discoverable_channels(&state.app, user_id_num).await {
        Ok(channels) => channels,
        Err(error) => {
            warn!("[sio] channel discovery failed: {error}");
            let _ = socket.emit("join-error", &json!({"error": "Failed to load channels"}));
            return;
        }
    };
    // Existing private conversations must receive live messages on every
    // connection, including a phone PWA restored before the thread is opened.
    // Discovery is already membership-filtered and the admission gate remains
    // held by the caller until this room mutation completes.
    for channel in &visible {
        if crate::channel_access::is_conversation(channel.channel_kind) {
            socket.join(channel.channel_id.clone());
        }
    }
    let visible_ids: HashSet<String> = visible.iter().map(|channel| channel.channel_id.clone()).collect();
    let mut channels = Vec::with_capacity(visible.len());
    for channel in visible {
        if channel.channel_kind == wabidb::domain::ChannelKind::GroupDm {
            match group_snapshot(&state, &channel.channel_id).await {
                Ok(snapshot) => channels.push(snapshot),
                Err(_) => {
                    let _ = socket.emit("join-error", &json!({"error":"Failed to load group membership"}));
                    return;
                }
            }
            continue;
        }
        if let Ok(Some(mut row)) = state.app.wdb.get_channel_raw(&channel.channel_id).await {
            // Private membership must survive reconnect; the raw channel row
            // intentionally doesn't duplicate the channel_members projection.
            if crate::channel_access::is_conversation(channel.channel_kind) {
                let Ok(members) = state.app.wdb.list_channel_members(&channel.channel_id).await else { continue };
                row.insert("members".into(), json!(members.iter().map(|m| format!("user-{}", m.user_id)).collect::<Vec<_>>()));
            }
            // The list leaves out a parent this account may not know.
            if channel.parent_id.is_none() { row.remove("parent_id"); }
            let mut view = row_to_channel_view(&row);
            // As in the room list of the API: whether this account has joined the voice room.
            if channel.channel_kind == wabidb::domain::ChannelKind::Voice {
                if let Ok(joined) = crate::channel_access::is_member(&state.app, user_id_num, &channel.channel_id).await {
                    view["joined"] = json!(joined);
                }
            }
            crate::api::channels::tell_retention(&state.app, &mut view).await;
            channels.push(view);
        }
    }
    // Mark breakout rooms so clients can group them under their parent —
    // the flag lives in-memory (state.breakout_rooms), not on the channel row.
    merge_breakout_flags(&state, &mut channels).await;

    // Voice occupancy rosters, so voice chips survive a page refresh. Mirrors
    // the shape the FE reads at socketConnectionCore.ts:651 — a channel_id ->
    // members[] map. Only channels with live participants are included, and
    // only those this account can list (emit_voice_roster's audience rule).
    let voice_state: Value = {
        let voice = state.voice_channels.read().await;
        let mut map = serde_json::Map::new();
        for (channel_id, members) in voice.iter() {
            if members.is_empty() || !visible_ids.contains(channel_id) {
                continue;
            }
            // A guest is told who is in a voice room only once it has joined it.
            if guest && !matches!(crate::channel_access::is_member(&state.app, user_id_num, channel_id).await, Ok(true)) {
                continue;
            }
            let views: Vec<Value> =
                members.iter().map(voice_participant_to_view).collect();
            map.insert(channel_id.clone(), Value::Array(views));
        }
        Value::Object(map)
    };

    let mut init = json!({
        "channels": channels,
        "users": online_users,
        "serverMembers": server_members,
        "emotes": [],
        "emojis": [],
        "roleDefinitions": role_catalog_for(&state, manages_lore_roles(&state, &socket).await)["roles"],
        "voiceState": voice_state,
        "messagePurgeVersion": 0,
        "session": { "sessionId": socket.id.to_string() },
        // What a guest is told about their place. Members get none.
        "guestPlace": if guest { json!({
            "waitsHours": crate::guest_places::WAITS_HOURS,
            "joining": crate::guest_departure::registration_now(&state.app),
        }) } else { Value::Null },
    });
    crate::message_repeats::announce(&mut init);

    // Broadcast arrival to all other connected sockets, unless the account is
    // Invisible: a new tab must not reveal it is online. The presence is read
    // again now, not taken from join time: another tab may have gone Invisible
    // meanwhile. The read guard is held across the emit, so a set-presence
    // racing it lands either before the check or after this user-joined.
    let socket_key = socket.id.to_string();
    let mut audience = GuestAudience::about(&state.app, &io, user_id_num).await;
    loop {
        let Some(current) = state.connected_users.read().await.get(&socket_key).cloned() else { break };
        if current.presence == UserPresence::Invisible {
            break;
        }
        let user_view = connected_user_to_view(&current, owner_id, &state).await;
        let connected = state.connected_users.read().await;
        if connected.get(&socket_key).map(|u| u.presence) != Some(current.presence) {
            continue;
        }
        if !audience.covers(&io) {
            drop(connected);
            audience.consider_newcomers(&state.app, &io).await;
            continue;
        }
        audience.emit(&io, Some(&socket_key), "user-joined", &user_view).await;
        break;
    }

    // init goes out last, so once this socket has it any user-joined about it
    // is already queued for every other socket.
    emit_init(&socket, &state, &stable_id, &visible_ids, init).await;
    // A guest who reloads while the server is closing to guests is told again.
    if guest {
        if let Some(notice) = crate::guest_departure::running_notice(&state.app).await {
            let _ = socket.emit("guest-access-closing", &notice);
        }
    }
}

/// Every account. A bot that is switched off is nobody to call: it is sent as a name only,
/// which keeps it out of the lists of people and still says that a bot wrote its old
/// messages. Asked each time, because no write to the store tells of it.
async fn server_members_snapshot(state: &SioState) -> Vec<Value> {
    let mut members = every_account_snapshot(state).await;
    let off = state.app.bot_registry.switched_off_now();
    for member in &mut members {
        if member["dbUserId"].as_u64().is_some_and(|id| off.contains(&id)) {
            member["nameOnly"] = json!(true);
            member["status"] = json!("offline");
        }
    }
    // A guest whose place only waits is nobody to see either. Not connected and
    // Invisible look the same here, as everywhere.
    if members.iter().any(|member| member["isRegistered"] == json!(false)) {
        let shown: HashSet<i64> = state.connected_users.read().await.values()
            .filter(|user| user.presence != UserPresence::Invisible).filter_map(|user| user.db_user_id).collect();
        for member in &mut members {
            if member["isRegistered"] == json!(false) && !member["dbUserId"].as_i64().is_some_and(|id| shown.contains(&id)) {
                member["nameOnly"] = json!(true);
                member["status"] = json!("offline");
            }
        }
    }
    members
}

async fn every_account_snapshot(state: &SioState) -> Vec<Value> {
    let mut cache = state.roster_cache.lock().await;
    let revision = state.app.wdb.roster_revision();
    // One small read per list, not per person: the list shows guests the way
    // the setting said when it was built, so a changed setting rebuilds it.
    let guest_media = state.app.guest_media_policy().await;
    if let Some(snapshot) = cache.as_ref().filter(|snapshot| snapshot.reusable(revision) && snapshot.guest_media == guest_media) {
        return snapshot.members.clone();
    }
    let mut members: Vec<Value> = {
        let Ok(users) = state.app.wdb.list_users().await else {
            // A transient read failure must not become a reusable empty roster.
            *cache = None;
            return Vec::new();
        };
        futures::future::join_all(users.into_iter().map(|u| {
            let state = &state;
            async move {
                build_user_view(
                    state,
                    u.user_id as i64,
                    &u.username,
                    &u.color,
                    u.profile_picture.clone(),
                    u.username_font.clone(),
                    u.bio.clone(),
                    u.status_message.clone(),
                    // Guest accounts carry an empty password hash (see auth.rs
                    // guest check) — this is what flags them as guests in the
                    // roster and admin registry.
                    !u.password_hash.is_empty(),
                    None,
                )
                .await
            }
        }))
        .await
    };
    members.iter_mut().for_each(|view| guest_media.apply_to_view(view));
    // A write racing this build must not make an old view reusable.
    if state.app.wdb.roster_revision() == revision {
        *cache = Some(RosterSnapshot { revision, guest_media, built_at: Instant::now(), members: members.clone() });
    } else {
        *cache = None;
    }
    members
}

/// Read the `profile_media` object from a user's layout record. This is where
/// the avatar banner (`banner_url`) and pfp overlay (`overlay_url`) live —
/// written by the REST `/api/user/profile-media` endpoint and by the
/// `update-profile` socket handler.
async fn profile_media_for(
    state: &SioState,
    db_user_id: i64,
) -> Option<serde_json::Map<String, Value>> {
    if db_user_id <= 0 {
        return None;
    }
    let stored = state.app.wdb.get_user_layout(db_user_id as u64).await.ok().flatten()?;
    // t_55544bc2: cache the parsed profile_media keyed by user_id, validated
    // against the raw layout string. The init payload builds a UserView per
    // registered user per connect — without this, every connect re-parses
    // every user's full layout JSON.
    {
        let cache = state.app.profile_media_cache.read().await;
        if let Some((cached_raw, cached_media)) = cache.get(&(db_user_id as u64)) {
            if cached_raw == &stored.layout_json {
                return cached_media.clone();
            }
        }
    }
    let root: Value = serde_json::from_str(&stored.layout_json).ok()?;
    let media = root
        .get("profile_media")
        .and_then(|v| v.as_object().cloned())
        .map(crate::api::user::sanitize_stored_profile_media);
    let mut cache = state.app.profile_media_cache.write().await;
    cache.insert(
        db_user_id as u64,
        (stored.layout_json.clone(), media.clone()),
    );
    media
}

/// Extract `banner_url` / `overlay_url` from a profile_media map.
fn media_banner_overlay(
    media: &serde_json::Map<String, Value>,
) -> (Option<String>, Option<String>) {
    let banner_url = media.get("banner_url").and_then(|v| v.as_str()).map(String::from);
    let overlay_url = media.get("overlay_url").and_then(|v| v.as_str()).map(String::from);
    (banner_url, overlay_url)
}

/// Extract per-user overlay alignment (`overlay_scale`, `overlay_offset_x/y`)
/// from a profile_media map. Defaults 1/0/0 keep old overlays rendering
/// exactly as before.
fn media_overlay_alignment(media: &serde_json::Map<String, Value>) -> (f64, f64, f64) {
    let num = |key: &str, default: f64| -> f64 {
        media.get(key).and_then(|v| v.as_f64()).unwrap_or(default)
    };
    let scale = num("overlay_scale", 1.0).clamp(0.5, 3.0);
    let ox = num("overlay_offset_x", 0.0).clamp(-200.0, 200.0);
    let oy = num("overlay_offset_y", 0.0).clamp(-200.0, 200.0);
    (scale, ox, oy)
}

/// Build the public profile view from the authenticated account's fields.
/// Callers may pass the just-saved media map after its durable write completes.
async fn build_user_view(
    state: &SioState,
    db_user_id: i64,
    username: &str,
    color: &str,
    profile_picture: Option<String>,
    username_font: Option<String>,
    bio: Option<String>,
    status_message: Option<String>,
    is_registered: bool,
    profile_media: Option<serde_json::Map<String, Value>>,
) -> Value {
    let role = effective_user_role(state, Some(db_user_id), is_registered).await;

    let stable_id = if db_user_id > 0 {
        format!("user-{}", db_user_id)
    } else {
        username.to_string()
    };

    let media = match profile_media {
        Some(map) => map,
        None => profile_media_for(state, db_user_id).await.unwrap_or_default(),
    };
    let (banner_url, overlay_url) = media_banner_overlay(&media);
    let (overlay_scale, overlay_ox, overlay_oy) = media_overlay_alignment(&media);
    let badges = badges_json_for(state, db_user_id).await;
    // Bot identity lives in the bot registry, not WabiDB's projected User
    // (whose is_bot field is false for legacy persisted records).
    let is_bot = db_user_id > 0 && state.app.is_bot_user(db_user_id as u64).await;

    json!({
        "id": stable_id,
        "username": username,
        "color": color,
        "status": "active",
        "handle": null,
        "profilePicture": profile_picture,
        "bannerUrl": banner_url,
        "overlayUrl": overlay_url,
        "overlayScale": overlay_scale,
        "overlayOffsetX": overlay_ox,
        "overlayOffsetY": overlay_oy,
        "profilePage": crate::api::profile_page::hint(&media),
        "bio": bio,
        "statusMessage": status_message,
        "dbUserId": if db_user_id > 0 { Some(db_user_id) } else { None },
        "roles": [role],
        "highestRole": role,
        "badges": badges,
        "usernameFont": username_font.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
        "isRegistered": is_registered,
        "isBot": is_bot,
    })
}

/// Save an authenticated profile; publication follows both existing durable writes.
#[allow(dead_code)]
async fn on_update_profile(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let request_id = data.get("requestId").cloned().unwrap_or(Value::Null);
    let fail = |reason: &str| {
        let _ = socket.emit("profile-update-failed", &json!({
            "reason": reason, "profileRequestId": request_id,
        }));
    };
    if !data.is_object() {
        fail("profile update must be an object");
        return;
    }
    if !request_id.is_null() && !request_id.as_str().is_some_and(|id|
        !id.is_empty() && id.len() <= 128 && !id.chars().any(char::is_control))
    {
        fail("requestId must be a nonempty string of at most 128 bytes");
        return;
    }
    let Some(identity) = resolve_identity(&socket, &state).await else {
        fail("authentication required; please sign in again");
        return;
    };
    let db_user_id = identity.user_id;
    if db_user_id <= 0 {
        fail("authentication required");
        return;
    }
    if identity.is_guest
        && crate::api::user::sets_profile_image(&data, &["profilePicture", "bannerUrl", "overlayUrl"])
        && !state.app.guest_media_policy().await.images_allowed
    {
        fail(crate::api::user::GUEST_IMAGES_REFUSED);
        return;
    }
    let page_change = data.get("profilePage");
    // Presence and custom status text are deliberately independent.
    if data.get("status").is_some() && data.get("statusMessage").is_none() {
        let _ = socket.emit("presence-ignored", &json!({ "reason": "use set-presence for presence changes" }));
    }
    let current = match state.app.wdb.get_user(db_user_id as u64).await {
        Ok(Some(current)) => current,
        _ => { fail("could not read the current profile"); return; }
    };
    let updates = match crate::api::user::profile_user_patch(&data, Some(&current.username)) {
        Ok(updates) => updates,
        Err(reason) => { fail(&reason); return; }
    };
    if page_change.is_some_and(|page| !page.is_null()) && current.password_hash.is_empty() {
        fail(crate::api::profile_page::GUESTS_REFUSED);
        return;
    }
    let mut media_request = serde_json::Map::new();
    for (wire, stored) in [
        ("bannerUrl", "banner_url"), ("overlayUrl", "overlay_url"),
        ("overlayScale", "overlay_scale"), ("overlayOffsetX", "overlay_offset_x"),
        ("overlayOffsetY", "overlay_offset_y"),
    ] {
        if let Some(value) = data.get(wire) { media_request.insert(stored.into(), value.clone()); }
    }
    // Read and validate all inputs before either write; retain the complete container.
    let media_patch = if !media_request.is_empty() || page_change.is_some() {
        let stored = match state.app.wdb.get_user_layout(db_user_id as u64).await {
            Ok(stored) => stored,
            Err(_) => { fail("could not read profile media settings"); return; }
        };
        let root = match stored.map(|stored| serde_json::from_str::<Value>(&stored.layout_json)).transpose() {
            Ok(root) => root.unwrap_or_else(|| json!({})),
            Err(_) => { fail("stored profile settings are invalid; nothing was saved"); return; }
        };
        let existing = root.get("profile_media").and_then(Value::as_object).cloned()
            .map(crate::api::user::sanitize_stored_profile_media).unwrap_or_default();
        let mut media = match crate::api::user::profile_media_patch(&Value::Object(media_request), existing) {
            Ok(media) => media,
            Err(reason) => { fail(&reason); return; }
        };
        let prover = crate::api::achievements::Prover { secret: &state.app.config.jwt_secret, user_id: db_user_id };
        if let Some(Err(reason)) = page_change.map(|page| crate::api::profile_page::replace(&mut media, page, &prover)) {
            fail(&reason);
            return;
        }
        let combined = crate::api::user::merge_user_container(root, "profile_media", Value::Object(media.clone()));
        Some((media, combined.to_string()))
    } else { None };

    let username = updates.username.clone().unwrap_or(current.username);
    let color = updates.color.as_deref().map(|color| color.strip_prefix('\0').unwrap_or(color).to_owned()).unwrap_or(current.color);
    let profile_picture = updates.profile_picture.clone().or(current.profile_picture);
    let username_font = updates.username_font.clone().or(current.username_font);
    let bio = updates.bio.clone().or(current.bio);
    let status_message = updates.status_message.clone().or(current.status_message);
    let has_user_patch = updates.username.is_some() || updates.color.is_some() || updates.profile_picture.is_some()
        || updates.username_font.is_some() || updates.bio.is_some() || updates.status_message.is_some();
    let refuse = |error: crate::error::AppError, otherwise: &str| match error {
        crate::error::AppError::TooMuch { code, message, .. } => {
            let _ = socket.emit("profile-update-failed", &json!({
                "code": code, "reason": message, "profileRequestId": request_id,
            }));
        }
        _ => fail(otherwise),
    };
    if has_user_patch {
        if let Err(error) = crate::writing_limits::admit_profile(&state.app, db_user_id).await {
            refuse(error, "failed to persist profile");
            return;
        }
        if updates.username.is_some() {
            state.app.sync_name_rule().await;
        }
        if let Err(error) = state.app.wdb.update_user(db_user_id as u64, updates).await {
            warn!("[sio] update-profile failed: {}", error);
            if matches!(&error, wabidb::error::WabiError::Validation { command, .. } if command == "user_identity") {
                fail("That name is already taken or looks too much like another account's name");
            } else {
                fail("failed to persist profile");
            }
            return;
        }
    }
    if let Some((_, serialized)) = &media_patch {
        if let Err(error) = crate::api::user::store_settings(&state.app, db_user_id, serialized).await {
            warn!("[sio] profile media save failed: {}", error);
            refuse(error, if has_user_patch {
                "profile fields were saved, but profile media could not be saved; retry the media change"
            } else { "failed to persist profile media" });
            return;
        }
    }
    // Future presence snapshots must retain the published display name/color.
    for user in state.connected_users.write().await.values_mut() {
        if user.db_user_id == Some(db_user_id) { user.username = username.clone(); user.color = color.clone(); }
    }
    let mut view = build_user_view(
        &state, db_user_id, &username, &color, profile_picture, username_font, bio, status_message,
        !current.password_hash.is_empty(), media_patch.map(|(media, _)| media),
    ).await;
    if current.password_hash.is_empty() {
        state.app.guest_media_policy().await.apply_to_view(&mut view);
    }
    // Report the account's real presence, with the same masking as
    // connected_user_to_view. An Invisible account's profile save reaches
    // only its own sockets: user-updated would list it online to others.
    // The read guard is held across the emits so a concurrent set-presence
    // is ordered entirely before or after them.
    let mut audience = GuestAudience::about(&state.app, &io, db_user_id).await;
    let connected = loop {
        let connected = state.connected_users.read().await;
        if audience.covers(&io) { break connected; }
        drop(connected);
        audience.consider_newcomers(&state.app, &io).await;
    };
    let mut entries = connected.values().filter(|u| u.db_user_id == Some(db_user_id)).map(|u| u.presence);
    let first = entries.next();
    let presence = match first {
        Some(UserPresence::Invisible) => entries.find(|p| *p != UserPresence::Invisible).unwrap_or(UserPresence::Invisible),
        Some(presence) => presence,
        None => socket.extensions.get::<HandshakePresence>().map(|p| p.0).unwrap_or(UserPresence::Active),
    };
    let invisible = presence == UserPresence::Invisible;
    view["status"] = json!(if invisible { "offline" } else { presence.as_str() });
    if invisible { view["statusMessage"] = Value::Null; }
    let mut receipt = view.clone();
    if !request_id.is_null() { receipt["profileRequestId"] = request_id; }
    let _ = socket.emit("profile-updated", &receipt);
    let _ = io.to(format!("user-{}", db_user_id)).emit("user-updated", &view).await;
    if !invisible {
        audience.emit(&io, Some(&socket.id.to_string()), "user-updated", &view).await;
    }
    drop(connected);
}

/// Tell everybody how the connected guests look now: the owner or an admin
/// changed what guests may show. Called from the policy save, over HTTP.
pub async fn republish_guest_views(app: &AppState) {
    let (Some(state), Some(io)) = (live_state(app), app.socket_io()) else { return };
    let policy = app.guest_media_policy().await;
    let mut seen = HashSet::new();
    let people: Vec<ConnectedUser> = state.connected_users.read().await.values()
        .filter(|user| user.presence != UserPresence::Invisible && user.db_user_id.is_some_and(|id| seen.insert(id)))
        .cloned().collect();
    for user in people {
        let view = connected_user_to_view_with(&user, &state, Some(&policy)).await;
        if view["isRegistered"] != false { continue; }
        let audience = GuestAudience::about(app, &io, user.db_user_id.unwrap_or(0)).await;
        // It may have left or gone Invisible meanwhile: then nobody hears of it.
        let connected = state.connected_users.read().await;
        let same = |other: &&ConnectedUser| other.stable_id == user.stable_id;
        if connected.values().filter(same).any(|now| now.presence == user.presence) {
            audience.emit(&io, None, "user-updated", &view).await;
        }
    }
    // A voice room remembers the picture from when somebody joined it.
    let in_voice: HashSet<String> = state.voice_channels.read().await.values().flatten()
        .map(|person| person.stable_id.clone()).collect();
    for stable_id in in_voice {
        let Some(user_id) = stable_id.strip_prefix("user-").and_then(|id| id.parse::<u64>().ok()) else { continue };
        let Ok(Some(user)) = app.wdb.get_user(user_id).await else { continue };
        if !user.password_hash.is_empty() { continue }
        let picture = policy.picture(user.profile_picture);
        for person in state.voice_channels.write().await.values_mut().flatten().filter(|person| person.stable_id == stable_id) {
            person.profile_picture = picture.clone();
        }
    }
}

/// Tell everybody how one connected account looks now: something of its profile was changed over HTTP.
/// Invisible accounts hear it themselves and nobody else does, as after `update-profile`.
pub async fn republish_profile(app: &AppState, user_id: i64) {
    let (Some(state), Some(io)) = (live_state(app), app.socket_io()) else { return };
    let connected = state.connected_users.read().await.values().find(|user| user.db_user_id == Some(user_id)).cloned();
    let Some(user) = connected else { return };
    let view = connected_user_to_view_with(&user, &state, None).await;
    let _ = io.to(format!("user-{user_id}")).emit("user-updated", &view).await;
    let audience = GuestAudience::about(app, &io, user_id).await;
    // It may have left or gone Invisible meanwhile: then nobody else hears of it.
    let connected = state.connected_users.read().await;
    if user.presence != UserPresence::Invisible
        && connected.values().any(|now| now.db_user_id == Some(user_id) && now.presence == user.presence)
    {
        audience.emit(&io, Some(&user.stable_id), "user-updated", &view).await;
    }
}

/// Handle `set-presence`: update this account's self-selected presence
/// (active/away/busy/invisible). The account's own sockets get the masked
/// view (Invisible reads as "offline"). Other sockets see going Invisible as
/// the `user-left` a real last-socket disconnect sends, and leaving it as
/// `user-joined`; only changes among visible states are `presence-changed`.
async fn on_set_presence(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(identity) = resolve_identity(&socket, &state).await else {
        let _ = socket.emit("presence-rejected", &json!({ "reason": "authentication required" }));
        return;
    };
    let user_id = identity.user_id;
    if user_id <= 0 {
        let _ = socket.emit("presence-rejected", &json!({ "reason": "authentication required" }));
        return;
    }

    let requested = data.get("presence").and_then(|v| v.as_str());
    let presence = UserPresence::parse(requested.unwrap_or(""));
    if requested.is_none() {
        let _ = socket.emit("presence-rejected", &json!({ "reason": "missing presence value" }));
        return;
    }

    let stable_id = format!("user-{}", user_id);

    // Update every live socket of this account (multi-tab consistency),
    // remembering what others were last told about it.
    // An account with any visible socket counts as announced to others.
    // The guard is downgraded and held across the emits below, so a
    // set-presence from another tab cannot change the state, and announce its
    // change, between this change and its announcement.
    // Who may hear of it is read before the lock, not under it.
    let mut audience = GuestAudience::about(&state.app, &io, user_id).await;
    let (was_visible, joined, connected) = {
        let mut connected = loop {
            let connected = state.connected_users.write().await;
            if audience.covers(&io) { break connected; }
            drop(connected);
            audience.consider_newcomers(&state.app, &io).await;
        };
        let mut was_visible = false;
        let mut joined = None;
        for u in connected.values_mut() {
            if u.db_user_id == Some(user_id) {
                was_visible |= u.presence != UserPresence::Invisible;
                u.presence = presence;
                joined.get_or_insert_with(|| u.clone());
            }
        }
        (was_visible, joined, connected.downgrade())
    };

    // Masked view: invisible → "offline", sent to the account's own sockets.
    let mut view = json!({
        "id": stable_id.clone(),
        "username": identity.username,
        "status": if presence == UserPresence::Invisible { "offline" } else { presence.as_str() },
        "dbUserId": user_id,
    });
    if presence == UserPresence::Invisible {
        view["statusMessage"] = Value::Null;
    }
    // Others are told first: once the account's own sockets see the change,
    // every emit about it to others is already queued ahead of later events.
    // An account with no joined socket was never announced to others.
    if let Some(user) = joined {
        match (was_visible, presence != UserPresence::Invisible) {
            (true, false) => {
                audience.emit(&io, Some(&stable_id), "user-left", &json!({
                    "id":       user.stable_id,
                    "dbUserId": user.db_user_id,
                    "username": user.username,
                })).await;
            }
            (false, true) => {
                let owner_id = *state.app.owner_user_id.read().await;
                let user_view = connected_user_to_view(&user, owner_id, &state).await;
                audience.emit(&io, Some(&stable_id), "user-joined", &user_view).await;
            }
            (true, true) => {
                audience.emit(&io, Some(&stable_id), "presence-changed", &view).await;
            }
            (false, false) => {}
        }
    }
    let _ = io.to(stable_id).emit("presence-changed", &view).await;
    drop(connected);
}

#[allow(dead_code)]
async fn on_disconnect(socket: SocketRef, state: SioState, io: SocketIo) -> Option<Departed> {
    let socket_id = socket.id.to_string();
    info!("[sio] disconnected: {}", socket_id);

    // Calling security cleanup (2026-08-25 Phase 1): drop the media rate
    // bucket and every DM call-signaling link this user held.
    media_rate_forget(&socket_id);
    crate::api::voice_policy::remove_socket_admissions(&state.app.config.data_dir, &socket_id);
    crate::api::voice_self_state::remove_socket(&socket_id);
    wabidb_header_cache_forget_socket(&socket_id);
    signs_forget_device(&socket_id);
    let departed_stable = get_my_stable_id(&socket, &state.app.config.jwt_secret);
    let account_still_connected = io.sockets().iter().any(|other|
        other.id != socket.id && other.connected()
            && get_my_stable_id(other, &state.app.config.jwt_secret) == departed_stable);
    let direct_call_peers = if account_still_connected { Vec::new() } else {
        let mut peers = dm_link_peers(&departed_stable);
        for peer in dm_ring_peers(&departed_stable) {
            if !peers.contains(&peer) { peers.push(peer); }
        }
        dm_link_clear_user(&departed_stable);
        peers
    };

    // A lost connection does not end a recording at once: the page records on
    // for a minute while it looks for a new one, so the sign has to stay as
    // well. An older page cannot take its recording up again and is taken off
    // now.
    if let Some(entry) = recording_presence_get(&socket_id) {
        let audience = recording_presence_audience(&state, &entry).await;
        recording_presence_keep_told(&socket_id, audience);
        if entry.recording_id.is_empty() {
            end_lost_recording(&io, &socket_id).await;
        } else {
            end_recording_later(&io, &socket_id);
        }
    }

    let departed = {
        let mut connected = state.connected_users.write().await;
        connected.remove(&socket_id)
    };

    // Worked out while a departing guest still has its rooms: `end_visit` may
    // take them away with the account.
    let audience = match departed.as_ref().and_then(|user| user.db_user_id) {
        Some(user_id) if !account_still_connected => Some(GuestAudience::about(&state.app, &io, user_id).await),
        _ => None,
    };

    // An Invisible account already reads as offline; its leave stays silent.
    if let Some(user) = departed
        .as_ref()
        .filter(|u| !account_still_connected && u.presence != UserPresence::Invisible)
    {
        let left = json!({
            "id":       user.stable_id,
            "dbUserId": user.db_user_id,
            "username": user.username,
        });
        // The account may have come back on another socket meanwhile, and been
        // announced: it did not leave then. The guard keeps the two in order.
        let connected = state.connected_users.read().await;
        let back = connected.values().any(|other| other.stable_id == user.stable_id && other.presence != UserPresence::Invisible);
        match &audience {
            _ if back => {}
            Some(audience) => audience.emit(&io, None, "user-left", &left).await,
            None => { let _ = io.except(GUEST_SOCKETS).emit("user-left", &left).await; }
        }
    }

    // Clean up voice channels
    let voice_lefts: Vec<(String, String)> = {
        let voice = state.voice_channels.read().await;
        voice
            .iter()
            .flat_map(|(ch, members)| {
                members
                    .iter()
                    .filter(|p| p.socket_id == socket_id)
                    .map(|p| (ch.clone(), p.stable_id.clone()))
                    .collect::<Vec<_>>()
            })
            .collect()
    };

    if !voice_lefts.is_empty() {
        let mut voice = state.voice_channels.write().await;
        for (channel_id, _) in &voice_lefts {
            if let Some(members) = voice.get_mut(channel_id) {
                members.retain(|p| p.socket_id != socket_id);
            }
        }
        drop(voice);
        for (channel_id, stable_id) in &voice_lefts {
            emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-left", &json!({
                "channelId": channel_id,
                "userId":    stable_id,
            })).await;
            emit_voice_roster(&io, &state.app, &[channel_id.as_str()], None, "voice-channel-user-left", &json!({
                "channelId": channel_id,
                "userId":    stable_id,
                "socketId":  socket_id,
            })).await;
        }
    }

    // Clean up group call sessions
    let group_call_lefts: Vec<(String, Vec<String>)> = {
        let mut sessions = state.group_call_sessions.write().await;
        let mut lefts = Vec::new();
        let mut to_remove = Vec::new();
        let now = std::time::Instant::now();

        for (channel_id, session) in sessions.iter_mut() {
            let last_device_left = session.connected_participants.leave_socket(&socket_id)
                .is_some_and(|(_, last)| last);
            let invitation_left = !account_still_connected && session.invited_left(&departed_stable, now);
            let was_in = last_device_left || invitation_left;
            if !was_in {
                continue;
            }

            let recipients: Vec<String> = session.connected_participants.iter().cloned().collect();
            lefts.push((channel_id.clone(), recipients));

            if session.connected_participants.is_empty() {
                to_remove.push(channel_id.clone());
            }
        }
        for ch in to_remove {
            sessions.remove(&ch);
        }
        lefts
    };

    for (channel_id, recipients) in group_call_lefts {
        for recipient_id in recipients {
            let _ = io
                .to(recipient_id)
                .emit(
                    "group-call-participant-left",
                    &json!({
                        "channelId": channel_id,
                        "stableUserId": departed_stable,
                        "userId": departed_stable,
                        "socketId": socket_id
                    }),
                )
                .await;
        }
    }

    // A disconnected account ends only its own direct calls. A global event
    // used to end unrelated calls whenever anybody left the server.
    for peer in direct_call_peers {
        empty_dm_media_room(&io, &departed_stable, &peer);
        let _ = io.to(peer).emit("call-ended", &json!({ "userId": departed_stable })).await;
    }
    Some(Departed { user_id: departed?.db_user_id?, audience: audience? })
}

/// An account whose last connection closed, and who hears about it.
struct Departed { user_id: i64, audience: GuestAudience }

/// A guest who lost the line finds the same place again (`guest_places`). Only
/// when nobody can come back does the account end with its last connection.
/// Members are never touched: `end_guest` looks once more.
///
/// Call it without the membership gate: `end_guest` takes GRANTS, which comes
/// before the gate everywhere else.
async fn end_visit(left: Departed, state: &SioState, io: &SocketIo) {
    let Departed { user_id, audience } = left;
    if crate::guest_departure::keeps_absent_guests(&state.app, now_micros()).await { return; }
    let guest = match state.app.wdb.get_user(user_id as u64).await {
        Ok(Some(row)) if crate::guest_departure::is_guest_row(&row) => row,
        Ok(_) => return, // a member, a bot, or already gone
        Err(error) => {
            warn!("[sio] guest lookup failed for {user_id}: {error}");
            return;
        }
    };
    let back = state.connected_users.read().await.values().any(|user| user.db_user_id == Some(user_id));
    if back || !crate::guest_places::nobody_comes_back(&state.app, &guest).await { return; }
    if end_guest(state, user_id).await {
        info!("[sio] guest {user_id} ended on final disconnect");
        audience.emit(io, None, "user-deleted", &json!({ "dbUserId": user_id })).await;
    }
}

#[allow(dead_code)]
async fn on_join_channel(socket: SocketRef, channel_id: String, state: SioState) {
    // Resolve identity — unauthenticated sockets cannot join any room.
    let Some(identity) = resolve_identity(&socket, &state).await else {
        let _ = socket.emit("join-error", &json!({ "channelId": &channel_id, "error": "authentication required" }));
        return;
    };
    let user_id = identity.user_id;

    // A completed automatic ban must fence even a join already waiting here.
    // Retain ordering through history publication as well as room insertion.
    let _channel = crate::channel_access::publication_gate(&state.app, &channel_id).lock().await;

    // DM channel access → can_access_dm; regular channel → can_access_channel.
    // Point lookups (t_6bbbc52a): no full channel-table scans per join.
    let channel_kind: Option<String> = state.app.wdb.get_channel_kind(&channel_id).await;

    let allowed = match channel_kind.as_deref() {
        Some("dm") => can_access_dm(&state, user_id, &channel_id).await,
        _ => can_access_channel(&state, user_id, &channel_id).await,
    };

    if !allowed {
        warn!("[sio] user {} denied access to channel {}", user_id, channel_id);
        let _ = socket.emit("join-error", &json!({ "channelId": &channel_id, "error": "access denied" }));
        return;
    }

    // Channel min_role gate (case-insensitive). Only enforced if a min_role is set.
    // NOTE (t_6bbbc52a audit): no writer currently persists min_role into the
    // channels projection — the gate is inert today; kept byte-compatible.
    if let Ok(Some(channel)) = state.app.wdb.get_channel_raw(&channel_id).await {
        {
            if let Some(min_role_str) = channel.get("min_role").and_then(|v| v.as_str()) {
                let user_role = state.app.get_user_highest_role(user_id).await;
                let role_priority = |r: &str| match r.to_lowercase().as_str() {
                    "owner" => 3,
                    "admin" => 2,
                    "moderator" | "member" => 1,
                    _ => 0,
                };
                if role_priority(&user_role) < role_priority(min_role_str) {
                    warn!("[sio] user {} blocked from channel {}: requires {}, has {}", user_id, channel_id, min_role_str, user_role);
                    let _ = socket.emit("join-error", &json!({ "channelId": &channel_id, "error": "insufficient role" }));
                    return;
                }
            }
        }
    }

    // Read before the room is joined, so that a refusal leaves no open ear.
    let cutoff = match dm_cutoff(&state, user_id, &channel_id).await {
        Ok(cutoff) => cutoff,
        Err(error) => {
            warn!("[sio] join of {} refused: {}", channel_id, error);
            let _ = socket.emit("join-error", &json!({ "channelId": &channel_id, "error": "Messages could not be loaded" }));
            return;
        }
    };

    socket.join(channel_id.clone());

    // First whether it is live: should that change now, the messages of before are not taken for live ones.
    let is_live = state.app.channel_auto_delete_label.read().await
        .get(&channel_id).is_some_and(|label| label == "live");
    let session = state.app.session_messages.read().await;
    let session_msgs = session.get(&channel_id).cloned().unwrap_or_default();
    drop(session);

    // How many messages a room opens with; the rest comes with `load-history`.
    const SNAPSHOT: usize = 50;
    let mut has_more = false;
    let mut all: Vec<Value> = if is_live {
        let mut msgs = session_msgs;
        msgs.sort_by_key(|m| m.get("timestamp").and_then(|v| v.as_i64()).unwrap_or(0));
        // Collapse duplicate message ids — duplicate keys crash Svelte keyed each.
        // Keep the LAST occurrence so the most recent merged row wins, and
        // preserve messages without ids instead of silently dropping them.
        let mut seen = std::collections::HashSet::new();
        msgs.into_iter()
            .rev()
            .filter(|m| {
                let id = m
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_default();
                if id.is_empty() {
                    true
                } else {
                    seen.insert(id)
                }
            })
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect()
    } else {
        // Retained rooms always use the durable tail, even while session
        // memory has recent socket sends. A stale cache must not hide REST
        // sends, older messages, or recovery after reconnect.
        // Resolve author usernames so the client shows a real name (and a
        // `user-<dbId>` id it can look up in its cache) instead of a bare
        // numeric id + empty username that renders as "Unknown user".
        let page = async {
            let (mut messages, mut more) = state.app.wdb.list_messages_within(&channel_id, MessagePageCursor::Latest, SNAPSHOT, PAGE_BYTES).await?;
            let found = messages.len();
            messages.retain(|message| !crate::ai_spaces::is_hidden(cutoff, message.created_at_micros));
            more = more && messages.len() == found && older_is_shown(&state, &channel_id, cutoff, &messages).await?;
            wabidb::error::Result::Ok((messages, more))
        };
        let typed_msgs: Vec<_> = match page.await {
            Ok((messages, more)) => {
                has_more = more;
                messages
            }
            Err(error) => {
                warn!("join history failed for {}: {}", channel_id, error);
                let _ = socket.emit("join-error", &json!({"channelId": &channel_id, "error": "Messages could not be loaded"}));
                return;
            }
        };
        stored_views(&state, typed_msgs, session_msgs).await
    };

    let shown = if is_live {
        crate::message_content::views_since(&state.app, cutoff, &channel_id, all).await
    } else {
        crate::message_content::hide_quotes(&state.app, cutoff, &channel_id, &mut all).await.map(|()| all)
    };
    let mut all = match shown {
        Ok(all) => all,
        Err(error) => {
            warn!("join history failed for {}: {}", channel_id, error);
            let _ = socket.emit("join-error", &json!({"channelId": &channel_id, "error": "Messages could not be loaded"}));
            return;
        }
    };
    if is_live {
        all = crate::latest_messages::newest_to_send(all, PAGE_BYTES);
    }
    attach_reactions(&state, &socket, &mut all).await;
    answered(&socket, &all);
    let payload = json!({ "channelId": channel_id, "messages": all, "hasMore": has_more });
    if let Err(e) = socket.emit("channel-messages", &payload) {
        warn!("[sio] channel-messages failed: {}", e);
    }

    // Emit a live-buffer-snapshot for live channels so the joining client
    // gets the current in-memory buffer (which may differ from WDB history).
    if is_live {
        let cap = state
            .app
            .live_channel_cap
            .read()
            .await
            .get(&channel_id)
            .copied()
            .unwrap_or(1000);
        let session = state.app.session_messages.read().await;
        let msgs: Vec<Value> = session
            .get(&channel_id)
            .map(|v| {
                let mut sorted = v.clone();
                sorted.sort_by_key(|m| m.get("timestamp").and_then(|v| v.as_i64()).unwrap_or(0));
                sorted.into_iter().rev().take(cap as usize).rev().collect()
            })
            .unwrap_or_default();
        drop(session);
        let Ok(msgs) = crate::message_content::views_since(&state.app, cutoff, &channel_id, msgs).await else { return; };
        let msgs = crate::latest_messages::newest_to_send(msgs, PAGE_BYTES);
        answered(&socket, &msgs);
        let snap = json!({ "channelId": channel_id.clone(), "messages": msgs });
        let _ = socket.emit("live-buffer-snapshot", &snap);
    }
}

/// Since when this person sees a DM they deleted once.
async fn dm_cutoff(state: &SioState, user_id: i64, channel_id: &str) -> crate::error::Result<Option<i64>> {
    crate::channel_access::dm_cutoff_of(&state.app, user_id, channel_id).await
}

/// Stored reactions travel with the messages a room loads. Without them every
/// reaction vanished from view on reload or rejoin, though it was still stored.
/// The shape is the one live reaction events build up: emoji id → `user-N` ids.
async fn attach_reactions(state: &SioState, socket: &SocketRef, messages: &mut [Value]) {
    let mut reacted: HashSet<i64> = HashSet::new();
    for message in messages.iter_mut() {
        let Some(id) = message.get("id").and_then(Value::as_str).map(str::to_string) else { continue; };
        let Ok(stored) = state.app.wdb.list_reactions(&id).await else { continue; };
        if stored.is_empty() { continue; }
        let mut by_emoji: std::collections::BTreeMap<String, Vec<(i64, String)>> = Default::default();
        for reaction in stored {
            reacted.insert(reaction.user_id as i64);
            by_emoji.entry(reaction.emote).or_default().push((reaction.created_at_micros, format!("user-{}", reaction.user_id)));
        }
        let reactions: serde_json::Map<String, Value> = by_emoji.into_iter().map(|(emoji, mut users)| {
            users.sort();
            (emoji, json!(users.into_iter().map(|(_, user)| user).collect::<Vec<_>>()))
        }).collect();
        if let Some(object) = message.as_object_mut() { object.insert("reactions".into(), Value::Object(reactions)); }
    }
    if socket.extensions.get::<GuestViewer>().is_some() {
        if let Some(identity) = socket.extensions.get::<SioIdentity>() {
            name_authors_for_guest(&state.app, identity.user_id, reacted).await;
        }
    }
}
