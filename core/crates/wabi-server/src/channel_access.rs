//! Shared channel boundary for REST content and Socket.IO rooms.
//! Discovery is not content access; private conversations are membership-only.
use std::{
    collections::HashSet,
    hash::{DefaultHasher, Hash, Hasher},
    sync::Arc,
};

use axum::{
    extract::{Path, Request, State},
    http::Method,
    middleware::Next,
    response::Response,
};
use serde::Deserialize;
use tokio::sync::{oneshot, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use wabidb::{
    domain::{Channel, ChannelKind},
    engine::wabi_store::WabiStore,
};

use crate::{
    auth_extractor::AuthUser,
    error::{AppError, Result},
    state::AppState,
};

/// Bounded per-Authority channel ordering for receive admission, publication
/// and completed eviction, including automatic bans that hold only a membership
/// reader. Acquire after membership/credentials (and any message retention
/// lock), before voice/group roster locks. Do not acquire recursively.
///
/// Everybody takes it with `write`. Only messages that are being saved share it
/// (`message_turn_beside_others`), so whoever has it finds every message either
/// not begun or saved and told.
pub fn publication_gate<'a>(state: &'a AppState, channel_id: &str) -> &'a RwLock<()> {
    gate_of(&state.channel_publication_gates, channel_id)
}

pub(crate) fn gate_of<'a, T>(gates: &'a [T], channel_id: &str) -> &'a T {
    let mut hash = DefaultHasher::new();
    channel_id.hash(&mut hash);
    &gates[(hash.finish() % gates.len() as u64) as usize]
}

/// Held by whoever writes text in a room, until the room was told.
pub struct MessageTurn<'a> {
    publication: Publication<'a>,
    /// The last message that was handed over to the database (`handed_over`).
    last: MutexGuard<'a, Option<Before>>,
}

enum Publication<'a> {
    Alone(#[allow(dead_code)] RwLockWriteGuard<'a, ()>),
    Shared(#[allow(dead_code)] RwLockReadGuard<'a, ()>),
}

/// The turn of one message, edit or pin in its room: they are saved and told one after
/// another. Take it where `publication_gate` would be taken, and never with it in hand.
///
/// They wait among themselves, and only the first of them waits at the publication gate.
/// The sound of a call, joining it and a mute need that gate too, and so they wait for
/// one of them at most, however many are on their way.
///
/// Whoever waited here asks again whether they may still write: a ban or a timeout can
/// have come in between.
pub async fn message_turn<'a>(state: &'a AppState, channel_id: &str) -> MessageTurn<'a> {
    let last = gate_of(&state.channel_message_gates, channel_id).lock().await;
    MessageTurn { publication: Publication::Alone(publication_gate(state, channel_id).write().await), last }
}

/// The turn of a new message that is stored. The next one of the room does not have to
/// wait for the disk: `handed_over` lets it go on, and then both share one save. A call
/// waits here for the messages that are being saved, not for those that wait.
pub async fn message_turn_beside_others<'a>(state: &'a AppState, channel_id: &str) -> MessageTurn<'a> {
    let last = gate_of(&state.channel_message_gates, channel_id).lock().await;
    MessageTurn { publication: Publication::Shared(publication_gate(state, channel_id).read().await), last }
}

impl<'a> MessageTurn<'a> {
    /// Call when the message has its place in the line to the database, so that
    /// messages are saved in the order of their turns, and told in the same order.
    pub fn handed_over(mut self) -> Place<'a> {
        let (told, after) = oneshot::channel();
        let before = self.last.replace(Before(after));
        let alone = matches!(self.publication, Publication::Alone(_));
        Place { before, told: Some(told), _publication: self.publication, _turn: alone.then_some(self.last) }
    }
}

/// Answers when a message was told, or never will be. One that left without waiting
/// for its turn says for whom it should have waited.
pub(crate) struct Before(oneshot::Receiver<Option<Before>>);

/// The place of a message among those of its room, from the hand-over until it is told.
pub struct Place<'a> {
    before: Option<Before>,
    told: Option<oneshot::Sender<Option<Before>>>,
    _publication: Publication<'a>,
    _turn: Option<MutexGuard<'a, Option<Before>>>,
}

impl Place<'_> {
    /// Wait until every message before this one was told.
    pub async fn comes(&mut self) {
        while let Some(Before(told)) = &mut self.before {
            let earlier = told.await.ok().flatten();
            self.before = earlier;
        }
    }
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        // Those that were told by now are left out, or a room in which nothing can be
        // saved would keep all its failed messages in one long row.
        while let Some(Before(told)) = &mut self.before {
            match told.try_recv() {
                Ok(earlier) => self.before = earlier,
                Err(oneshot::error::TryRecvError::Closed) => self.before = None,
                Err(oneshot::error::TryRecvError::Empty) => break,
            }
        }
        if let Some(told) = self.told.take() {
            let _ = told.send(self.before.take());
        }
    }
}

pub fn is_conversation(kind: ChannelKind) -> bool {
    matches!(kind, ChannelKind::Dm | ChannelKind::GroupDm)
}

/// Explicit ownership wins. Pre-upgrade groups used owner 0: choose the oldest
/// surviving membership with a deterministic tie-breaker, never online order.
pub fn group_owner(channel: &Channel, members: &[wabidb::domain::ChannelMember]) -> Option<u64> {
    members
        .iter()
        .find(|m| m.user_id == channel.owner_user_id)
        .or_else(|| {
            members
                .iter()
                .min_by_key(|m| (m.joined_at_micros, m.user_id))
        })
        .map(|m| m.user_id)
}

pub async fn is_member(state: &AppState, user_id: i64, channel_id: &str) -> Result<bool> {
    if user_id <= 0 {
        return Ok(false);
    }
    // Authorization is on the hot path: use the existing exact secondary key,
    // not a full membership/channel scan. Decode errors propagate, never allow.
    Ok(
        wabidb::projections::channel_members::ChannelMembersProjection::get_member(
            &state.wdb.engine().projection_state(),
            channel_id,
            user_id as u64,
        )?
        .is_some(),
    )
}

