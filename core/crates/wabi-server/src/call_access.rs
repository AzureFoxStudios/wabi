//! Shared authorization for persisted call state (not media-room consent).
use crate::{
    error::{AppError, Result},
    state::AppState,
};
use std::hash::{Hash, Hasher};
use tokio::sync::{Mutex, MutexGuard};
use wabidb::{
    domain::{CallSession, ChannelKind},
    engine::wabi_store::WabiStore,
};

/// Bounded lock striping serializes read/check/write/push for a session on this
/// single authority. No attacker-controlled map, and no new persistence layer.
pub struct SessionLocks([Mutex<()>; 64]);
impl Default for SessionLocks {
    fn default() -> Self {
        Self(std::array::from_fn(|_| Mutex::new(())))
    }
}
impl SessionLocks {
    pub async fn lock(&self, id: &str) -> MutexGuard<'_, ()> {
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        id.hash(&mut hash);
        self.0[hash.finish() as usize % self.0.len()].lock().await
    }
}

pub async fn require_principal(state: &AppState, uid: i64) -> Result<()> {
    if uid <= 0
        || !state
            .wdb
            .get_user(uid as u64)
            .await?
            .is_some_and(|u| u.is_active)
    {
        return Err(AppError::Unauthorized("Active account required".into()));
    }
    Ok(())
}

pub fn direct_pair(id: &str) -> Result<Option<[u64; 2]>> {
    wabidb::projections::call_sessions::direct_pair(id)
        .map_err(|_| AppError::BadRequest("Invalid direct-call session key".into()))
}

/// Return the canonical scope. Direct UI channel hints are deliberately ignored:
/// a call from People need not already have a persisted DM conversation.
pub async fn require_scope(state: &AppState, uid: i64, id: &str, channel: &str) -> Result<String> {
    require_principal(state, uid).await?;
    if id.is_empty() || id.len() > 256 || id.chars().any(char::is_control) {
        return Err(AppError::BadRequest("Invalid call session ID".into()));
    }
    if let Some(pair) = direct_pair(id)? {
        if !pair.contains(&(uid as u64)) {
            return Err(AppError::Forbidden(
                "Not a participant of this direct call".into(),
            ));
        }
        return Ok(id.to_string());
    }
    if id
        .strip_prefix("channel:")
        .is_some_and(|key| key != channel)
    {
        return Err(AppError::Forbidden(
            "Session key does not match channel".into(),
        ));
    }
    let row = crate::channel_access::require_access(state, uid, channel).await?;
    if !matches!(row.channel_kind, ChannelKind::Voice | ChannelKind::GroupDm) {
        return Err(AppError::BadRequest("Not a call channel".into()));
    }
    Ok(channel.to_string())
}

fn session_not_found() -> AppError {
    AppError::NotFound("Call session not found".into())
}

/// A DM or group call is private: to anyone outside the chat, the owner and
/// admins included, it answers exactly like a key that was never used. The
/// direct pair is read from the key, so it is checked before the lookup.
pub async fn require_session(state: &AppState, uid: i64, id: &str) -> Result<CallSession> {
    require_principal(state, uid).await?;
    if direct_pair(id)?.is_some_and(|pair| !pair.contains(&(uid as u64))) {
        return Err(session_not_found());
    }
    let session = state
        .wdb
        .get_call_session(id)
        .await?
        .ok_or_else(session_not_found)?;
    refuse_private_outsider(state, uid, &session).await?;
    require_scope(state, uid, id, &session.channel_id).await?;
    Ok(session)
}

/// Answer an outsider of a persisted DM or group call like an unknown key, and
/// an AI account outside a human space too.
pub async fn refuse_private_outsider(state: &AppState, uid: i64, session: &CallSession) -> Result<()> {
    if crate::channel_access::room_hidden_from(state, uid, &session.channel_id).await? {
        return Err(session_not_found());
    }
    Ok(())
}

