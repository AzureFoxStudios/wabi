// The media room of a DM or group closes by itself once nobody has been in
// that chat's call for `PRIVATE_ROOM_EMPTY_PERIOD`. "In the call" means this
// server's own live list: a group call entry, or a ring or a call between the
// two people of a DM. Who is connected to a helper machine is not known here,
// and the helper is not told. Community voice rooms are never closed this way.

/// The minute pass. Returns the media rooms it closed.
pub async fn close_empty_private_media_rooms(app: &AppState, now: Instant) -> Vec<String> {
    // Without the live list nobody can tell who is in a call: close nothing.
    let sessions = app.group_call_sessions.read().expect("group call handle lock poisoned").clone()
        .and_then(|sessions| sessions.downcast_ref::<GroupCallSessions>().cloned());
    let Some(sessions) = sessions else { return Vec::new() };
    let in_group_call: HashSet<String> = sessions.read().await.iter()
        .filter(|(_, session)| !session.connected_participants.is_empty())
        .map(|(channel_id, _)| channel_id.clone()).collect();

    let mut closed = Vec::new();
    let mut private_chats = HashSet::new();
    for room in app.media_registry.list_rooms().await {
        let chat = room.channel_id;
        let stored = match app.wdb.get_channel(&chat).await {
            Ok(stored) => stored,
            Err(error) => {
                warn!("[sweep] the chat of a media room could not be read; the room stays open: {error}");
                private_chats.insert(chat);
                continue;
            }
        };
        let private = match &stored {
            Some(channel) => crate::channel_access::is_conversation(channel.channel_kind),
            None => chat.starts_with("dm-") || chat.starts_with("group-"),
        };
        if !private { continue; }
        private_chats.insert(chat.clone());
        let in_use = in_group_call.contains(&chat) || match &stored {
            Some(channel) if channel.channel_kind == wabidb::domain::ChannelKind::Dm => {
                match app.wdb.list_channel_members(&chat).await {
                    Ok(members) => dm_pair_is_calling(&members),
                    Err(error) => {
                        warn!("[sweep] the people of a chat with a media room could not be read; the room stays open: {error}");
                        continue;
                    }
                }
            }
            _ => false,
        };
        if in_use {
            app.media_registry.note_call_entered(&chat);
            continue;
        }
        let since = app.media_registry.note_call_empty(&chat, now);
        if now.saturating_duration_since(since) >= crate::media::PRIVATE_ROOM_EMPTY_PERIOD
            && app.media_registry.close_room_if_empty_since(&room.room_id, since).await.is_some() {
            closed.push(room.room_id);
        }
    }
    app.media_registry.keep_empty_marks_for(&private_chats);
    if !closed.is_empty() {
        info!("[sweep] closed {} media rooms of private chats without a call", closed.len());
    }
    closed
}

/// Whether two of these people are in a call or ringing, in either direction.
fn dm_pair_is_calling(members: &[wabidb::domain::ChannelMember]) -> bool {
    let people: Vec<String> = members.iter().map(|member| format!("user-{}", member.user_id)).collect();
    people.iter().enumerate().any(|(at, a)| people[at + 1..].iter().any(|b|
        dm_link_exists(a, b) || dm_ring_exists(a, b) || dm_ring_exists(b, a)))
}

/// The id a DM between these two is stored under, as `on_create_dm` builds it.
fn dm_chat_id(a: &str, b: &str) -> String {
    let (first, second) = dm_link_key(a, b);
    format!("dm-{first}-{second}")
}

#[cfg(test)]
mod private_media_room_tests {
    #[test]
    fn a_dm_id_sorts_the_two_people_as_text() {
        assert_eq!(super::dm_chat_id("user-9", "user-10"), "dm-user-10-user-9");
        assert_eq!(super::dm_chat_id("user-10", "user-9"), "dm-user-10-user-9");
    }
}