/// The number of a DM names its two people.
pub fn people_in_number(channel_id: &str) -> Option<[i64; 2]> {
    let (one, other) = channel_id.strip_prefix("dm-user-")?.split_once("-user-")?;
    Some([one.parse().ok()?, other.parse().ok()?])
}

/// For anybody else a DM is refused before anything is looked up: the time an answer
/// takes would tell whether the two have one. Only ever a refusal; for the two
/// themselves the stored membership decides as always.
pub fn is_dm_of_others(user_id: i64, channel_id: &str) -> bool {
    people_in_number(channel_id).is_some_and(|people| !people.contains(&user_id))
}

/// True when a DM or group's private content (such as its call) must be left
/// out of what `user_id` is shown: they are not a member, or they deleted the
/// DM and did not open it again. Server rank gives no
/// extra reach. An id shaped like a private chat with no live channel is
/// hidden from everyone. Read errors propagate, never reveal.
pub async fn private_chat_hidden_from(state: &AppState, user_id: i64, channel_id: &str) -> Result<bool> {
    if is_dm_of_others(user_id, channel_id) {
        return Ok(true);
    }
    match state.wdb.get_channel(channel_id).await? {
        Some(channel) if is_conversation(channel.channel_kind) => {
            Ok(!is_member(state, user_id, channel_id).await? || dm_deleted_by(state, user_id, &channel)?)
        }
        Some(_) => Ok(false),
        None => Ok(channel_id.starts_with("dm-") || channel_id.starts_with("group-")),
    }
}

/// True while `user_id` has this DM deleted (`conversation_hidden`). It reads
/// memory only. When the marks cannot be read, no DM is open to anyone.
pub fn dm_deleted_by(state: &AppState, user_id: i64, channel: &Channel) -> Result<bool> {
    if channel.channel_kind != ChannelKind::Dm {
        return Ok(false);
    }
    state.conversation_hidden.is_deleted(&channel.channel_id, user_id).map_err(marks_unreadable)
}

pub(crate) fn marks_unreadable(error: crate::sidecar_store::SidecarError) -> AppError {
    AppError::Internal(format!("Deleted chats could not be checked: {error}"))
}

/// The moment before which the content of a DM is not there for `user_id`,
/// who deleted it once and opened it again. `None` in every other room.
pub fn dm_history_cutoff(state: &AppState, user_id: i64, channel: &Channel) -> Result<Option<i64>> {
    if channel.channel_kind != ChannelKind::Dm {
        return Ok(None);
    }
    Ok(state.conversation_hidden.mark(&channel.channel_id, user_id).map_err(marks_unreadable)?
        .map(|mark| mark.hidden_before_micros))
}

/// True when something made at `created_at_micros` in this room is not there
/// for `user_id`, because they deleted the DM since. For what is found by its
/// own id: a note, a page, an album, a gallery work, an incident.
pub async fn made_before_delete(state: &AppState, user_id: i64, channel_id: &str, created_at_micros: i64) -> Result<bool> {
    Ok(crate::ai_spaces::is_hidden(dm_cutoff_of(state, user_id, channel_id).await?, created_at_micros))
}

/// `dm_history_cutoff` for a caller that only has the room's id.
pub async fn dm_cutoff_of(state: &AppState, user_id: i64, channel_id: &str) -> Result<Option<i64>> {
    match state.wdb.get_channel(channel_id).await? {
        Some(channel) => dm_history_cutoff(state, user_id, &channel),
        None => Ok(None),
    }
}

/// The moment before which this room's content is hidden from the caller: from
/// a person in a DM they deleted once, and from an AI account in a room that
/// was a human space. Every read of messages, posts, notes, pages or albums
/// asks it (`ai_spaces::is_hidden`), and refuses when it cannot be told.
pub async fn history_cutoff(state: &AppState, auth: &AuthUser, channel: &Channel) -> Result<Option<i64>> {
    let deleted = dm_history_cutoff(state, auth.user_id, channel)?;
    Ok(deleted.max(crate::ai_spaces::history_cutoff(state, auth, channel).await))
}

/// `history_cutoff` for a route that only has the room's id.
pub async fn history_cutoff_of(state: &AppState, auth: &AuthUser, channel_id: &str) -> Result<Option<i64>> {
    let channel = state.wdb.get_channel(channel_id).await?
        .ok_or_else(|| AppError::NotFound("Channel not found".into()))?;
    history_cutoff(state, auth, &channel).await
}

/// True for the id of a DM or group, also one that is gone. Read errors
/// propagate, never "not private".
pub async fn is_private_chat_id(state: &AppState, channel_id: &str) -> Result<bool> {
    Ok(match state.wdb.get_channel(channel_id).await? {
        Some(channel) => is_conversation(channel.channel_kind),
        None => channel_id.starts_with("dm-") || channel_id.starts_with("group-"),
    })
}

/// `private_chat_hidden_from`, a room that is a secret to this account
/// (`room_is_secret`), and for an AI account also a human space it was
/// never let into, a room its keeper cannot open, or a room that is gone. A route that finds something by
/// another id answers these like an id that does not exist.
pub async fn room_hidden_from(state: &AppState, user_id: i64, channel_id: &str) -> Result<bool> {
    if private_chat_hidden_from(state, user_id, channel_id).await? {
        return Ok(true);
    }
    let channel = state.wdb.get_channel(channel_id).await?;
    if let Some(channel) = &channel {
        if room_is_secret(state, user_id, channel).await? {
            return Ok(true);
        }
    }
    if user_id <= 0 || !state.bot_registry.is_bot(user_id as u64).await {
        return Ok(false);
    }
    let Some(channel) = channel else { return Ok(true) };
    Ok(closed_to_ai_account(state, user_id, &channel).await && !is_member(state, user_id, channel_id).await?
        || crate::member_ai::room_is_closed(state, user_id, &channel).await)
}

