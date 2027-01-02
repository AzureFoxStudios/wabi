// WDB-compat shim: this file calls `state.app.wdb.X(...)` for
// methods the WDB doesn't have equivalents for yet.

/// Apply the server safety rules to plaintext a member is about to publish,
/// as a new message or as an edit. Timeout and Ban take effect here. `Err`
/// carries the refusal code and text; `Ok(Some(rule))` is a Flag match the
/// caller records once the write has landed. An admin is treated as the owner
/// chose (`safety_treatment`); `own_message` is false for an edit of somebody
/// else's.
///
/// Runs under the retention lock, so what a Timeout or Ban does to open rooms
/// happens in a task of its own.
async fn apply_safety_rules(
    state: &SioState, blacklist: &crate::blacklist::BlacklistManager,
    channel_id: &str, user_id_num: i64, text: &str, is_private_conversation: bool, own_message: bool,
) -> Result<Option<crate::api::server_center::SafetyRule>, (&'static str, String)> {
    use crate::api::server_center::SafetyTreatment;
    let treatment = crate::api::server_center::safety_treatment(&state.app, user_id_num, own_message).await;
    if treatment == SafetyTreatment::Skip { return Ok(None); }
    let safety_rule = match crate::api::server_center::evaluate_safety_rules(&state.app, text, is_private_conversation).await {
        Ok(rule) => rule,
        Err(error) => {
            warn!("[safety] policy unreadable; refused message: {error}");
            return Err(("safety_unavailable", "Server safety policy could not be checked.".into()));
        }
    };
    let Some(rule) = safety_rule else { return Ok(None); };
    let reason = rule.reason.clone().unwrap_or_else(|| format!("Safety rule: {}", rule.name));
    match &rule.action {
        crate::api::server_center::SafetyAction::Flag => Ok(Some(rule)),
        crate::api::server_center::SafetyAction::Delete => {
            Err(("safety_rule", format!("Message blocked by server safety rule: {}", rule.name)))
        }
        crate::api::server_center::SafetyAction::Warn => Err(("safety_warning", reason)),
        crate::api::server_center::SafetyAction::Timeout | crate::api::server_center::SafetyAction::Ban
            if treatment == SafetyTreatment::BlockOnly =>
        {
            Err(("safety_rule", format!("Message blocked by server safety rule: {}", rule.name)))
        }
        crate::api::server_center::SafetyAction::Timeout => {
            let minutes = crate::api::server_center::safety_timeout_minutes(&rule);
            let expires_at = chrono::Utc::now().timestamp() as u64 + minutes * 60;
            match blacklist.restrict_channel_by_rule(channel_id, user_id_num, &reason, Some(expires_at)).await {
                Ok(()) => {
                    if !is_private_conversation { spawn_timed_out_removal(&state.app, user_id_num); }
                    Err(("safety_timeout", format!("Timed out for {minutes} minute(s): {reason}")))
                }
                Err(error) => {
                    warn!("[safety] timeout rule '{}' failed to mute user {}: {}", rule.name, user_id_num, error);
                    Err(("safety_rule_failed", "A server safety rule matched, but its action could not be completed.".into()))
                }
            }
        }
        crate::api::server_center::SafetyAction::Ban => {
            match blacklist.restrict_channel_by_rule(channel_id, user_id_num, &reason, None).await {
                Ok(()) => {
                    crate::api::livekit_removal::channel_banned(&state.app, user_id_num, channel_id);
                    spawn_channel_eviction(&state.app, channel_id, user_id_num);
                    Err(("safety_ban", format!("Banned from this channel: {reason}")))
                }
                Err(error) => {
                    warn!("[safety] ban rule '{}' failed to ban user {}: {}", rule.name, user_id_num, error);
                    Err(("safety_rule_failed", "A server safety rule matched, but its action could not be completed.".into()))
                }
            }
        }
    }
}

/// Members to wake for a new channel message: everyone but the sender who
/// switched this channel on, has a device, was not woken for it a moment ago,
/// and is a member who can still open the channel. A channel ban (or a role
/// gate) keeps the member row, so the row alone does not entitle an account to
/// push. Fails closed per recipient when access cannot be checked. The access
/// check runs per account, so it comes last: a large channel costs only the
/// accounts that asked for push, not every member.
pub async fn push_recipients(state: &AppState, channel_id: &str, sender: i64) -> Vec<i64> {
    use crate::api::push::{woken_recently, PushKind};
    let mut recipients = Vec::new();
    for recipient in state.push_store.accounts_with_push_channel(channel_id).await {
        if recipient == sender || woken_recently(recipient, PushKind::ChannelMessage, channel_id) {
            continue;
        }
        // `require_access` also admits admins who never joined; push is for
        // members only.
        if matches!(crate::channel_access::is_member(state, recipient, channel_id).await, Ok(true))
            && crate::channel_access::require_access(state, recipient, channel_id).await.is_ok()
        {
            recipients.push(recipient);
        }
    }
    recipients
}

/// Wake the devices of a channel's members without delaying the message
/// itself: choosing the recipients runs on its own task. Chat messages by
/// people, posts by bots and AI apps, and forum posts all come through here.
pub fn spawn_channel_push(state: Arc<AppState>, channel_id: String, sender: i64, from: String) {
    tokio::spawn(async move {
        for recipient in push_recipients(&state, &channel_id, sender).await {
            crate::api::push::spawn_notify(
                state.clone(), recipient,
                crate::api::push::PushKind::ChannelMessage,
                from.clone(), channel_id.clone(),
            );
        }
    });
}

