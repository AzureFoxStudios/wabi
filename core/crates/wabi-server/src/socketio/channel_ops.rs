// WDB-compat shim: this file calls `state.app.wdb.X(...)` for
// methods the WDB doesn't have equivalents for yet.

#[allow(dead_code)]
async fn on_create_thread(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("parentChannelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => {
            let _ = socket.emit("create-thread-error", &json!({"error": "Missing parentChannelId"}));
            return;
        }
    };
    let name = match data.get("name").and_then(|v| v.as_str()) {
        Some(n) => n.to_string(),
        None => {
            let _ = socket.emit("create-thread-error", &json!({"error": "Missing name"}));
            return;
        }
    };

    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "create-thread-error").await else { return; };
    let user_id = identity.user_id;
    let channel = match crate::channel_access::require_chat_participation(&state.app, user_id, &channel_id).await {
        Ok(channel) => channel,
        Err(error) => {
            let _ = socket.emit("create-thread-error", &json!({"error": error.to_string()}));
            return;
        }
    };
    // A thread title is server-readable text: same boundary as a plaintext send.
    let encryption_policy =
        match crate::api::e2ee::admit_readable_text(&state.app, &channel, user_id, "Forum threads and posts").await {
            Ok(guard) => guard,
            Err(error) => {
                let _ = socket.emit("create-thread-error", &json!({"channelId": channel_id, "error": error.to_string()}));
                return;
            }
        };
    let words = crate::writing_limits::Words { names: Vec::new(), body: &name };
    if let Err(crate::error::AppError::TooMuch { code, message, .. }) =
        crate::writing_limits::admit(&state.app, user_id, words, None).await
    {
        let _ = socket.emit("create-thread-error", &json!({"channelId": channel_id, "code": code, "error": message}));
        return;
    }
    let created = state.app.wdb.create_forum_thread(&channel_id, &name, user_id as u64, None, None, None).await;
    drop(encryption_policy);

    match created {
        Ok(thread_id) => {
            crate::socketio::spawn_channel_push(
                state.app.clone(), channel_id.clone(), user_id, identity.username.clone(),
            );
            let _ = socket.emit("thread-created", &json!({
                "channelId": channel_id,
                "threadId": thread_id,
                "name": name,
            }));
            let _ = io.to(channel_id.clone()).emit("thread-created", &json!({
                "channelId": channel_id,
                "threadId": thread_id,
                "name": name,
            })).await;
        }
        Err(e) => {
            warn!("[sio] create-thread failed: {}", e);
            let _ = socket.emit("create-thread-error", &json!({"error": format!("Failed to create thread: {}", e)}));
        }
    }
}

#[allow(dead_code)]
async fn on_pin_channel(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };

    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "pin-channel-error").await else { return; };
    let user_id = identity.user_id;

    if let Err(e) = state.app.wdb.ingest_event("channel", "pin", &json!({
        "channelId": channel_id,
        "userId": user_id,
    })).await {
        warn!("[sio] pin-channel failed: {}", e);
        let _ = socket.emit("pin-channel-error", &json!({"error": "Failed to pin channel"}));
        return;
    }

    let _ = socket.emit("channel-pinned", &json!({"channelId": channel_id}));
    let _ = io.to(format!("user-{user_id}")).emit("channel-pinned", &json!({"channelId": channel_id})).await;
}

#[allow(dead_code)]
async fn on_unpin_channel(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };

    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "unpin-channel-error").await else { return; };
    let user_id = identity.user_id;

    if let Err(e) = state.app.wdb.ingest_event("channel", "unpin", &json!({
        "channelId": channel_id,
        "userId": user_id,
    })).await {
        warn!("[sio] unpin-channel failed: {}", e);
        let _ = socket.emit("unpin-channel-error", &json!({"error": "Failed to unpin channel"}));
        return;
    }

    let _ = socket.emit("channel-unpinned", &json!({"channelId": channel_id}));
    let _ = io.to(format!("user-{user_id}")).emit("channel-unpinned", &json!({"channelId": channel_id})).await;
}