/// `room_hidden_from` for the name of a room that is kept with something else, such as a
/// file or a link. A room that is gone counts as hidden, because nobody can tell any more who
/// was allowed to know of it, and so does one that cannot be looked up.
pub async fn kept_room_hidden_from(state: &AppState, user_id: i64, channel_id: &str) -> bool {
    !matches!(state.wdb.get_channel(channel_id).await, Ok(Some(_)))
        || !matches!(room_hidden_from(state, user_id, channel_id).await, Ok(false))
}

/// Persisted Server Center role gate for ordinary channels. Existing channel
/// membership never overrides a stricter current role requirement.
///
/// A voice room whose voice parents cannot be followed (one is gone, or they
/// form a loop) is closed to everyone. It is an answer about that one room, so
/// a list of rooms survives it.
pub async fn channel_role_allows(state: &AppState, user_id: i64, channel_id: &str) -> Result<bool> {
    Ok(voice_tree_allows(state, user_id, channel_id).await?.unwrap_or(false))
}

/// `channel_role_allows`; `None` when the voice parents cannot be followed.
async fn voice_tree_allows(state: &AppState, user_id: i64, channel_id: &str) -> Result<Option<bool>> {
    let mut current = channel_id.to_owned();
    let mut seen = HashSet::new();
    for _ in 0..32 {
        if !seen.insert(current.clone()) {
            return Ok(None);
        }
        if !own_channel_role_allows(state, user_id, &current).await? {
            return Ok(Some(false));
        }
        let channel = state
            .wdb
            .get_channel(&current)
            .await?
            .ok_or_else(|| AppError::NotFound("Channel not found".into()))?;
        // A set-up made it and did not save yet who may open it: closed to everybody.
        if crate::community_setup::is_unfinished(&channel) {
            return Ok(Some(false));
        }
        if channel.channel_kind != ChannelKind::Voice {
            return Ok(Some(true));
        }
        let Some(parent_id) = channel.parent_id else {
            return Ok(Some(true));
        };
        let Some(parent) = state.wdb.get_channel(&parent_id).await? else {
            return Ok(None);
        };
        // Categories organize the sidebar; they are not voice authority.
        if parent.channel_kind != ChannelKind::Voice {
            return Ok(Some(true));
        }
        let blacklist = state.get_blacklist().await.ok_or_else(|| {
            AppError::Internal("Channel restriction enforcement unavailable".into())
        })?;
        if blacklist
            .is_channel_banned(&parent_id, user_id)
            .await
            .is_some()
            || !(is_member(state, user_id, &parent_id).await? || state.is_admin(user_id).await)
        {
            return Ok(Some(false));
        }
        current = parent_id;
    }
    // Deeper than any real nesting.
    Ok(None)
}

async fn own_channel_role_allows(state: &AppState, user_id: i64, channel_id: &str) -> Result<bool> {
    let required = crate::api::server_center::channel_min_role(state, channel_id).await;
    let community_allowed =
        crate::api::server_center::channel_community_role_allows(state, user_id, channel_id).await;
    if required.is_none() && community_allowed {
        return Ok(true);
    }
    if user_id <= 0 {
        return Ok(false);
    }
    let rank = if state.is_owner(user_id).await {
        4
    } else if state.is_admin(user_id).await {
        3
    } else if state.has_role(user_id, "Moderator").await {
        2
    } else {
        match state.wdb.get_user(user_id as u64).await? {
            Some(user) if user.is_active && !user.password_hash.is_empty() => 1,
            _ => 0,
        }
    };
    let minimum = match required.as_deref() {
        None => 0,
        Some("member") => 1,
        Some("moderator") => 2,
        Some("admin") => 3,
        _ => return Err(AppError::Internal("Invalid channel role policy".into())),
    };
    // Staff open a room that needs a role without holding it: they cannot
    // moderate a room they cannot see. A room kept from moderators uses the
    // admin minimum instead.
    Ok(rank >= minimum && (community_allowed || rank >= 2))
}

/// Whether this account must not learn that an ordinary room exists: its role
/// gate stops them, they were never let in, and no role they can pick for
/// themselves would open it. Every way in answers such a room like one that is
/// not there. Somebody who was in the room is told honestly that they are out,
/// and a room with a role to pick is one people are meant to know of.
pub async fn room_is_secret(state: &AppState, user_id: i64, channel: &Channel) -> Result<bool> {
    let room = channel.channel_id.as_str();
    if is_conversation(channel.channel_kind) || is_member(state, user_id, room).await? {
        return Ok(false);
    }
    match channel_role_allows(state, user_id, room).await {
        Ok(true) => Ok(false),
        // Deleted meanwhile.
        Err(AppError::NotFound(_)) => Ok(true),
        Ok(false) => Ok(!opens_with_a_role_to_pick(state, user_id, channel).await?),
        Err(error) => Err(error),
    }
}

/// Whether the one thing in the way is a community role this person can pick.
/// Asked only for a room that is closed to them. A room inside a voice room they
/// cannot open stays a secret.
async fn opens_with_a_role_to_pick(state: &AppState, user_id: i64, channel: &Channel) -> Result<bool> {
    let room = channel.channel_id.as_str();
    if !crate::api::server_center::channel_role_can_be_picked(state, room).await || !is_a_member_of_the_server(state, user_id).await? {
        return Ok(false);
    }
    // Members rank 1, and staff would be let in without the role.
    if !matches!(crate::api::server_center::channel_min_role(state, room).await.as_deref(), None | Some("member")) {
        return Ok(false);
    }
    let Some(parent) = channel.parent_id.as_deref().filter(|_| channel.channel_kind == ChannelKind::Voice) else { return Ok(true) };
    match state.wdb.get_channel(parent).await? {
        Some(parent) if parent.channel_kind == ChannelKind::Voice => {
            Ok(channel_role_allows(state, user_id, &parent.channel_id).await? && is_member(state, user_id, &parent.channel_id).await?)
        }
        Some(_) => Ok(true),
        None => Ok(false),
    }
}