/// Bring a message that was just kept to the open apps, and wake phones. For both
/// ways to send one: the live connection and `POST /api/messages`. The caller holds
/// the channel's publication gate; `message` is what the apps show. An app that has
/// no place left for it connects again and loads the room (`must_arrive`).
pub async fn deliver_message(
    app: &Arc<AppState>, io: &SocketIo, blacklist: &crate::blacklist::BlacklistManager,
    channel_id: &str, is_dm: bool, sender: i64, sender_name: &str, message: Value,
) {
    let payload = json!({ "channelId": channel_id, "message": message });
    if is_dm {
        // Route by current account membership so the recipient's other tabs
        // and newly connected devices receive a DM even before opening it.
        // Do not also emit to the channel room: that duplicates each message.
        match app.wdb.list_channel_members(channel_id).await {
            Ok(all_members) => {
                // A channel ban keeps the member row; the banned account must
                // not keep receiving new messages on its account room.
                let mut members = Vec::with_capacity(all_members.len());
                // Nor does one who deleted the DM: it does not come back to them. With each
                // member goes from when on they see it, if they deleted it once.
                for member in all_members {
                    if blacklist.is_channel_banned(channel_id, member.user_id as i64).await.is_some() {
                        continue;
                    }
                    match app.conversation_hidden.mark(channel_id, member.user_id as i64) {
                        Ok(Some(mark)) if mark.deleted => {}
                        Ok(mark) => members.push((member, mark.map(|mark| mark.hidden_before_micros))),
                        Err(error) => warn!("Who deleted {} cannot be read: {}", channel_id, error),
                    }
                }
                // Wake the other members' devices (browser push / UnifiedPush).
                // Payload carries only the sender and conversation, never the
                // text, and honours each account's push preferences.
                for (member, _) in &members {
                    let recipient = member.user_id as i64;
                    if recipient != sender {
                        crate::api::push::spawn_notify(
                            app.clone(), recipient,
                            crate::api::push::PushKind::DirectMessage,
                            sender_name.to_string(), channel_id.to_string(),
                        );
                    }
                }
                // Who deleted this DM once gets the message without a quote of
                // what they no longer see.
                let mut rooms = Vec::new();
                for (member, cutoff) in members {
                    let room = format!("user-{}", member.user_id);
                    if cutoff.is_none() || payload["message"]["replyTo"].is_null() {
                        rooms.push(room);
                        continue;
                    }
                    let mut own = [payload["message"].clone()];
                    if crate::message_content::hide_quotes(app, cutoff, channel_id, &mut own).await.is_err() {
                        own[0]["replyTo"] = Value::Null;
                    }
                    let own = json!({ "channelId": channel_id, "message": own[0] });
                    if let Err(error) = must_arrive(io.to(room).emit("message", &own)).await {
                        warn!("Failed to broadcast DM {}: {}", channel_id, error);
                    }
                }
                if let Err(error) = must_arrive(emit_to_rooms_nonempty(io, rooms, "message", &payload)).await {
                    warn!("Failed to broadcast DM {}: {}", channel_id, error);
                }
            }
            Err(error) => warn!("Failed to load DM recipients for {}: {}", channel_id, error),
        }
    } else {
        // Everything that is not a DM wakes devices: the per-channel list in
        // settings is the switch, read before any access check and again per
        // recipient inside notify_user, so members who did not switch this
        // channel on never dispatch and the payload still carries no message
        // text. Mentions / followed-channel
        // push remain separate, unwired work.
        spawn_channel_push(app.clone(), channel_id.to_string(), sender, sender_name.to_string());
        if let Err(error) = must_arrive(io.to(channel_id.to_string()).emit("message", &payload)).await {
            warn!("Failed to broadcast message: {}", error);
        }
    }
}