/// Classify a reorder batch: whether every id and parent is a shared channel,
/// and which Voice rooms would gain or lose a Voice parent.
#[allow(dead_code)]
async fn reorder_batch_links(state: &SioState, channels: &[Value]) -> (bool, Vec<String>) {
    // Shared sidebar ordering must never mutate or expose private group IDs,
    // including through a client-supplied private parent. Validate the complete
    // batch before applying any position changes.
    let mut relinked: Vec<String> = Vec::new();
    for entry in channels {
        let mut stored_parent = None;
        for id in [entry.get("id"), entry.get("parentId")].into_iter().flatten().filter_map(Value::as_str) {
            match state.app.wdb.get_channel(id).await {
                Ok(Some(c)) if !crate::channel_access::is_conversation(c.channel_kind) => {
                    if entry.get("id").and_then(Value::as_str) == Some(id) { stored_parent = c.parent_id; }
                }
                // A row that only repeats a parent that is gone moves nothing;
                // it must not stop the owner from ordering the other rooms.
                Ok(None) if stored_parent.as_deref() == Some(id) => {}
                _ => return (false, relinked),
            }
        }
        // A Voice child's Voice parent carries access policy (channel_access
        // treats it as the authority for its breakouts), so only admins may
        // create or remove that link. Compare with the current parent: the
        // sidebar echoes it for rows it only reorders. An old parent that can
        // no longer be read counts as Voice (channel_access fails closed on it).
        let Some(id) = entry.get("id").and_then(Value::as_str) else { continue; };
        let Ok(Some(channel)) = state.app.wdb.get_channel(id).await else { continue; };
        let new_parent = entry.get("parentId").and_then(Value::as_str);
        if channel.channel_kind != wabidb::domain::ChannelKind::Voice
            || new_parent == channel.parent_id.as_deref()
        {
            continue;
        }
        let mut voice_link = false;
        for pid in [channel.parent_id.as_deref(), new_parent].into_iter().flatten() {
            if !matches!(state.app.wdb.get_channel(pid).await,
                Ok(Some(p)) if p.channel_kind != wabidb::domain::ChannelKind::Voice)
            {
                voice_link = true;
            }
        }
        if voice_link {
            relinked.push(id.to_string());
        }
    }
    (true, relinked)
}

/// Whether giving each channel in `changes` its requested parent would put a
/// channel inside itself or one of its own descendants, counting the stored
/// parents of every other channel. A channel list that cannot be read counts
/// as a loop: nothing is written over a tree that could not be checked.
#[allow(dead_code)]
async fn parent_change_creates_cycle(state: &SioState, changes: &[(&str, Option<&str>)]) -> bool {
    let Ok(stored) = state.app.wdb.list_channels(None).await else { return true; };
    let mut parents: HashMap<String, Option<String>> =
        stored.into_iter().map(|c| (c.channel_id, c.parent_id)).collect();
    // Walk only from channels whose parent changes: a new loop must contain a
    // changed link, and a loop already stored that the batch merely echoes
    // must not refuse an unrelated reorder. An unknown id counts as changed.
    let moved: Vec<&str> = changes
        .iter()
        .filter(|(id, parent)| parents.get(*id).map(|p| p.as_deref()) != Some(*parent))
        .map(|(id, _)| *id)
        .collect();
    for (id, parent) in changes {
        parents.insert((*id).to_string(), parent.map(str::to_string));
    }
    for id in moved {
        let mut seen = HashSet::new();
        let mut current = Some(id.to_string());
        while let Some(cur) = current {
            // The map is finite, so every walk either ends or repeats.
            if !seen.insert(cur.clone()) {
                return true;
            }
            current = parents.get(&cur).cloned().flatten();
        }
    }
    false
}

/// Somebody who does not see the room another one stands in is told that it stands
/// by itself, and so says of it. That must not take it out of there: such an entry
/// gets the stored parent. Returns the batch and the rooms this was done for. A room
/// the caller does not see either was never shown to them so: the entry stays as it is.
async fn with_hidden_parents(state: &SioState, user_id: i64, channels: &[Value]) -> (Vec<Value>, HashSet<String>) {
    let mut channels = channels.to_vec();
    let mut hidden = HashSet::new();
    let Some(blacklist) = state.app.get_blacklist().await else { return (channels, hidden) };
    for entry in channels.iter_mut().filter(|entry| entry.get("parentId").is_none_or(|parent| !parent.is_string())) {
        let Some(id) = entry.get("id").and_then(Value::as_str).map(str::to_owned) else { continue };
        let Ok(Some(channel)) = state.app.wdb.get_channel(&id).await else { continue };
        if matches!(crate::channel_access::shown_in_room_list(&state.app, &blacklist, user_id, &channel).await, Ok(true))
            && crate::channel_access::parent_is_hidden(&state.app, user_id, &channel).await
        {
            entry["parentId"] = json!(channel.parent_id);
            hidden.insert(id);
        }
    }
    (channels, hidden)
}