/// A registered person: guests and bots pick no roles.
async fn is_a_member_of_the_server(state: &AppState, user_id: i64) -> Result<bool> {
    if user_id <= 0 || state.bot_registry.is_bot(user_id as u64).await {
        return Ok(false);
    }
    Ok(state.wdb.get_user(user_id as u64).await?.is_some_and(|user| user.is_active && !user.password_hash.is_empty()))
}

/// Require a live channel and its current authorization. Never infer membership
/// from dm-* IDs: doing so gives access back after a removal or a deletion.
///
/// The AI of a member also needs its keeper to be in the room and able to open it.
pub async fn require_access(state: &AppState, user_id: i64, channel_id: &str) -> Result<Channel> {
    let channel = open_to_account(state, user_id, channel_id).await?;
    crate::member_ai::require_keeper_here(state, user_id, &channel).await?;
    Ok(channel)
}

/// `require_access` for this account alone, without asking whose AI it is. Only
/// `require_access` and `member_ai` use it.
pub(crate) async fn open_to_account(state: &AppState, user_id: i64, channel_id: &str) -> Result<Channel> {
    if is_dm_of_others(user_id, channel_id) {
        return Err(AppError::Forbidden("Channel access denied".into()));
    }
    let channel = match state.wdb.get_channel(channel_id).await? {
        Some(channel) => channel,
        // DM ids are deterministic: a missing one answers like someone else's,
        // so an outsider cannot learn who has a DM with whom.
        None if channel_id.starts_with("dm-") => {
            return Err(AppError::Forbidden("Channel access denied".into()))
        }
        None => return Err(AppError::NotFound("Channel not found".into())),
    };
    // An AI account learns about a human space only if it was placed there, and
    // then only one fixed sentence. To any other the room is not there.
    if closed_to_ai_account(state, user_id, &channel).await {
        return Err(if is_member(state, user_id, channel_id).await? {
            human_space_refusal()
        } else {
            AppError::NotFound("Channel not found".into())
        });
    }
    if room_is_secret(state, user_id, &channel).await? {
        return Err(AppError::NotFound("Channel not found".into()));
    }
    let blacklist = state
        .get_blacklist()
        .await
        .ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
    if blacklist
        .is_channel_banned(channel_id, user_id)
        .await
        .is_some()
    {
        return Err(AppError::Forbidden(BANNED_TEXT.into()));
    }
    if !is_conversation(channel.channel_kind)
        && !channel_role_allows(state, user_id, channel_id).await?
    {
        return Err(AppError::Forbidden(
            "Channel requires a role you have not chosen or been assigned".into(),
        ));
    }
    if is_member(state, user_id, channel_id).await? {
        // The same words as for someone else's DM.
        if dm_deleted_by(state, user_id, &channel)? {
            return Err(AppError::Forbidden("Channel access denied".into()));
        }
        return Ok(channel);
    }
    if !is_conversation(channel.channel_kind) && user_id > 0 && state.is_admin(user_id).await {
        return Ok(channel);
    }
    Err(AppError::Forbidden("Channel access denied".into()))
}

/// True when `user_id` is an AI account (a registered bot, enabled or not) and
/// the room is a human space, or cannot be told to be an AI space. Never true
/// for a person, and for a person the marks are not even looked at: a damaged
/// marks file costs people nothing. The bot check takes no lock.
pub async fn closed_to_ai_account(state: &AppState, user_id: i64, channel: &Channel) -> bool {
    user_id > 0
        && state.bot_registry.is_bot(user_id as u64).await
        && crate::ai_spaces::is_human_space(state, channel).await
}

/// The one answer an AI account gets in a human space. It says nothing about
/// what the room is.
pub fn human_space_refusal() -> AppError {
    AppError::Forbidden("This is a human space; AI accounts cannot open it".into())
}

/// True when `user_id` reaches this channel only through the admin access
/// bypass in `require_access`: an ordinary channel it is not a member of.
pub async fn reached_only_by_staff_bypass(state: &AppState, user_id: i64, channel: &Channel) -> Result<bool> {
    Ok(!is_conversation(channel.channel_kind) && !is_member(state, user_id, &channel.channel_id).await?)
}

/// Joinable ordinary channels plus the caller's private conversations, without
/// the DMs they deleted; an AI
/// account is not shown human spaces. There is no persisted private/min_role flag on ordinary Channel records today.
pub async fn discoverable_channels(state: &AppState, user_id: i64) -> Result<Vec<Channel>> {
    let blacklist = state
        .get_blacklist()
        .await
        .ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
    let all = state.wdb.list_channels(None).await?;
    let known: HashSet<String> = all.iter().map(|channel| channel.channel_id.clone()).collect();
    let mut visible = Vec::new();
    for channel in all {
        if shown_in_room_list(state, &blacklist, user_id, &channel).await? {
            visible.push(channel);
        }
    }
    // A room inside one that is not in the list looks as if it stood by itself: the
    // number of the other would say that it exists. One that is gone is no secret.
    let shown: HashSet<String> = visible.iter().map(|channel| channel.channel_id.clone()).collect();
    for channel in &mut visible {
        channel.parent_id = channel.parent_id.take().filter(|parent| shown.contains(parent) || !known.contains(parent));
    }
    Ok(visible)
}

/// Whether the room this one stands in is there, but not in this account's list.
/// It is then not named to them. Counts as hidden when it cannot be told.
pub async fn parent_is_hidden(state: &AppState, user_id: i64, channel: &Channel) -> bool {
    let Some(parent) = channel.parent_id.as_deref() else { return false };
    let Some(blacklist) = state.get_blacklist().await else { return true };
    match state.wdb.get_channel(parent).await {
        Ok(Some(parent)) => !matches!(shown_in_room_list(state, &blacklist, user_id, &parent).await, Ok(true)),
        Ok(None) => false,
        Err(_) => true,
    }
}