#[allow(dead_code)]
async fn on_message(socket: SocketRef, mut cmd: Value, state: SioState, io: SocketIo) {
    let client_message_id = cmd.get("clientMessageId").and_then(Value::as_str).map(String::from);
    let channel_id = cmd.get("channelId").and_then(Value::as_str).map(String::from);
    let fail = |code: &str, outcome: &str, error: &str| {
        let _ = socket.emit("message-error", &json!({
            "channelId": channel_id, "clientMessageId": client_message_id,
            "code": code, "outcome": outcome, "error": error,
        }));
    };
    let channel_id = match channel_id.as_deref() {
        Some(id) if !id.trim().is_empty() => id.to_string(),
        _ => { fail("invalid_request", "rejected", "Choose a channel before sending a message."); return; }
    };
    if cmd.get("text").is_some_and(|value| !value.is_string())
        || cmd.get("type").is_some_and(|value| !value.is_string())
        // The app's own has the id of the room and some fifty characters more.
        || cmd.get("clientMessageId").is_some_and(|value| value.as_str().is_none_or(|id| id.len() > 512))
    {
        fail("invalid_request", "rejected", "The message request is invalid.");
        return;
    }
    crate::upload_uses::plain_message_addresses(&mut cmd);
    let text = cmd.get("text").and_then(Value::as_str).unwrap_or("").to_string();
    if cmd.get("type").and_then(Value::as_str).unwrap_or("text") == "text" && text.trim().is_empty() {
        fail("invalid_request", "rejected", "Enter a message before sending.");
        return;
    }
    if let Some((code, error)) = crate::message_content::send_refusal(&cmd) {
        fail(code, "rejected", error);
        return;
    }

    let Some(identity) = resolve_identity(&socket, &state).await else {
        fail("authentication_required", "rejected", "Sign in before sending a message.");
        return;
    };
    let user_id_num = identity.user_id;
    let username = identity.username;
    if user_id_num <= 0 {
        fail("authentication_required", "rejected", "Sign in before sending a message.");
        return;
    }
    let carries = crate::message_content::carried(&cmd);
    let sent = crate::message_repeats::Sent {
        user_id: user_id_num, channel_id: &channel_id, client_message_id: client_message_id.as_deref(), text: &text, carries: &carries,
    };
    // True when this message is here already, or nobody can tell. Its writer hears the first receipt
    // once more and nobody else hears anything. Asked before the checks: somebody who was timed out
    // since would otherwise be told that it wasn't sent.
    let repeated = || async {
        match sent.known(&state.app).await {
            Ok(None) => return false,
            Ok(Some(known)) => {
                let _ = socket.emit("message-accepted", &json!({
                    "channelId": channel_id, "messageId": known.message_id, "clientMessageId": client_message_id, "timestamp": known.timestamp,
                }));
                if known.deleted {
                    let _ = socket.emit("message-deleted", &json!({ "channelId": channel_id, "messageId": known.message_id }));
                }
            }
            Err(error) => {
                warn!("[sio] could not look for an earlier copy of a message: {error}");
                fail("persistence_unconfirmed", "unknown", "Delivery could not be confirmed. Check history before sending again.");
            }
        }
        true
    };
    if repeated().await { return; }
    let reached_by = socket.req_parts();
    let reached_by = reached_by.headers.get(axum::http::header::HOST).and_then(|host| host.to_str().ok())
        .or_else(|| reached_by.uri.authority().map(|host| host.as_str())).unwrap_or("");
    crate::upload_uses::shorten_own_attachments(&state.app, reached_by, &mut cmd).await;

    let channel_kind: Option<String> = state.app.wdb.get_channel_kind(&channel_id).await;
    // Access before the rules gate: a missing DM id and someone else's DM
    // must give an outsider the same refusal.
    let allowed = match channel_kind.as_deref() {
        Some("dm") => can_access_dm(&state, user_id_num, &channel_id).await,
        _ => can_access_channel(&state, user_id_num, &channel_id).await,
    };
    if !allowed {
        warn!("[sio] user {} denied message to channel {}", user_id_num, channel_id);
        fail("access_denied", "rejected", "You do not have access to this channel.");
        return;
    }
    let Some(blacklist) = state.app.get_blacklist().await else {
        fail("authorization_unavailable", "rejected", "Channel restrictions could not be checked.");
        return;
    };
    // Asked again after each wait below: a burst of messages queues up behind
    // the one that got its sender timed out.
    let restricted = || async {
        match crate::channel_access::require_unrestricted(&state.app, user_id_num, &channel_id).await {
            Ok(()) => return false,
            Err(crate::error::AppError::Restricted { code, message, until }) => {
                let _ = socket.emit("message-error", &json!({
                    "channelId": channel_id, "clientMessageId": client_message_id,
                    "code": code, "outcome": "rejected", "error": message, "until": until,
                }));
            }
            Err(error) => {
                warn!("[sio] could not check message restrictions: {error}");
                fail("authorization_unavailable", "rejected", "Channel permissions could not be checked. The message was not sent.");
            }
        }
        true
    };
    if restricted().await { return; }
    if !matches!(channel_kind.as_deref(), Some("dm" | "group")) && !state.app.is_owner(user_id_num).await {
        match crate::api::server_center::rules_required_for_post(&state.app, user_id_num).await {
            Ok(true) => { fail("rules_ack_required", "rejected", "Read and acknowledge this server's current rules before posting."); return; }
            Ok(false) => {}
            Err(error) => {
                warn!("[rules] could not read rules policy: {error}");
                fail("rules_unavailable", "rejected", "Server rules could not be checked.");
                return;
            }
        }
    }
    // Answer 14: only moderators and above post in Announcement channels. Read
    // the stored kind, not get_channel_kind, which hides a read error as None.
    let poster_check = match state.app.wdb.get_channel(&channel_id).await {
        Ok(Some(channel)) => {
            crate::channel_access::require_announcement_poster(&state.app, user_id_num, channel.channel_kind).await
        }
        Ok(None) | Err(_) => Err(crate::error::AppError::Internal("Channel posting rule could not be checked".into())),
    };
    match poster_check {
        Ok(()) => {}
        Err(crate::error::AppError::Forbidden(_)) => {
            fail("announcement_staff_only", "rejected", "Only moderators and above can post in announcement channels.");
            return;
        }
        Err(_) => {
            fail("authorization_unavailable", "rejected", "Channel permissions could not be checked. The message was not sent.");
            return;
        }
    }

    // Encryption transitions and durable message writes share one ordering
    // boundary, including the new-room pending state and explicit fallback.
    let retention_guard = state.app.retention_policy_lock.read().await;
    // Of two copies at once the second waits here until the first is written, and then sees it.
    let only_copy = sent.turn(&state.app).await;
    if repeated().await { return; }
    if restricted().await { return; }
    if let Err(error) = state.app.wdb.require_local_room_owner(&channel_id, "send_message") {
        warn!("[sio] local room write refused: {error}");
        fail("room_not_local", "rejected", "This room is assigned to another node and cannot accept a write here.");
        return;
    }
    // Privacy boundary first. Once a private room is E2EE, plaintext is never
    // accepted as that room's message body. Membership/device changes fail
    // closed until a participant rotates the room key.
    let e2ee = match crate::api::e2ee::validate_outbound_message(
        &state.app, &channel_id, user_id_num, &text,
    ).await {
        Ok(value) => value,
        Err(error) => {
            warn!("[e2ee] rejected message from user {} in {}: {}", user_id_num, channel_id, error);
            fail("e2ee_required", "rejected", &error);
            return;
        }
    };

    let mut safety_flag = None;
    if !e2ee && !state.app.is_owner(user_id_num).await {
        let is_private_conversation = matches!(channel_kind.as_deref(), Some("dm" | "group"));
        match apply_safety_rules(&state, &blacklist, &channel_id, user_id_num, &text, is_private_conversation, true).await {
            Ok(rule) => safety_flag = rule,
            Err((code, error)) => { fail(code, "rejected", &error); return; }
        }
    }

    let stable_id = format!("user-{}", user_id_num);
    let color = {
        let connected = state.connected_users.read().await;
        connected.get(&socket.id.to_string()).map(|u| u.color.clone()).unwrap_or_else(|| "#98D8C8".to_string())
    };
    // Policy transitions and message commits share one ordering boundary.
    // Otherwise a message can select an old mode but land in a new epoch.
    let is_live = match state.app.wdb.room_is_live(&channel_id) {
        Ok(live) => live,
        Err(error) => {
            warn!("[sio] how long {channel_id} keeps its messages cannot be read: {error}");
            fail("persistence_failed", "rejected", "The message could not be saved");
            return;
        }
    };
    // Recheck current access after waiting and retain it through publication.
    // Stored messages of a room share a save. A Live one is kept and told in one
    // step, or somebody who joins in between gets it twice.
    let turn = if is_live || state.app.wdb.is_ahead_of_the_clock(&channel_id) {
        crate::channel_access::message_turn(&state.app, &channel_id).await
    } else {
        crate::channel_access::message_turn_beside_others(&state.app, &channel_id).await
    };
    let Some(identity) = resolve_identity(&socket, &state).await else {
        fail("authentication_required", "rejected", "Sign in before sending a message.");
        return;
    };
    if !can_access_channel(&state, identity.user_id, &channel_id).await {
        fail("access_denied", "rejected", "You do not have access to this channel.");
        return;
    }
    if restricted().await { return; }
    let mut timestamp = state.app.wdb.now_in(&channel_id) / 1000;
    // Written where nothing is kept. Whether the room may keep it now is for its writer to say.
    if !is_live && cmd["live"] == true {
        fail("room_keeps_now", "rejected", "This room keeps its messages now. Send it again if it may be kept.");
        return;
    }
    let requested_spoiler = cmd.get("isSpoiler").and_then(|v| v.as_bool()).unwrap_or(false);
    let channel_force_spoiler = state.app.wdb.get_channel(&channel_id).await.ok().flatten().map(|c| c.force_spoiler).unwrap_or(false);
    let is_spoiler = if e2ee { false } else { requested_spoiler || channel_force_spoiler };

    let mut files = match crate::message_content::attachments(&cmd) {
        Ok(files) => files,
        Err(error) => { fail("invalid_request", "rejected", error); return; }
    };
    // An encrypted message carries its reply and media inside the envelope.
    let extras = if e2ee { Ok(Default::default()) } else { crate::message_content::extras(&cmd) };
    let extras = match extras {
        Ok(extras) => extras,
        Err(error) => { fail("invalid_request", "rejected", error); return; }
    };
    if e2ee {
        // Outside the envelope only a reference to an upload the server issued
        // for this conversation may ride along: never a free-text URL.
        for file in &files {
            let issued = match file.file_url.strip_prefix("/uploads/") {
                Some(name) if !name.is_empty() && !name.contains('/') && !name.contains("..") => {
                    state.app.upload_registry.get(name).await.is_some_and(|meta| meta.channel_id.as_deref() == Some(channel_id.as_str()))
                        && !state.app.upload_registry.is_revoked(name).await
                }
                _ => false,
            };
            if !issued {
                fail("e2ee_attachment_invalid", "rejected", "Encrypted messages can only reference files uploaded to this conversation.");
                return;
            }
        }
        for file in &mut files {
            file.file_name = "encrypted.bin".into();
            file.file_size = 0;
        }
    }

    let bytes = crate::event_budget::Weight::bytes(&cmd);
    if let Err(crate::error::AppError::TooMuch { code, message, .. }) = crate::writing_limits::admit_message(&state.app, user_id_num, bytes).await {
        fail(code, "rejected", message);
        return;
    }

    let (message_id, mut place);
    let marked = extras.entities_json.clone();
    if is_live {
        message_id = sent.message_id(true);
        if e2ee {
            state.app.live_encrypted_files.remember(&message_id, files.iter()
                .filter_map(|file| crate::upload_uses::upload_name(&file.file_url)).map(str::to_owned).collect());
        }
        place = turn.handed_over();
    } else {
        let handed_over = state.app.wdb.hand_over_message(&channel_id, user_id_num as u64, &text, is_spoiler, &files, extras, sent.message_id(false)).await;
        // From here on the next message of the room goes on, and is saved with this one.
        place = turn.handed_over();
        let saved = match handed_over {
            Ok((id, stored_at, saving)) => saving.saved().await.map(|_| (id, stored_at)),
            Err(error) => Err(error),
        };
        match saved {
            Ok((id, stored_at)) => { message_id = id; timestamp = stored_at / 1000; }
            Err(wabidb::error::WabiError::Validation { command, .. })
                if command == "room_owner_precondition" => {
                    fail("room_not_local", "rejected", "This room changed owners before the message could be saved. Reconnect and try again.");
                    return;
                }
            Err(e) => {
                warn!("Failed to persist message to WDB: {}", e);
                fail("persistence_unconfirmed", "unknown", "Delivery could not be confirmed. Check history before sending again.");
                return;
            }
        }
    }

    let for_bots = (!e2ee && user_id_num > 0).then(|| crate::bot_delivery::MessageCreatedPayload {
        channel_id: channel_id.clone(), message_id: message_id.clone(), content: text.clone(),
        author: username.clone(), timestamp,
    });

    let mut message_view = if e2ee {
        json!({
            "id": message_id.clone(), "user": username, "userId": stable_id.clone(), "senderStableId": stable_id,
            "color": color, "text": text, "timestamp": timestamp, "bornAt": timestamp, "type": "text",
            "clientMessageId": client_message_id.clone(), "encrypted": true, "isSpoiler": false,
            // The stored upload references stay on the server: the reader's
            // file list is inside the envelope.
            "files": [],
        })
    } else {
        let mut view = json!({
            "id": message_id.clone(), "user": username, "userId": stable_id.clone(), "senderStableId": stable_id,
            "color": color, "text": text, "timestamp": timestamp, "bornAt": timestamp,
            "clientMessageId": client_message_id.clone(), "isSpoiler": is_spoiler,
        });
        crate::message_content::show_sent(&mut view, &cmd, &files, marked);
        view
    };
    state.app.small_copies.mark(&mut message_view);

    if is_live {
        state.app.keep_live_message(&channel_id, message_view.clone()).await;
    } else if let Some(sent) = &client_message_id {
        state.app.sent_ids.remember(&message_id, sent);
    }
    // A second copy of it finds it from here on.
    drop(only_copy);
    // Somebody may delete it now, although the room was not told of it yet: they
    // take the room's turn before they tell of that.
    drop(retention_guard);

    let _ = socket.emit("message-accepted", &json!({
        "channelId": channel_id, "messageId": message_id, "clientMessageId": client_message_id, "timestamp": timestamp,
    }));
    // In the order they were stored, also when an earlier one is slower.
    place.comes().await;
    if let Some(message) = for_bots {
        crate::bot_delivery::deliver_unless_human_space(&state.app, channel_id.clone(), message).await;
    }
    deliver_message(
        &state.app, &io, &blacklist, &channel_id, channel_kind.as_deref() == Some("dm"),
        user_id_num, &username, message_view,
    ).await;
    drop(place);
    crate::api::server_center::report_flagged(&state.app, &channel_id, &message_id, user_id_num, &username, safety_flag.as_ref()).await;
}