/// The DM of the two people of a direct call, which need not exist; for every
/// other call its room.
pub fn chat_of(scope: &str) -> Result<String> {
    Ok(match direct_pair(scope)? {
        Some([first, second]) => format!("dm-user-{first}-user-{second}"),
        None => scope.to_owned(),
    })
}

/// May the caller have a direct call with the other of `pair`? An account that
/// does not exist, one that is switched off and, for a guest, a person it may
/// not know about get the same answer as a call that is not there.
pub(crate) async fn require_callable(state: &AppState, auth: &crate::auth_extractor::AuthUser, pair: [u64; 2]) -> Result<()> {
    let other = pair[if pair[0] == auth.user_id as u64 { 1 } else { 0 }];
    if !state.wdb.get_user(other).await?.is_some_and(|user| user.is_active) {
        return Err(session_not_found());
    }
    if !crate::guest_visibility::is_guest_viewer(state, auth.user_id, auth.is_guest).await
        || crate::guest_visibility::guest_sees(state, auth.user_id, other as i64).await?
    {
        return Ok(());
    }
    // The other one called the guest: the call is there, or was answered just now.
    let id = format!("dm:user-{}:user-{}", pair[0], pair[1]);
    let running = state.wdb.get_call_session(&id).await?.is_some_and(|session| session.active);
    if running || is_live(pair) { Ok(()) } else { Err(session_not_found()) }
}

/// The two are in a direct call right now.
fn is_live(pair: [u64; 2]) -> bool {
    crate::socketio::dm_link_exists(&format!("user-{}", pair[0]), &format!("user-{}", pair[1]))
}

/// `require_session` for showing the record. That of a direct call belongs to
/// the DM of the two: once the caller deleted the DM, or it was erased, an
/// earlier call is not there any more. One that is running stays readable.
pub async fn require_readable_session(state: &AppState, uid: i64, id: &str) -> Result<CallSession> {
    let session = require_session(state, uid, id).await?;
    let Some(pair) = direct_pair(id)? else { return Ok(session) };
    let dm = chat_of(id)?;
    let deleted = state.conversation_hidden.mark(&dm, uid)
        .map_err(crate::channel_access::marks_unreadable)?
        .is_some_and(|mark| session.started_at_micros < mark.hidden_before_micros);
    let gone = if session.active {
        deleted && !is_live(pair)
    } else {
        deleted || state.wdb.get_channel(&dm).await?.is_none_or(|dm| session.started_at_micros < dm.created_at_micros)
    };
    if gone { Err(session_not_found()) } else { Ok(session) }
}

/// Close the record of a direct call that nobody ended, when the DM of its two
/// people is erased; from then on it is not readable.
pub(crate) async fn end_with_dm(state: &AppState, dm: &str, actor: u64) -> Result<()> {
    let Some(pair) = dm.strip_prefix("dm-user-").and_then(|pair| pair.split_once("-user-")) else { return Ok(()) };
    let id = format!("dm:user-{}:user-{}", pair.0, pair.1);
    // A DM under another kind of id has no direct call.
    let Ok(Some(pair)) = direct_pair(&id) else { return Ok(()) };
    let _guard = state.call_session_locks.lock(&id).await;
    if !is_live(pair) && state.wdb.get_call_session(&id).await?.is_some_and(|session| session.active) {
        state.wdb.end_call_session(id, actor).await?;
    }
    Ok(())
}

pub fn not_in_call() -> AppError {
    AppError::Forbidden("Active call participation required".into())
}

pub async fn require_participant(state: &AppState, session: &CallSession, uid: u64) -> Result<()> {
    if !session.active
        || !state
            .wdb
            .get_call_participants(&session.session_id)
            .await?
            .iter()
            .any(|p| p.user_id == uid && p.left_at_micros.is_none())
    {
        return Err(not_in_call());
    }
    Ok(())
}

pub fn signal_visible(signal: &wabidb::domain::CallSignal, uid: u64) -> bool {
    signal.target_user_id.is_none()
        || signal.target_user_id == Some(uid)
        || signal.from_user_id == uid
}