/// Whether one room is in this account's room list. The list asks it for every
/// room, and every live message about a room asks it too: who may not see a
/// room is not told that it changed.
pub async fn shown_in_room_list(
    state: &AppState,
    blacklist: &crate::blacklist::BlacklistManager,
    user_id: i64,
    channel: &Channel,
) -> Result<bool> {
    let conversation = is_conversation(channel.channel_kind);
    // Marks that cannot be read leave out every DM, and the other rooms stay.
    if conversation
        && (!is_member(state, user_id, &channel.channel_id).await?
            || dm_deleted_by(state, user_id, channel).unwrap_or(true))
    {
        return Ok(false);
    }
    if blacklist.is_channel_banned(&channel.channel_id, user_id).await.is_some() {
        return Ok(false);
    }
    if !conversation {
        let open = match voice_tree_allows(state, user_id, &channel.channel_id).await {
            // Deleted while the list was made.
            Err(AppError::NotFound(_)) => false,
            // Closed, but the owner sees that it is there, to move or delete it.
            Ok(None) => state.is_owner(user_id).await,
            allowed => allowed? == Some(true),
        };
        if !open {
            return Ok(false);
        }
    }
    Ok(!closed_to_ai_account(state, user_id, channel).await
        && !crate::member_ai::room_is_closed(state, user_id, channel).await)
}

/// Whether a room somebody was banned from just now was open to them until
/// then. It decides only who is told, never who may open a room. Where the
/// voice parents cannot be followed, the room's own gate answers.
pub(crate) async fn was_open_before_ban(state: &AppState, user_id: i64, channel_id: &str) -> Result<bool> {
    match voice_tree_allows(state, user_id, channel_id).await? {
        Some(open) => Ok(open),
        None => own_channel_role_allows(state, user_id, channel_id).await,
    }
}

/// Whether `child_id`, a room inside the voice room `parent_id`, was open to
/// somebody who could open the parent, leaving out any ban on the parent: that
/// one is new, or was looked at when the parent was itself the child. It
/// decides only who is told about a breakout, never who may open one.
pub(crate) async fn breakout_link_was_open(state: &AppState, user_id: i64, parent_id: &str, child_id: &str) -> Result<bool> {
    let blacklist = state
        .get_blacklist()
        .await
        .ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
    Ok(blacklist.is_channel_banned(child_id, user_id).await.is_none()
        && own_channel_role_allows(state, user_id, child_id).await?
        && (is_member(state, user_id, parent_id).await? || state.is_admin(user_id).await))
}

async fn require_rules_for_mutation(
    state: &AppState,
    user_id: i64,
    kind: ChannelKind,
) -> Result<()> {
    if is_conversation(kind) || state.is_owner(user_id).await {
        return Ok(());
    }
    let needs_ack =
        crate::api::server_center::rules_required_for_post(state, user_id)
            .await
            .map_err(|error| {
                AppError::Internal(format!(
                    "Server rules could not be checked; action refused: {error}"
                ))
            })?;
    // Nobody can accept them for the bot of an AI connection. The person it works
    // for has to have accepted them, which every write of it asks (`ai_tools`).
    // This holds until the connection is removed, also when only its key changed.
    if needs_ack && !state.ai_connections.speaks_as(user_id).await {
        return Err(AppError::Forbidden(
            "Read and acknowledge this server's current rules before posting".into(),
        ));
    }
    Ok(())
}

/// The other half of `require_unrestricted` for a member's AI: its keeper is not
/// timed out or muted here. The AI is not told which.
pub(crate) async fn require_unrestricted_keeper(state: &AppState, user_id: i64, channel_id: &str) -> Result<()> {
    let Some(keeper) = keeper_of(state, user_id).await? else { return Ok(()) };
    if active_timeout(state, channel_id, keeper).await?.is_some() || mute_stops_writing(state, channel_id, keeper).await? {
        return Err(AppError::Forbidden(crate::member_ai::KEEPER_CANNOT_WRITE.into()));
    }
    Ok(())
}

async fn keeper_of(state: &AppState, user_id: i64) -> Result<Option<i64>> {
    crate::member_ai::behind(state, user_id)
        .await
        .map(|ai| ai.map(|ai| ai.keeper as i64))
        .map_err(|_| AppError::ServiceUnavailable(crate::member_ai::BOTS_REFUSED_UNREADABLE.into()))
}

/// A timeout that stops somebody in the channel that was asked about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveTimeout {
    /// Unix seconds; `None` for a line without an end.
    pub until: Option<u64>,
    /// It holds in every community channel, not only in one private chat.
    everywhere: bool,
}