/// One page of a room's history: the latest, the ones before or after a
/// message, or the ones around it. A private chat and a community room are read
/// the same way, and each page asks anew who may read the room and from when.
#[allow(dead_code)]
async fn on_load_history(socket: SocketRef, req: Value, state: SioState) {
    let channel_id = match req.get("channelId").and_then(|v| v.as_str()) { Some(id) => id.to_string(), None => return };
    let refuse = |code: &str, error: &str| {
        let _ = socket.emit("history-error", &json!({
            "channelId": &channel_id, "requestId": req.get("requestId"), "code": code, "error": error,
        }));
    };
    let Some(identity) = resolve_identity(&socket, &state).await else {
        refuse("denied", "authentication required");
        return;
    };
    let user_id = identity.user_id;
    if !can_access_channel(&state, user_id, &channel_id).await {
        refuse("denied", "access denied");
        return;
    }
    let unreadable = |error: &dyn std::fmt::Display| {
        warn!("history read failed for {}: {}", channel_id, error);
        refuse("failed", "History could not be loaded");
    };
    let gone = || refuse("gone", "That message is no longer in this room");
    let cutoff = match dm_cutoff(&state, user_id, &channel_id).await {
        Ok(cutoff) => cutoff,
        Err(error) => { unreadable(&error); return; }
    };
    let limit = req.get("limit").and_then(|v| v.as_u64()).unwrap_or(50).min(100) as usize;
    let named = |key: &str| req.get(key).and_then(Value::as_str).filter(|id| !id.is_empty());
    let (before, after, around) = (named("beforeMessageId"), named("afterMessageId"), named("aroundMessageId"));
    if [before, after, around].iter().flatten().count() > 1 {
        refuse("failed", "Choose one history cursor");
        return;
    }
    let is_live = match state.app.wdb.room_is_live(&channel_id) {
        Ok(live) => live,
        Err(error) => { unreadable(&error); return; }
    };
    let mut has_newer = false;
    let (mut messages, has_more): (Vec<Value>, bool) = if is_live {
        let live: Vec<Value> = {
            let session = state.app.session_messages.read().await;
            session.get(&channel_id).map(|msgs| msgs.iter().rev().take(limit).rev().cloned().collect()).unwrap_or_default()
        };
        match crate::message_content::views_since(&state.app, cutoff, &channel_id, live).await {
            Ok(messages) => (messages, false),
            Err(error) => { unreadable(&error); return; }
        }
    } else {
        let history = if let Some(id) = around {
            // Of another room, removed, or hidden from this person: the same answer.
            match state.app.wdb.get_message_typed(id).await {
                Ok(Some(message)) if message.channel_id == channel_id && !message.is_deleted
                    && !crate::ai_spaces::is_hidden(cutoff, message.created_at_micros) =>
                {
                    let older = limit.saturating_sub(1) / 2;
                    let newer = limit.saturating_sub(1) - older;
                    let back = state.app.wdb.list_messages_within(&channel_id, MessagePageCursor::Before(id), older, PAGE_BYTES / 2).await;
                    let on = state.app.wdb.list_messages_within(&channel_id, MessagePageCursor::After(id), newer, PAGE_BYTES / 2).await;
                    back.and_then(|(mut page, has_more)| {
                        let (rest, newer) = on?;
                        has_newer = newer;
                        page.push(message);
                        page.extend(rest);
                        Ok((page, has_more))
                    })
                }
                Ok(_) => { gone(); return; }
                Err(error) => Err(error),
            }
        } else {
            let cursor = match (before, after) {
                (Some(id), _) => MessagePageCursor::Before(id),
                (_, Some(id)) => MessagePageCursor::After(id),
                _ => MessagePageCursor::Latest,
            };
            state.app.wdb.list_messages_within(&channel_id, cursor, limit, PAGE_BYTES).await
        };
        let (mut typed_msgs, mut has_more) = match history {
            Ok(page) => page,
            // The message to read on from is not known in this room.
            Err(wabidb::error::WabiError::Validation { .. }) => { gone(); return; }
            Err(error) => { unreadable(&error); return; }
        };
        let found = typed_msgs.len();
        typed_msgs.retain(|message| !crate::ai_spaces::is_hidden(cutoff, message.created_at_micros));
        if typed_msgs.len() < found {
            // The page reached what this person deleted: for them it ends here.
            has_more = false;
        } else if has_more && after.is_none() {
            match older_is_shown(&state, &channel_id, cutoff, &typed_msgs).await {
                Ok(more) => has_more = more,
                Err(error) => { unreadable(&error); return; }
            }
        }
        let mut messages = stored_views(&state, typed_msgs).await;
        if let Err(error) = crate::message_content::hide_quotes(&state.app, cutoff, &channel_id, &mut messages).await {
            unreadable(&error);
            return;
        }
        (messages, has_more)
    };
    attach_reactions(&state, &socket, &mut messages).await;
    answered(&socket, &messages);
    let _ = socket.emit("history-loaded", &json!({
        "channelId": channel_id, "messages": messages, "hasMore": has_more, "hasNewer": has_newer,
        "direction": req.get("direction").unwrap_or(&json!("before")), "requestId": req.get("requestId"),
    }));
}

