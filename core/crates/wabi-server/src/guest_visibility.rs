//! Whom a guest may know about (owner's answer 7a of the fifth reply): itself
//! and the people in rooms the guest has joined. Rooms it could open but has
//! not joined do not count, and staff are no exception.
//!
//! Registered members and bots are never limited by this. Nothing here takes
//! `connected_users`; callers may hold none of the server's locks either,
//! because room access reads the role and owner settings.

use std::collections::HashSet;

use wabidb::engine::wabi_store::WabiStore;

use crate::{channel_access, error::{AppError, Result}, state::AppState};

/// Is this viewer a guest? The token says so, or the account row has no
/// password (the guest reaper's rule; bots keep a password hash). A row that
/// is missing or cannot be read counts as a guest: the strict side.
pub(crate) async fn is_guest_viewer(app: &AppState, user_id: i64, claim_is_guest: bool) -> bool {
    claim_is_guest
        || user_id <= 0
        || match app.wdb.get_user(user_id as u64).await {
            Ok(Some(user)) => user.password_hash.is_empty(),
            _ => true,
        }
}

/// Does this member of `channel_id` still take part in it: not channel-banned
/// and, in an ordinary room, holding what the room asks for.
async fn takes_part(app: &AppState, conversation: bool, channel_id: &str, user_id: i64) -> Result<bool> {
    let blacklist = app.get_blacklist().await
        .ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
    if blacklist.is_channel_banned(channel_id, user_id).await.is_some() {
        return Ok(false);
    }
    if conversation {
        return Ok(true);
    }
    match channel_access::channel_role_allows(app, user_id, channel_id).await {
        Err(AppError::NotFound(_) | AppError::Forbidden(_)) => Ok(false),
        answer => answer,
    }
}

/// A room the guest has joined and still takes part in.
pub(crate) struct JoinedRoom {
    pub channel_id: String,
    conversation: bool,
}

pub(crate) async fn joined_rooms(app: &AppState, guest_id: i64) -> Result<Vec<JoinedRoom>> {
    let ids = wabidb::projections::channel_members::ChannelMembersProjection::channel_ids_of_user(
        &app.wdb.engine().projection_state(), guest_id.max(0) as u64)?;
    let mut rooms = Vec::with_capacity(ids.len());
    for channel_id in ids {
        let Some(channel) = app.wdb.get_channel(&channel_id).await? else { continue };
        let conversation = channel_access::is_conversation(channel.channel_kind);
        if takes_part(app, conversation, &channel_id, guest_id).await? {
            rooms.push(JoinedRoom { channel_id, conversation });
        }
    }
    Ok(rooms)
}

/// May the guest know about `subject`? One membership lookup per joined room.
pub(crate) async fn guest_sees(app: &AppState, guest_id: i64, subject: i64) -> Result<bool> {
    if guest_id == subject {
        return Ok(true);
    }
    for room in joined_rooms(app, guest_id).await? {
        if channel_access::is_member(app, subject, &room.channel_id).await?
            && takes_part(app, room.conversation, &room.channel_id, subject).await?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Everybody the guest may know about, itself included. A failed read is the
/// caller's to handle; it never means "everybody".
pub(crate) async fn guest_visible_user_ids(app: &AppState, guest_id: i64) -> Result<HashSet<i64>> {
    let mut visible = HashSet::from([guest_id]);
    for room in joined_rooms(app, guest_id).await? {
        for member in app.wdb.list_channel_members(&room.channel_id).await? {
            let user_id = member.user_id as i64;
            if !visible.contains(&user_id) && takes_part(app, room.conversation, &room.channel_id, user_id).await? {
                visible.insert(user_id);
            }
        }
    }
    Ok(visible)
}