impl ActiveTimeout {
    pub fn until_rfc3339(&self) -> Option<String> {
        self.end().map(|end| end.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
    }

    fn end(&self) -> Option<chrono::DateTime<chrono::Utc>> {
        chrono::DateTime::from_timestamp(i64::try_from(self.until?).ok()?, 0)
    }

    /// "You are timed out in this channel … until …", for the person themselves.
    /// The end is given in UTC and as the time left, so it is right in every
    /// time zone. An app that knows `until` shows local time instead.
    pub fn text(&self) -> String {
        let reach = if self.everywhere { " and in every other community channel" } else { "" };
        let until = match self.end() {
            None => "staff end it".to_string(),
            Some(end) => {
                let left = (end - chrono::Utc::now()).num_seconds().max(0);
                format!("{} UTC (in {})", end.format("%-d %B %Y, %H:%M"), time_left(left))
            }
        };
        format!("You are timed out in this channel{reach} until {until}.")
    }

    /// For somebody who is taken out of, or asks to enter, a voice room.
    pub fn voice_text(&self) -> String {
        let text = self.text();
        let until = text.rfind(" until ").map_or("", |at| &text[at..]);
        format!("You are timed out, so you cannot be in a voice room{until}")
    }

    pub fn refusal(&self) -> AppError {
        AppError::Restricted { code: "timed_out", message: self.text(), until: self.until_rfc3339() }
    }
}

/// "less than a minute", "5 minutes", "2 hours", "3 days": rounded up.
fn time_left(seconds: i64) -> String {
    let (size, unit) = match seconds {
        ..60 => return "less than a minute".into(),
        60..=7200 => (60, "minute"),
        7201..=172_800 => (3600, "hour"),
        _ => (86_400, "day"),
    };
    let count = (seconds + size - 1) / size;
    format!("{count} {unit}{}", if count == 1 { "" } else { "s" })
}

/// The timeout that stops this person in this channel, if one does; of several,
/// the one that ends last. A timeout given in one community channel holds in
/// all of them. One given in a DM or group holds only there, and nothing else
/// reaches into a DM or group. The owner is never timed out.
///
/// Fails when the restrictions or a channel cannot be read, and callers then
/// refuse. Somebody without a timeout costs no channel read.
pub async fn active_timeout(state: &AppState, channel_id: &str, user_id: i64) -> Result<Option<ActiveTimeout>> {
    let list = state
        .get_blacklist()
        .await
        .ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()));
    let lines = match &list {
        Ok(list) => list.active_channel_timeouts_for_user(user_id).await,
        Err(_) => Vec::new(),
    };
    if list.is_ok() && lines.is_empty() || state.is_owner(user_id).await {
        return Ok(None);
    }
    list?;
    let private = is_private_chat_id(state, channel_id).await?;
    let mut found: Option<ActiveTimeout> = None;
    for (channel, line) in lines {
        // A community channel that was deleted counts until the line ends.
        if channel != channel_id && (private || is_private_chat_id(state, &channel).await?) {
            continue;
        }
        let ends = |until: Option<u64>| until.unwrap_or(u64::MAX);
        if found.as_ref().is_none_or(|longest| ends(line.expires_at) > ends(longest.until)) {
            found = Some(ActiveTimeout { until: line.expires_at, everywhere: !private });
        }
    }
    Ok(found)
}

/// The longest timeout that holds in every community channel.
pub async fn community_timeout(state: &AppState, user_id: i64) -> Result<Option<ActiveTimeout>> {
    // An id no channel has is an ordinary community channel here.
    active_timeout(state, "", user_id).await
}

const BANNED_TEXT: &str = "Banned from this channel";
const OTHER_CANNOT_TAKE_PART: &str = "An account this request needs cannot take part in this channel";

/// What a muted person is told. A mute has no end time.
pub const MUTED_TEXT: &str = "You are muted in this channel. It has no end time: it lasts until an admin lifts it.";

/// What a muted AI is told. The owner's "read only" for it is a mute: see `api/ai_list.rs`.
pub const READ_ONLY_TEXT: &str = "You can read this room but not write in it: this AI is set to read only here.";

/// Whether a mute stops this person from writing in this channel. Never the
/// owner, and without asking, so a damaged record cannot lock them out.
pub async fn mute_stops_writing(state: &AppState, channel_id: &str, user_id: i64) -> Result<bool> {
    if state.is_owner(user_id).await {
        return Ok(false);
    }
    state
        .wdb
        .is_user_muted(channel_id, user_id as u64)
        .await
        .map_err(|_| AppError::Internal("Channel restriction enforcement unavailable".into()))
}

/// The caller's own timeout, then their mute (nothing else): what stops a write
/// here although they may read. For a member's AI then the same of its keeper.
pub async fn require_unrestricted(state: &AppState, user_id: i64, channel_id: &str) -> Result<()> {
    if let Some(timeout) = active_timeout(state, channel_id, user_id).await? {
        return Err(timeout.refusal());
    }
    if mute_stops_writing(state, channel_id, user_id).await? {
        let message = if state.bot_registry.is_bot(user_id as u64).await { READ_ONLY_TEXT } else { MUTED_TEXT };
        return Err(AppError::Restricted { code: "muted", message: message.into(), until: None });
    }
    require_unrestricted_keeper(state, user_id, channel_id).await
}

/// `require_participation` for an account other than the caller, such as the
/// bot or the person behind a Project run. A mute, timeout or ban is that
/// account's business, so the caller learns only that it does not work.
pub async fn require_participation_of_other(state: &AppState, user_id: i64, channel_id: &str) -> Result<Channel> {
    require_participation(state, user_id, channel_id).await.map_err(|error| match error {
        AppError::Restricted { .. } => AppError::Forbidden(OTHER_CANNOT_TAKE_PART.into()),
        // A ban reads the same, or the difference would tell them apart. Reasons
        // about the room, such as a human space, stay.
        // And what stops the keeper of an AI is nobody else's to know.
        AppError::Forbidden(reason) if [BANNED_TEXT, crate::member_ai::KEEPER_NOT_HERE, crate::member_ai::KEEPER_CANNOT_WRITE].contains(&reason.as_str()) => {
            AppError::Forbidden(OTHER_CANNOT_TAKE_PART.into())
        }
        other => other,
    })
}

/// Content-bearing mutations use this as well as the ordinary access check.
/// Returns the channel it checked, so callers can use its persisted kind.
pub async fn require_participation(state: &AppState, user_id: i64, channel_id: &str) -> Result<Channel> {
    let channel = require_participation_but_rules(state, user_id, channel_id).await?;
    require_rules_for_mutation(state, user_id, channel.channel_kind).await?;
    // Nor does a member's AI write before its keeper has accepted the rules.
    if let Some(keeper) = keeper_of(state, user_id).await? {
        require_rules_for_mutation(state, keeper, channel.channel_kind).await.map_err(|error| match error {
            AppError::Forbidden(_) => AppError::Forbidden(crate::member_ai::KEEPER_CANNOT_WRITE.into()),
            other => other,
        })?;
    }
    Ok(channel)
}