/// Whether this person sees what is older than a page, when they see all of the page: what a DM
/// had before they deleted it may begin right there.
async fn older_is_shown(state: &SioState, channel_id: &str, cutoff: Option<i64>, page: &[wabidb::domain::Message]) -> wabidb::error::Result<bool> {
    let (Some(first), Some(_)) = (page.first(), cutoff) else { return Ok(true) };
    let (older, _) = state.app.wdb.list_messages_page(channel_id, MessagePageCursor::Before(&first.message_id), 1).await?;
    Ok(older.iter().any(|message| !crate::ai_spaces::is_hidden(cutoff, message.created_at_micros)))
}

/// Stored messages as the app is sent them, with a name for each author.
async fn stored_views(state: &SioState, messages: Vec<wabidb::domain::Message>) -> Vec<Value> {
    let mut name_by_id: std::collections::HashMap<u64, String> = std::collections::HashMap::new();
    for id in messages.iter().map(|m| m.author_user_id).collect::<std::collections::HashSet<u64>>() {
        if let Ok(Some(u)) = state.app.wdb.get_user(id).await { name_by_id.insert(id, u.username); }
    }
    messages.into_iter().map(|m| {
        let uname = m.author_username.clone().filter(|s| !s.is_empty())
            .or_else(|| name_by_id.get(&m.author_user_id).cloned()).unwrap_or_default();
        let mut view = crate::message_content::stored_message_view(&m, &uname);
        if let Some(sent) = state.app.sent_ids.of(&m.message_id) { view["clientMessageId"] = json!(sent); }
        state.app.small_copies.mark(&mut view);
        view
    }).collect()
}

