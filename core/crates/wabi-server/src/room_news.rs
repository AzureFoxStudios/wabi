//! What the server knows about who may hear news of a room
//! (docs/plans/2026-12-22-room-news.md). The sending is in
//! `socketio/room_audience.rs`; this part is apart because that source is
//! built twice.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, MutexGuard, PoisonError,
    },
};

use wabidb::{domain::Channel, engine::wabi_store::WabiStore};

use crate::{blacklist::BlacklistManager, state::AppState};

/// Counts the saved changes that can open or close a room for somebody.
///
/// Who sees which room is worked out before the membership gate is taken, so
/// that sign-ins and messages do not wait for it. Under the gate one look at
/// this number tells whether that answer still holds.
///
/// One counter for the process: a needless change of it only costs the work a
/// second time.
static REVISION: AtomicU64 = AtomicU64::new(0);

pub(crate) fn current() -> u64 {
    REVISION.load(Ordering::SeqCst)
}

/// Call it once the change can be read, or while readers still wait for it.
pub(crate) fn changed() {
    REVISION.fetch_add(1, Ordering::SeqCst);
    // Accounts, bot keys, bans and who is in which room are in the table of AIs too.
    crate::ai_news::changed();
}

/// Changes that are being stored: somebody may read them a moment before
/// `changed` counts them, so no note holds meanwhile.
static STORING: AtomicU64 = AtomicU64::new(0);

/// Held from before a change is stored until it can be read, also when the
/// request is given up in between.
pub(crate) struct Storing;

impl Storing {
    pub(crate) fn begin() -> Self {
        STORING.fetch_add(1, Ordering::SeqCst);
        Self
    }
}

impl Drop for Storing {
    fn drop(&mut self) {
        changed();
        STORING.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Stored events that `channel_access::shown_in_room_list` depends on.
pub(crate) fn concerns(event_type: &str) -> bool {
    matches!(
        event_type,
        "channel_created"
            | "channel_updated"
            | "channel_deleted"
            | "channel_member_added"
            | "channel_member_removed"
            | "channel_members_changed"
            | "user_registered"
            | "user_updated"
            | "user_deleted"
            | "owner_claimed"
            | "role_assigned"
            | "role_removed"
    )
}

/// Which of some rooms each connected account saw at one moment.
pub struct RoomsSeen {
    /// `None`: every connected account.
    pub(crate) whose: Option<i64>,
    pub(crate) asked: HashSet<String>,
    revision: u64,
    /// `None` for an account that could not be checked.
    by_account: HashMap<i64, Option<HashSet<String>>>,
    /// Who was told already that they lost which room: one change can reach
    /// a breakout by its own gate and by the room above it.
    told: Mutex<HashSet<(i64, String)>>,
    /// Who lost a room this note does not cover: `refresh_unsure` reaches them.
    owed: Mutex<HashSet<i64>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Sight {
    Seen,
    Hidden,
    /// The check failed, or the account connected since.
    Unsure,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl RoomsSeen {
    /// `revision` is `current()` from before the accounts were listed.
    pub(crate) async fn look(
        state: &AppState,
        revision: u64,
        whose: Option<i64>,
        accounts: HashSet<i64>,
        asked: HashSet<String>,
    ) -> Self {
        let mut by_account = HashMap::with_capacity(accounts.len());
        let checkable = checkable(state, &asked).await;
        for user_id in accounts {
            let seen = match &checkable {
                Some((blacklist, channels)) => seen_by(state, blacklist, user_id, channels).await,
                None => None,
            };
            by_account.insert(user_id, seen);
        }
        Self { whose, asked, revision, by_account, told: Default::default(), owed: Default::default() }
    }

    /// Whether nothing changed since that could make this note wrong for these
    /// rooms.
    pub(crate) fn holds_for(&self, rooms: &[String]) -> bool {
        STORING.load(Ordering::SeqCst) == 0 && self.revision == current() && rooms.iter().all(|room| self.asked.contains(room))
    }

    /// These answers, and for every room they leave out those of `before`.
    pub(crate) fn over(mut self, before: Self) -> Self {
        for (user_id, seen) in &mut self.by_account {
            match (seen.as_mut(), before.by_account.get(user_id)) {
                (Some(seen), Some(Some(earlier))) => seen.extend(earlier.difference(&self.asked).cloned()),
                _ => *seen = None,
            }
        }
        self.asked.extend(before.asked);
        self
    }

    pub(crate) fn sight(&self, user_id: i64, room: &str) -> Sight {
        match self.by_account.get(&user_id) {
            Some(Some(seen)) if seen.contains(room) => Sight::Seen,
            Some(Some(_)) if self.asked.contains(room) => Sight::Hidden,
            _ => Sight::Unsure,
        }
    }

    pub(crate) fn is_sure_of(&self, user_id: i64) -> bool {
        matches!(self.by_account.get(&user_id), Some(Some(_)))
    }

    /// True once, for an account that saw the room and now lost it.
    pub(crate) fn tell_lost(&self, user_id: i64, room: &str) -> bool {
        match self.sight(user_id, room) {
            Sight::Seen => lock(&self.told).insert((user_id, room.to_string())),
            Sight::Hidden => false,
            Sight::Unsure => {
                lock(&self.owed).insert(user_id);
                false
            }
        }
    }

    pub(crate) fn take_owed(&self) -> HashSet<i64> {
        std::mem::take(&mut *lock(&self.owed))
    }

    /// The rooms of `rooms` this account saw, in that order; `None` when unsure.
    pub(crate) fn seen_of<'a>(&self, user_id: i64, rooms: &'a [String]) -> Option<Vec<&'a String>> {
        let mut seen = Vec::new();
        for room in rooms {
            match self.sight(user_id, room) {
                Sight::Seen => seen.push(room),
                Sight::Hidden => {}
                Sight::Unsure => return None,
            }
        }
        Some(seen)
    }
}

/// The ban list and the rooms, read once for everybody. A room that is gone is
/// left out, so nobody sees it.
async fn checkable(state: &AppState, rooms: &HashSet<String>) -> Option<(std::sync::Arc<BlacklistManager>, Vec<Channel>)> {
    let blacklist = state.get_blacklist().await?;
    let mut channels = Vec::with_capacity(rooms.len());
    for room in rooms {
        match state.wdb.get_channel(room).await {
            Ok(channel) => channels.extend(channel),
            Err(error) => {
                tracing::warn!("room {room} unreadable; everybody is asked to refresh: {error}");
                return None;
            }
        }
    }
    Some((blacklist, channels))
}

async fn seen_by(state: &AppState, blacklist: &BlacklistManager, user_id: i64, channels: &[Channel]) -> Option<HashSet<String>> {
    let mut seen = HashSet::new();
    for channel in channels {
        match crate::channel_access::shown_in_room_list(state, blacklist, user_id, channel).await {
            Ok(true) => {
                seen.insert(channel.channel_id.clone());
            }
            Ok(false) => {}
            Err(error) => {
                tracing::warn!("rooms of user {user_id} unreadable; it is asked to refresh: {error}");
                return None;
            }
        }
    }
    Some(seen)
}