/// `require_participation` without whether the rules are accepted, which reads a file.
/// For a list that asks about many community rooms, where that answer is the same in each:
/// it asks `require_community_rules` once.
pub(crate) async fn require_participation_but_rules(state: &AppState, user_id: i64, channel_id: &str) -> Result<Channel> {
    let channel = require_access(state, user_id, channel_id).await?;
    // Timeouts and mutes stop every write path, not only chat messages: a timeout
    // in all community channels, a mute in its own. require_access leaves both
    // alone so these members can still read. Every caller of this gate is a
    // write path. The order is fixed: timeout, mute, rules.
    require_unrestricted(state, user_id, channel_id).await?;
    Ok(channel)
}

/// Whether a person has accepted the rules, as every community room asks it.
pub(crate) async fn require_community_rules(state: &AppState, user_id: i64) -> Result<()> {
    require_rules_for_mutation(state, user_id, ChannelKind::Text).await
}

/// Chat-like writes (forum threads and posts): `require_participation`, and
/// Announcement channels also stop anyone below moderator (answer 14).
///
/// Reads bot status through `BotRegistry::is_bot`, so it may run under a held
/// bot credential. `require_admitted_chat_participation` spares that path the
/// rank read.
pub async fn require_chat_participation(state: &AppState, user_id: i64, channel_id: &str) -> Result<Channel> {
    chat_participation(state, user_id, false, channel_id).await
}

/// `require_chat_participation` for work admitted with `admit_mutation`.
/// A held bot credential already proves the caller is a bot, which ranks 0
/// (answer 14) without a rank read. An account's rank is read as usual.
pub(crate) async fn require_admitted_chat_participation(
    state: &AppState,
    auth: &AuthUser,
    channel_id: &str,
) -> Result<Channel> {
    chat_participation(state, auth.user_id, auth.is_bot, channel_id).await
}

async fn chat_participation(
    state: &AppState,
    user_id: i64,
    holds_bot_credential: bool,
    channel_id: &str,
) -> Result<Channel> {
    let channel = require_participation(state, user_id, channel_id).await?;
    announcement_poster(state, user_id, holds_bot_credential, channel.channel_kind).await?;
    Ok(channel)
}

/// Owner's answer 14: in an Announcement channel only a moderator, an admin or
/// the owner posts, edits a message, or starts or replies to a forum thread;
/// everyone else reads and reacts. Other kinds pass. A rank threshold only:
/// bots and accounts without a staff role rank 0, and the admins-on-admins
/// switch is not read. Fails closed when the rank cannot be read.
///
/// Reads bot status through `BotRegistry::is_bot`, which never waits on the
/// registry lock, so a bot path may call it while it holds its bot credential.
pub async fn require_announcement_poster(state: &AppState, user_id: i64, kind: ChannelKind) -> Result<()> {
    announcement_poster(state, user_id, false, kind).await
}

/// The same rule for a bot's own chat post, with the owner's exception of 28 December
/// 2026: an AI that the owner or an admin picked for this Announcement channel posts in
/// it. Only one of the server's own AIs, and only with the key it was picked with. It is
/// no rank: editing, forum threads, files and everything else ask the functions beside
/// this one, which know nothing of the list. Whoever the AI speaks for is asked apart.
/// An unreadable list refuses.
///
/// Asks nothing about access to the channel; the caller has. Never waits on the registry
/// lock, so it may run under a held bot credential.
pub(crate) async fn require_bot_poster(state: &AppState, bot: &AuthUser, channel: &Channel) -> Result<()> {
    if bot.is_bot && channel.channel_kind == ChannelKind::Announcement {
        let id = bot.user_id as u64;
        match crate::api::server_center::posts_announcements(state, id, &bot.jti, &channel.channel_id).await {
            Ok(true) if matches!(state.member_ais.of(id), Ok(None)) => return Ok(()),
            Ok(_) => {}
            Err(error) => {
                tracing::error!(%error, "the list of AIs that post announcements cannot be read");
                return Err(AppError::Internal("Channel posting rule could not be checked".into()));
            }
        }
    }
    announcement_poster(state, bot.user_id, bot.is_bot, channel.channel_kind).await
}

/// Creating or changing anything other readers of a community channel see:
/// `require_participation`, and in an Announcement channel also staff rank
/// (answer 14). Reactions and removing your own work do not use this.
///
/// `caller_is_bot` is true for a request that holds a bot credential
/// (`auth.is_bot`): it ranks 0 without a rank read. Sockets hold none and
/// pass false. Every call is listed in `tests/announcement_write_sites_contract.rs`.
pub async fn require_contribution(
    state: &AppState,
    user_id: i64,
    caller_is_bot: bool,
    channel_id: &str,
) -> Result<Channel> {
    let channel = require_participation(state, user_id, channel_id).await?;
    announcement_poster(state, user_id, caller_is_bot, channel.channel_kind).await?;
    Ok(channel)
}

async fn announcement_poster(
    state: &AppState,
    user_id: i64,
    holds_bot_credential: bool,
    kind: ChannelKind,
) -> Result<()> {
    if kind != ChannelKind::Announcement {
        return Ok(());
    }
    // A held bot credential proves the caller is a bot: rank 0.
    let rank = if holds_bot_credential {
        Some(0)
    } else {
        state.staff_rank(user_id).await
    };
    match rank {
        Some(rank) if rank >= 1 => Ok(()),
        Some(_) => Err(AppError::Forbidden(
            "Only moderators and above can post in announcement channels".into(),
        )),
        None => Err(AppError::Internal("Channel posting rule could not be checked".into())),
    }
}