/// The pinned messages of a room, however far back they are, for whoever may
/// read the room.
#[allow(dead_code)]
async fn on_load_pins(socket: SocketRef, req: Value, state: SioState) {
    let channel_id = match req.get("channelId").and_then(|v| v.as_str()) { Some(id) => id.to_string(), None => return };
    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "pins-error").await else { return; };
    let read = async {
        if state.app.wdb.room_is_live(&channel_id)? {
            // Nothing stored is shown in a live room.
            return Ok(Vec::new());
        }
        let cutoff = dm_cutoff(&state, identity.user_id, &channel_id).await?;
        let mut pinned = state.app.wdb.pinned_messages(&channel_id).await?;
        pinned.retain(|message| !crate::ai_spaces::is_hidden(cutoff, message.created_at_micros));
        let mut messages = stored_views(&state, pinned).await;
        crate::message_content::hide_quotes(&state.app, cutoff, &channel_id, &mut messages).await?;
        crate::error::Result::Ok(messages)
    };
    match read.await {
        Ok(messages) => {
            answered(&socket, &messages);
            let _ = socket.emit("pins-loaded", &json!({ "channelId": channel_id, "messages": messages }));
        }
        Err(error) => {
            warn!("pins of {} not read: {}", channel_id, error);
            let _ = socket.emit("pins-error", &json!({ "channelId": channel_id, "error": "Pinned messages could not be loaded" }));
        }
    }
}