/// Whether every room in the list, and every new place in the tree, are ones this person
/// is shown. Only a parent that `with_hidden_parents` filled in, of the rooms in `filled_in`,
/// is not asked about; one that is gone is for the other checks.
async fn moves_only_what_is_shown(state: &SioState, user_id: i64, channels: &[Value], filled_in: &HashSet<String>) -> bool {
    let Some(blacklist) = state.app.get_blacklist().await else { return false };
    for entry in channels {
        let Some(id) = entry.get("id").and_then(Value::as_str) else { continue };
        // One that is not there is for the other checks.
        let Ok(Some(channel)) = state.app.wdb.get_channel(id).await else { continue };
        let parent = entry.get("parentId").and_then(Value::as_str);
        let mut concerned = vec![channel];
        if let Some(parent) = parent.filter(|_| !filled_in.contains(id)) {
            concerned.extend(state.app.wdb.get_channel(parent).await.ok().flatten());
        }
        for channel in &concerned {
            if !matches!(crate::channel_access::shown_in_room_list(&state.app, &blacklist, user_id, channel).await, Ok(true)) {
                return false;
            }
        }
    }
    true
}

#[allow(dead_code)]
async fn on_reorder_channels(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let channels = match data.get("channels").and_then(|v| v.as_array()) {
        Some(list) => list,
        None => return,
    };
    let Some(asked_by) = socket.extensions.get::<SioIdentity>().map(|handshake| handshake.user_id) else { return; };
    let (channels, parents_not_shown) = with_hidden_parents(&state, asked_by, channels).await;
    let channels = channels.as_slice();

    // Only store reads before the lock: whether a voice link changes decides
    // which membership lock to take, and that lock must come before this
    // event's credential reader. The batch is classified again under the lock.
    let (_, relinking) = reorder_batch_links(&state, channels).await;
    // A changed voice link changes who may access the moved room and its
    // breakouts. Hold the membership writer across the writes and evictions
    // (as set_channel_gate does) so no admission races the new policy.
    // Membership precedes credentials: take the writer (or the shared
    // reader) before resolve_identity, never while this event holds its
    // revocations reader. The handshake account only chooses the lock, so a
    // non-admin never queues the writer; the checks below are authoritative.
    let writer_wanted = !relinking.is_empty() && match socket.extensions.get::<SioIdentity>() {
        Some(handshake) if !handshake.is_guest => state.app.is_admin(handshake.user_id).await,
        _ => false,
    };
    // Who sees the rooms until now, worked out before anybody has to wait, and
    // only for somebody the role gate below can let through.
    let staff = match socket.extensions.get::<SioIdentity>().filter(|handshake| !handshake.is_guest).map(|handshake| handshake.user_id) {
        Some(user_id) => state.app.is_admin(user_id).await || state.app.has_role(user_id, "Moderator").await,
        None => false,
    };
    let mut rooms: Vec<String> = channels.iter().flat_map(|entry| [entry.get("id"), entry.get("parentId")])
        .flatten().filter_map(Value::as_str).map(str::to_string).collect();
    if writer_wanted { rooms.extend(breakout_ids(&state.app).await); }
    let seen = if staff { Some(rooms_seen(&state.app, &io, None, rooms.clone()).await) } else { None };
    let (_shared_membership, membership) = if writer_wanted {
        (None, Some(state.app.membership_gate.write().await))
    } else {
        (Some(state.app.membership_gate.clone().read_owned().await), None)
    };
    let seen = match seen { Some(seen) => Some(confirm_seen(seen, &state.app, &io, &rooms).await), None => None };
    let (shared_only, relinked) = reorder_batch_links(&state, channels).await;
    let shown = moves_only_what_is_shown(&state, asked_by, channels, &parents_not_shown).await;

    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let caller_id = identity.user_id;
    if identity.is_guest {
        let _ = socket.emit("reorder-channels-error", &json!({"error": "Authentication required"}));
        return;
    }

    // Role gate: only Owner / Admin / Moderator may rearrange channels for
    // everyone. Communities decide who their moderators are via role
    // assignment, so the Moderator role IS the community opt-in. Mirrors the
    // client-side canReorderChannels gate in ChannelSidebar.svelte.
    let role = state.app.get_user_highest_role(caller_id).await;
    if !matches!(role.to_ascii_lowercase().as_str(), "owner" | "admin" | "moderator") {
        warn!("[sio] reorder-channels denied for user {} (role {})", caller_id, role);
        let _ = socket.emit(
            "reorder-channels-error",
            &json!({"error": "You do not have permission to rearrange channels"}),
        );
        return;
    }
    // A room they are not shown is answered like one that is not there.
    if !shared_only || !shown {
        let _ = socket.emit("reorder-channels-error", &json!({"error":"Only shared channels can be reordered"}));
        return;
    }
    if !relinked.is_empty() && (membership.is_none() || !state.app.is_admin(caller_id).await) {
        let _ = socket.emit(
            "reorder-channels-error",
            &json!({"error": "Only administrators can move voice channels into or out of a voice channel"}),
        );
        return;
    }
    for id in &relinked {
        if let Some(error) = unlink_refusal(&state, caller_id, id).await {
            let _ = socket.emit("reorder-channels-error", &json!({"error": error}));
            return;
        }
    }
    let seen = match seen { Some(seen) => seen, None => rooms_seen(&state.app, &io, None, rooms.clone()).await };
    // Held from the loop check through the last write: an opposing move from
    // another socket must check against this batch's tree, not the one before.
    let tree = state.app.channel_tree_lock.lock().await;
    let changes: Vec<(&str, Option<&str>)> = channels
        .iter()
        .filter_map(|entry| {
            let id = entry.get("id").and_then(Value::as_str)?;
            Some((id, entry.get("parentId").and_then(Value::as_str)))
        })
        .collect();
    if parent_change_creates_cycle(&state, &changes).await {
        let _ = socket.emit(
            "reorder-channels-error",
            &json!({"error": "A channel cannot be placed inside itself or one of its own subchannels"}),
        );
        return;
    }
    let ai_spaces = match crate::ai_spaces::before_moves(&state.app, &changes, caller_id).await {
        Ok(before) => before,
        Err(refusal) => {
            let _ = socket.emit("reorder-channels-error", &json!({"error": refusal.message()}));
            return;
        }
    };
    let mut moved: HashSet<String> = HashSet::new();
    for entry in channels {
        let id = match entry.get("id").and_then(|v| v.as_str()) {
            Some(id) => id.to_string(),
            None => continue,
        };
        let position = entry.get("position").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
        let parent_id = entry.get("parentId").and_then(|v| v.as_str());
        if !matches!(state.app.wdb.get_channel(&id).await,
            Ok(Some(stored)) if stored.position == position && stored.parent_id.as_deref() == parent_id) {
            moved.insert(id.clone());
        }

        // Single durable event per channel, routed through `update_channel`
        // so it lands as `channel_updated` — the event type the channels
        // projection actually merges (projections/channels.rs). The old
        // `ingest_event("channel", "update_settings")` call was translated
        // into `channel_settings_updated`, which only the AUDIT projection
        // consumes: positions/folder moves silently reverted on every page
        // load. `update_channel` sends exactly the fields present
        // (channel_id + position + parent_id), so it is still one event.
        let mut patch = serde_json::Map::new();
        patch.insert("position".to_string(), json!(position));
        patch.insert(
            "parent_id".to_string(),
            match parent_id {
                Some(pid) => json!(pid),
                None => json!(serde_json::Value::Null),
            },
        );

        if let Err(e) = state
            .app
            .wdb
            .update_channel(&id, &serde_json::Value::Object(patch), caller_id as u64)
            .await
        {
            warn!("[sio] reorder-channels: failed to update {}: {}", id, e);
        }
    }
    drop(tree);
    if membership.is_some() {
        for id in &relinked {
            crate::socketio::evict_channel_disallowed(&io, &state.app, id, &seen).await;
        }
        crate::api::server_center::evict_inherited_voice_policy(&io, &state.app, None, &seen).await;
        for id in &relinked {
            refresh_voice_after_relink(&state, &io, id).await;
        }
    }
    drop(membership);
    crate::ai_spaces::after_moves(&state.app, ai_spaces, caller_id, Some(&seen)).await;

    let reordered: Vec<Value> = channels.iter().map(|entry| {
        // Always include parentId (null clears folder membership). Omitting it
        // left clients with stale optimistic parentId after refresh-less peers.
        let parent = entry.get("parentId").cloned().unwrap_or(Value::Null);
        json!({
            "id": entry.get("id").and_then(|v| v.as_str()).unwrap_or(""),
            "position": entry.get("position").and_then(|v| v.as_i64()).unwrap_or(0),
            "parentId": parent,
        })
    }).collect();

    drop(_shared_membership);
    // The caller sees every room it sent. Everybody else hears of their own.
    // Only a voice link changes who sees a room, so only then is it asked again.
    if !relinked.is_empty() { emit_rooms_gained(&io, &state.app, &seen, &rooms).await; }
    let sees = if relinked.is_empty() { seen } else { seen_after_change(seen, &state.app, &io, breakout_ids(&state.app).await.into_iter().chain(relinked)).await };
    emit_channels_reordered(&io, &state.app, &sees, Some(&socket.id.to_string()), &reordered, &moved).await;
    let mut reordered = reordered;
    for entry in &mut reordered {
        if entry["id"].as_str().is_some_and(|id| parents_not_shown.contains(id)) { entry["parentId"] = Value::Null; }
    }
    // Last, so that its answer means everybody was told.
    let _ = socket.emit("channels-reordered", &json!({"channels": reordered}));
}
