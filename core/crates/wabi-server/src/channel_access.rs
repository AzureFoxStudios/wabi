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
pub fn publication_gate<'a>(state: &'a AppState, channel_id: &str) -> &'a tokio::sync::Mutex<()> {
    let mut hash = DefaultHasher::new();
    channel_id.hash(&mut hash);
    &state.channel_publication_gates
        [(hash.finish() % state.channel_publication_gates.len() as u64) as usize]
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

/// True when a DM or group's private content (such as its call) must be left
/// out of what `user_id` is shown: they are not a member, or they deleted the
/// DM and did not open it again. Server rank gives no
/// extra reach. An id shaped like a private chat with no live channel is
/// hidden from everyone. Read errors propagate, never reveal.
pub async fn private_chat_hidden_from(state: &AppState, user_id: i64, channel_id: &str) -> Result<bool> {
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

/// `private_chat_hidden_from`, and for an AI account also a human space it was
/// never let into, or a room that is gone. A route that finds something by
/// another id answers these like an id that does not exist.
pub async fn room_hidden_from(state: &AppState, user_id: i64, channel_id: &str) -> Result<bool> {
    if private_chat_hidden_from(state, user_id, channel_id).await? {
        return Ok(true);
    }
    if user_id <= 0 || !state.bot_registry.is_bot(user_id as u64).await {
        return Ok(false);
    }
    let Some(channel) = state.wdb.get_channel(channel_id).await? else { return Ok(true) };
    Ok(closed_to_ai_account(state, user_id, &channel).await && !is_member(state, user_id, channel_id).await?)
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

/// Require a live channel and its current authorization. Never infer membership
/// from dm-* IDs: doing so resurrects access after removal/deletion/replay.
pub async fn require_access(state: &AppState, user_id: i64, channel_id: &str) -> Result<Channel> {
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
    let blacklist = state
        .get_blacklist()
        .await
        .ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
    if blacklist
        .is_channel_banned(channel_id, user_id)
        .await
        .is_some()
    {
        return Err(AppError::Forbidden("Banned from this channel".into()));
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
    let member_ids: HashSet<_> = state
        .wdb
        .list_channels(Some(user_id as u64))
        .await?
        .into_iter()
        .map(|c| c.channel_id)
        .collect();
    let candidates: Vec<_> = state
        .wdb
        .list_channels(None)
        .await?
        .into_iter()
        .filter(|c| !is_conversation(c.channel_kind) || member_ids.contains(&c.channel_id))
        // Marks that cannot be read leave out every DM, and the other rooms stay.
        .filter(|c| !dm_deleted_by(state, user_id, c).unwrap_or(true))
        .collect();
    let mut visible = Vec::with_capacity(candidates.len());
    for channel in candidates {
        if blacklist
            .is_channel_banned(&channel.channel_id, user_id)
            .await
            .is_none()
            && (is_conversation(channel.channel_kind)
                || match voice_tree_allows(state, user_id, &channel.channel_id).await {
                    // Deleted while the list was made.
                    Err(AppError::NotFound(_)) => false,
                    // Closed, but the owner sees that it is there, to move or
                    // delete it.
                    Ok(None) => state.is_owner(user_id).await,
                    allowed => allowed? == Some(true),
                })
            && !closed_to_ai_account(state, user_id, &channel).await
        {
            visible.push(channel);
        }
    }
    Ok(visible)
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
        crate::api::server_center::rules_required_for_post(&state.config.data_dir, user_id)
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

/// Content-bearing mutations use this as well as the ordinary access check.
/// Returns the channel it checked, so callers can use its persisted kind.
pub async fn require_participation(state: &AppState, user_id: i64, channel_id: &str) -> Result<Channel> {
    let channel = require_access(state, user_id, channel_id).await?;
    // Timeouts stop write paths everywhere, not only chat messages. require_access
    // leaves them alone so timed-out members can still read. Every caller of this
    // gate is a write path.
    let blacklist = state
        .get_blacklist()
        .await
        .ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
    if blacklist.is_channel_timed_out(channel_id, user_id).await.is_some() {
        return Err(AppError::Forbidden("You are timed out in this channel".into()));
    }
    require_rules_for_mutation(state, user_id, channel.channel_kind).await?;
    Ok(channel)
}

/// Chat-like writes (forum threads and posts) also stop under a channel mute,
/// as a chat send does. Fails closed when the mute cannot be read.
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
    match state.wdb.is_user_muted(channel_id, user_id as u64).await {
        Ok(false) => {
            announcement_poster(state, user_id, holds_bot_credential, channel.channel_kind).await?;
            Ok(channel)
        }
        Ok(true) => Err(AppError::Forbidden("You are muted in this channel".into())),
        Err(_) => Err(AppError::Internal("Channel restriction enforcement unavailable".into())),
    }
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
        require_rules_for_mutation(&state, auth.user_id, channel.channel_kind).await?;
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