/// Whether a delete also erases the files, while the owner's rule is on. That
/// cannot be undone, so a peer's delete only closes them, and so does one of
/// staff in a room that is not known to be a community room.
async fn may_erase_files(app: &AppState, deleter: i64, author: i64, community: bool) -> bool {
    (author == deleter || community && app.outranks(deleter, author).await)
        && app.deleted_message_files_are_erased().await == Some(true)
}

#[allow(dead_code)]
async fn on_delete_message(socket: SocketRef, cmd: Value, state: SioState, io: SocketIo) -> Option<DeletedMessage> {
    let channel_id = match cmd.get("channelId").and_then(|v| v.as_str()) { Some(id) => id.to_string(), None => return None };
    let message_id = match cmd.get("messageId").and_then(|v| v.as_str()) { Some(id) => id.to_string(), None => return None };
    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "delete-error").await else { return None; };
    if let Err(error) = state.app.wdb.require_local_room_owner(&channel_id, "delete_message") {
        warn!("[sio] local room delete refused: {error}");
        let _ = socket.emit("delete-error", &json!({"messageId": message_id, "code": "room_not_local", "error": "This room cannot be changed through this node."}));
        return None;
    }
    if let Some(missing) = message_missing(&state, identity.user_id, &channel_id, &message_id).await {
        let _ = socket.emit("delete-error", &missing);
        return None;
    }
    let user_id = identity.user_id;
    let is_private_conversation = matches!(state.app.wdb.get_channel_kind(&channel_id).await.as_deref(), Some("dm" | "group"));
    let can_moderate_messages = if user_id > 0 && !is_private_conversation {
        state.app.is_admin(user_id).await || state.app.has_role(user_id, "Moderator").await
    } else { false };
    // Who wrote it, for closing its files. Without staff rights only one's own
    // message can be deleted.
    let mut author: Option<i64> = (!can_moderate_messages).then_some(user_id);
    if !can_moderate_messages {
        let mut allowed = false;
        {
            let session = state.app.session_messages.read().await;
            if let Some(msgs) = session.get(&channel_id) {
                if let Some(m) = msgs.iter().find(|m| m.get("id").and_then(|v| v.as_str()) == Some(message_id.as_str())) {
                    // Authorship is the account id only, `user-<id>` or bare.
                    // Display names are reusable and never prove authorship.
                    let author_uid = m.get("userId").and_then(|v| v.as_str()).unwrap_or("");
                    if user_id > 0 && (author_uid == format!("user-{}", user_id) || author_uid == user_id.to_string()) { allowed = true; }
                }
            }
        }
        if !allowed && user_id > 0 {
            match state.app.wdb.get_message_typed(&message_id).await {
                Ok(Some(m)) if m.author_user_id == user_id as u64 => allowed = true,
                Ok(Some(_)) => { let _ = socket.emit("delete-error", &json!({"messageId": message_id, "error": "Cannot delete others' messages"})); return None; }
                _ => {}
            }
        }
        if !allowed { let _ = socket.emit("delete-error", &json!({"messageId": message_id, "error": "Not allowed to delete this message"})); return None; }
    } else {
        // Staff delete another account's message only when they strictly
        // outrank its author. An author that cannot be resolved is left to
        // the owner. With the owner's staff_peer_actions switch on, an admin
        // also deletes a different admin's message, only in a channel whose
        // kind is known to be a community channel (a failed lookup is not).
        {
            let session = state.app.session_messages.read().await;
            if let Some(m) = session.get(&channel_id).and_then(|msgs| msgs.iter().find(|m| m.get("id").and_then(|v| v.as_str()) == Some(message_id.as_str()))) {
                let author_uid = m.get("userId").and_then(|v| v.as_str()).unwrap_or("");
                author = author_uid.strip_prefix("user-").unwrap_or(author_uid).parse::<i64>().ok();
            }
        }
        if author.is_none() {
            if let Ok(Some(m)) = state.app.wdb.get_message_typed(&message_id).await { author = Some(m.author_user_id as i64); }
        }
        let known_community = matches!(state.app.wdb.get_channel_kind(&channel_id).await.as_deref(), Some(kind) if kind != "dm" && kind != "group");
        let allowed = match author {
            Some(author) => author == user_id || state.app.outranks(user_id, author).await || (known_community && state.app.outranks_or_peer(crate::state::PeerAction::CommunityContent, user_id, author).await),
            None => state.app.is_owner(user_id).await,
        };
        if !allowed {
            let _ = socket.emit("delete-error", &json!({"messageId": message_id, "code": "rank", "error": "You can only delete messages of members of lower rank"}));
            return None;
        }
    }
    // Live messages are session-only and use the reserved live_ ID prefix.
    // Durable messages must commit their tombstone before any visible removal
    // or success event, even when an in-memory copy is also present.
    let written = message_written(&state, &channel_id, &message_id).await;
    let files = crate::upload_uses::files_of_message(&state.app, &channel_id, &message_id).await;
    // Without a known author no file can be matched, and none is.
    let author = author.filter(|_| !files.is_empty());
    let community = matches!(state.app.wdb.get_channel_kind(&channel_id).await.as_deref(), Some(kind) if kind != "dm" && kind != "group");
    let erase = match author {
        Some(author) => may_erase_files(&state.app, user_id, author, community).await,
        None => false,
    };
    let closing = author.map(|author| crate::upload_uses::Closing {
        channel_id: channel_id.clone(), message_id: message_id.clone(), author, deleter: user_id, files, erase, community,
    });
    if let Some(closing) = &closing { state.app.pending_closings.note(closing); }
    if !message_id.starts_with("live_") {
        if let Err(error) = state.app.wdb.delete_message(&message_id, user_id as u64).await {
            // The note stays: whether it was deleted after all is known at the next start.
            warn!("Failed to confirm deletion of message {}: {}", message_id, error);
            let _ = socket.emit("delete-error", &json!({
                "messageId": message_id,
                "code": "persistence_unconfirmed",
                "error": "Deletion could not be confirmed. Check history before retrying."
            }));
            return None;
        }
    }
    {
        let mut session = state.app.session_messages.write().await;
        if let Some(msgs) = session.get_mut(&channel_id) {
            msgs.retain(|m| m.get("id").and_then(|v| v.as_str()) != Some(message_id.as_str()));
        }
    }
    let deleted = DeletedMessage { channel_id, message_id, closing, written, socket };
    if deleted.closing.is_none() {
        deleted.tell(&state, &io).await;
        return None;
    }
    Some(deleted)
}