/// Keep membership and the original credential valid until the admitted work
/// completes, including when the HTTP request disappears during a durable write.
pub(crate) struct ChannelMutationGuard {
    membership: tokio::sync::OwnedRwLockReadGuard<()>,
    credential: crate::auth_extractor::CurrentAuthorizationGuard,
}

pub(crate) async fn admit_mutation(
    state: &AppState,
    auth: &AuthUser,
) -> Result<ChannelMutationGuard> {
    // Membership precedes credentials everywhere; never reacquire either
    // reader inside the operation when a removal/revocation writer may wait.
    let membership = state.membership_gate.clone().read_owned().await;
    let credential = auth.admit_current(state).await?;
    Ok(ChannelMutationGuard {
        membership,
        credential,
    })
}

impl ChannelMutationGuard {
    /// The account's sign-out cutoff, from the reader this admission already
    /// holds. A second reader would wait for good behind a queued sign-out.
    pub(crate) fn sign_out_cutoff(&self, user_id: i64) -> u64 {
        self.credential.sign_out_cutoff(user_id)
    }

    pub(crate) async fn run<T, Fut>(self, state: &AppState, operation: Fut) -> Result<T>
    where
        T: Send + 'static,
        Fut: std::future::Future<Output = Result<T>> + Send + 'static,
    {
        let Self {
            membership,
            credential,
        } = self;
        credential
            .run(state, async move {
                let _membership = membership;
                operation.await
            })
            .await
    }
}

#[derive(Deserialize)]
pub struct ChannelPath {
    channel_id: String,
}

/// Install as a route_layer on a content router whose routes all have a
/// {channel_id}. This protects reads AND future methods, before handler work.
pub async fn require_channel(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(path): Path<ChannelPath>,
    mut request: Request,
    next: Next,
) -> Result<Response> {
    let channel = require_access(&state, auth.user_id, &path.channel_id).await?;
    if request.method() == Method::POST
        || request.method() == Method::PUT
        || request.method() == Method::PATCH
        || request.method() == Method::DELETE
    {
        // The order of `require_participation`. Some of these take something of
        // one's own back, which a restriction allows, so it only decides which
        // reason somebody hears who is refused anyway.
        if let Err(rules) = require_rules_for_mutation(&state, auth.user_id, channel.channel_kind).await {
            require_unrestricted(&state, auth.user_id, &path.channel_id).await?;
            return Err(rules);
        }
    }
    // For handlers behind `require_channel_with_read_gate`: it still holds the
    // caller's credential, and checking a bot's key again would wait for ever
    // behind a queued key change. They read `Extension<AuthUser>` instead.
    request.extensions_mut().insert(auth);
    Ok(next.run(request).await)
}

/// Scoped to content routers whose GET/HEAD handlers have no inner read guard.
/// Mutating handlers acquire their own guard after body extraction. Keeping
/// this separate prevents nested read admission from deadlocking behind a
/// queued membership writer on routers that already guard their handlers.
pub async fn require_channel_with_read_gate(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(path): Path<ChannelPath>,
    request: Request,
    next: Next,
) -> Result<Response> {
    let _membership = if request.method() == Method::GET || request.method() == Method::HEAD {
        Some(state.membership_gate.read().await)
    } else {
        None
    };
    let _authorization = if _membership.is_some() {
        Some(auth.admit_current(&state).await?)
    } else {
        None
    };
    require_channel(State(state.clone()), auth, Path(path), request, next).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A message that could not be saved leaves without having waited for those before it.
    #[tokio::test]
    async fn nobody_is_told_of_a_message_before_the_earlier_ones() {
        let (gate, line) = (RwLock::new(()), tokio::sync::Mutex::new(None));
        let hand_over = || async {
            let last = line.lock().await;
            MessageTurn { publication: Publication::Shared(gate.read().await), last }.handed_over()
        };
        let mut first = hand_over().await;
        let failed = [hand_over().await, hand_over().await];
        let mut last = hand_over().await;
        drop(failed);
        assert!(futures::poll!(Box::pin(last.comes())).is_pending());
        // Whoever takes the gate alone waits for all of them.
        assert!(gate.try_write().is_err());
        first.comes().await;
        drop(first);
        last.comes().await;
        drop(last);
        assert!(gate.try_write().is_ok());

        let slow = hand_over().await;
        for _ in 0..1000 {
            drop(hand_over().await);
        }
        let mut waits = 0;
        let mut before = line.lock().await.take();
        while let Some(Before(mut told)) = before.take() {
            waits += 1;
            before = told.try_recv().ok().flatten();
        }
        assert_eq!(waits, 2, "the last failed one and the slow one, not a thousand");
        drop(slow);
    }

    #[test]
    fn group_ownership_prefers_explicit_owner_then_persisted_join_order() {
        use wabidb::domain::{ChannelMember, MemberRole};
        let mut channel = Channel::new("legacy-group", "crew", 0);
        channel.channel_kind = ChannelKind::GroupDm;
        let member = |user_id, joined_at_micros| ChannelMember {
            channel_id: channel.channel_id.clone(),
            user_id,
            joined_at_micros,
            role: MemberRole::Member,
        };
        let mut members = vec![member(2, 30), member(9, 10), member(4, 30)];
        assert_eq!(
            group_owner(&channel, &members),
            Some(9),
            "not the first/lowest user ID"
        );
        members.reverse();
        assert_eq!(
            group_owner(&channel, &members),
            Some(9),
            "index order is not ownership"
        );
        channel.owner_user_id = 4;
        assert_eq!(group_owner(&channel, &members), Some(4));
        channel.owner_user_id = 99;
        assert_eq!(
            group_owner(&channel, &members),
            Some(9),
            "deleted owner recovers deterministically"
        );
        members.retain(|m| m.user_id != 9);
        assert_eq!(
            group_owner(&channel, &members),
            Some(2),
            "equal join times use a stable tie-breaker"
        );
        assert_eq!(group_owner(&channel, &[]), None);
    }
}