/// A message whose delete is saved and that had files.
struct DeletedMessage {
    channel_id: String,
    message_id: String,
    closing: Option<crate::upload_uses::Closing>,
    written: i64,
    socket: SocketRef,
}

impl DeletedMessage {
    /// Close its files before anybody is told, so a message that is seen to go
    /// has its files closed.
    async fn finish(self, state: &SioState, io: &SocketIo) {
        if let Some(closing) = &self.closing {
            crate::upload_uses::close_files_of_deleted_message(&state.app, closing).await;
        }
        let _membership = state.app.membership_gate.clone().read_owned().await;
        self.tell(state, io).await;
    }

    async fn tell(&self, state: &SioState, io: &SocketIo) {
        // Whoever sent it tells the room about it first.
        let _turn = crate::channel_access::message_turn(&state.app, &self.channel_id).await;
        let payload = json!({"channelId": self.channel_id, "messageId": self.message_id});
        let _ = self.socket.emit("message-deleted", &payload);
        emit_to_who_sees(io, &state.app, &self.channel_id, self.written, "message-deleted", &payload).await;
    }
}

#[allow(dead_code)]
async fn on_clear_channel_messages(socket: SocketRef, cmd: Value, state: SioState, io: SocketIo) {
    let channel_id = match cmd.get("channelId").and_then(|v| v.as_str()) { Some(id) => id.to_string(), None => return };
    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "clear-channel-error").await else { return; };
    if matches!(state.app.wdb.get_channel_kind(&channel_id).await.as_deref(), Some("dm" | "group")) {
        let _ = socket.emit("clear-channel-error", &json!({ "channelId": channel_id, "error": "Cannot clear messages in a DM conversation" }));
        return;
    }
    let user_id = identity.user_id;
    if user_id <= 0 { let _ = socket.emit("clear-channel-error", &json!({ "channelId": channel_id, "error": "You must be signed in to clear messages" })); return; }
    // Clearing reaches every author at once, the owner included, so it is the
    // owner's alone.
    if !state.app.is_owner(user_id).await {
        let _ = socket.emit("clear-channel-error", &json!({ "channelId": channel_id, "error": "Only the server owner can clear a channel's history" }));
        return;
    }
    // Sends use this same boundary, in every room. Between two saves they get their
    // turn; the last save, the live cache and the word to the clients are one turn.
    let mut some_are_gone = false;
    let _retention_guard = loop {
        let guard = state.app.retention_policy_lock.write().await;
        match state.app.wdb.erase_oldest_messages(&channel_id, user_id as u64).await {
            Ok(true) => some_are_gone = true,
            Ok(false) => break guard,
            Err(error) => {
                warn!("Failed to confirm channel message clear for {}: {}", channel_id, error);
                let _ = socket.emit("clear-channel-error", &json!({
                    "channelId": channel_id,
                    "code": "persistence_unconfirmed",
                    "error": if some_are_gone {
                        "Only the oldest messages were deleted, the others are still there. Load the channel again, then clear it once more."
                    } else {
                        "Channel history could not be cleared. Check history before retrying."
                    }
                }));
                return;
            }
        }
    };
    state.app.session_messages.write().await.remove(&channel_id);
    // Whoever sent one of them tells the room about it first.
    let _turn = crate::channel_access::message_turn(&state.app, &channel_id).await;
    let payload = json!({ "channelId": channel_id });
    let _ = socket.emit("channel-messages-cleared", &payload);
    let _ = io.to(channel_id.clone()).emit("channel-messages-cleared", &payload).await;
}

#[allow(dead_code)]
async fn on_typing(socket: SocketRef, data: Value, state: SioState) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) { Some(id) => id.to_string(), None => return };
    let Some(identity) = require_socket_channel(&socket, &state, &channel_id, "typing-error").await else { return; };
    // Silently: it fires on every key.
    if crate::channel_access::require_unrestricted(&state.app, identity.user_id, &channel_id).await.is_err() { return; }
    let username = identity.username;
    let _ = socket.broadcast().to(channel_id.clone()).emit("typing", &json!({ "channelId": channel_id, "usernames": [username] })).await;
}
