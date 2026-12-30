//! How much AI accounts write outside chat: in forums, wikis and on cards, on
//! whiteboards, in shared notes, albums, galleries and incident reports, and how many
//! files they upload.
//!
//! Two limits next to those for AIs that answer each other in chat
//! (`crate::bot_conversation`), and never asked about a person:
//! - in a forum, AIs wait once so many posts in a row are theirs, until a
//!   registered member writes. Counted from the stored posts, so a restart changes
//!   nothing. A removed post still counts as what it was: an AI cannot make room
//!   for itself by deleting, and a person's word is not undone by it. While they
//!   wait in a thread, each can still change its newest post there, which adds
//!   none, and take posts back. For new threads, a member's reply in any thread
//!   of the room ends the wait. A bot that the owner lets post in this room
//!   without being called does not wait there; its posts count for the others;
//! - each AI account has so many writes a minute in one room. In memory, for each
//!   account and room apart; a restart begins the minute again.

use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use wabidb::{domain::Channel, engine::wabi_store::WabiStore, projections::forum::ForumProjection};

use crate::{
    auth_extractor::AuthUser,
    bot_conversation::{MAX_IN_A_ROW, MAX_PER_MINUTE},
    error::{AppError, Result},
    state::AppState,
};

pub const KEY: &str = "bot_surface_limits";
const MINUTE: Duration = Duration::from_secs(60);

pub const WAIT_IN_THREAD: &str = "Waiting for a person to write here; AIs have posted enough in a row in this thread";
pub const WAIT_FOR_THREAD: &str = "Waiting for a person to write here; AIs started enough threads in a row in this room, so a person has to start the next one";
pub const WRITE_LIMIT: &str = "This AI account has reached its write limit in this room. Try again in a minute.";

/// Where files count that are uploaded without a room, such as a profile picture. No room
/// has this id.
pub const NO_ROOM: &str = "";

/// The owner's two numbers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub forum_wait_after: u32,
    pub writes_per_minute_per_room: u32,
}

impl Limits {
    pub const DEFAULT: Self = Self { forum_wait_after: 10, writes_per_minute_per_room: 20 };
    /// What holds while the settings cannot be read.
    pub const STRICT: Self = Self { forum_wait_after: 1, writes_per_minute_per_room: 1 };

    /// `None` unless both are there and in range.
    pub fn read(stored: &serde_json::Value) -> Option<Self> {
        let limits: Self = stored.is_object().then(|| serde_json::from_value(stored.clone()).ok()).flatten()?;
        ((1..=MAX_IN_A_ROW).contains(&limits.forum_wait_after)
            && (1..=MAX_PER_MINUTE).contains(&limits.writes_per_minute_per_room))
        .then_some(limits)
    }
}

/// Read from `admin_policies.json` on every call. The usual numbers when nothing
/// was saved, 1 and 1 when that cannot be told. Takes no lock.
pub async fn current(data_dir: &str) -> Limits {
    let problem = match tokio::fs::read(std::path::Path::new(data_dir).join("admin_policies.json")).await {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Limits::DEFAULT,
        Err(error) => error.to_string(),
        Ok(bytes) => match serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(&bytes) {
            Err(error) => error.to_string(),
            Ok(policies) => match policies.get(KEY).map(Limits::read) {
                None => return Limits::DEFAULT,
                Some(Some(limits)) => return limits,
                Some(None) => "the saved value is malformed".into(),
            },
        },
    };
    tracing::warn!(%problem, "bot_surface_limits cannot be read; AI accounts get one write at a time");
    Limits::STRICT
}

/// The writes of the last minute, for each AI account and room.
#[derive(Default)]
pub struct WriteBudget(Mutex<HashMap<(u64, String), VecDeque<Instant>>>);

impl WriteBudget {
    /// Take one of `per_minute` writes. Check and count are one step, so many
    /// requests at once cannot share the last one.
    fn take(&self, bot: u64, room: &str, per_minute: u32, now: Instant) -> bool {
        let mut writes = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        writes.retain(|_, times| {
            times.retain(|at| now.saturating_duration_since(*at) < MINUTE);
            !times.is_empty()
        });
        let here = writes.entry((bot, room.to_owned())).or_default();
        if here.len() >= per_minute as usize {
            return false;
        }
        here.push_back(now);
        true
    }

    /// Tests only: everything counted so far is a minute older.
    #[doc(hidden)]
    pub fn pass_a_minute_for_tests(&self) {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clear();
    }
}

fn take(state: &AppState, auth: &AuthUser, room: &str, limits: Limits) -> Result<()> {
    if state.bot_write_budget.take(auth.user_id as u64, room, limits.writes_per_minute_per_room, Instant::now()) {
        Ok(())
    } else {
        Err(AppError::TooManyRequests(WRITE_LIMIT.into()))
    }
}

/// Ask right before a write outside chat that is not a new or changed post, after
/// every other check. A person passes. The place is used up even when the write
/// then fails.
pub async fn admit_write(state: &AppState, auth: &AuthUser, room: &str) -> Result<()> {
    if !auth.is_bot {
        return Ok(());
    }
    take(state, auth, room, current(&state.config.data_dir).await)
}

/// `admit_write` for a new post in `thread`, for a changed one that is not the AI's
/// newest there, or for a new thread. Hold the lock that orders the posts of that
/// thread (or the threads of the room) from here to the write, or two AIs could
/// both take the last turn.
pub async fn admit_forum_post(state: &AppState, auth: &AuthUser, channel: &Channel, thread: Option<&str>) -> Result<()> {
    if !auth.is_bot {
        return Ok(());
    }
    let room = channel.channel_id.as_str();
    let limits = current(&state.config.data_dir).await;
    // As in chat, the permission never counts in a DM or group.
    if crate::channel_access::is_conversation(channel.channel_kind)
        || !state.bot_policy.allows_unprompted(auth.user_id as u64, room).await
    {
        let projections = state.wdb.engine().projection_state();
        let (posts, wait) = match thread {
            Some(thread) => {
                let posts = ForumProjection::list_posts(&projections, room, thread, true)?;
                (posts.iter().map(|post| (post.author_user_id, post.created_at_micros, true)).collect(), WAIT_IN_THREAD)
            }
            None => (ForumProjection::authors(&projections, room)?, WAIT_FOR_THREAD),
        };
        if ais_in_a_row(state, posts).await? >= limits.forum_wait_after {
            return Err(AppError::Forbidden(wait.into()));
        }
    }
    take(state, auth, room, limits)
}

/// How many of the latest posts are by AI accounts, up to the last one by a
/// registered member. A guest, or an account that is gone, neither counts nor
/// ends the row, as in chat. Each post is its author, its time and whether it
/// counts when an AI wrote it.
async fn ais_in_a_row(state: &AppState, mut posts: Vec<(u64, i64, bool)>) -> Result<u32> {
    posts.sort_by_key(|(_, at, _)| std::cmp::Reverse(*at));
    let mut row = 0;
    for (author, _, counts) in posts {
        if state.bot_registry.is_bot(author).await {
            row += u32::from(counts);
            if row >= MAX_IN_A_ROW {
                break;
            }
        } else if state.wdb.get_user(author).await?.is_some_and(|user| !crate::guest_departure::is_guest_row(&user)) {
            break;
        }
    }
    Ok(row)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn both_numbers_are_needed_and_in_range() {
        let of = |wait, writes| Limits::read(&json!({"forumWaitAfter": wait, "writesPerMinutePerRoom": writes, "changedBy": 1}));
        assert_eq!(of(json!(1), json!(600)), Some(Limits { forum_wait_after: 1, writes_per_minute_per_room: 600 }));
        for (wait, writes) in [(json!(0), json!(1)), (json!(101), json!(1)), (json!(1), json!(601)), (json!(1), json!(0)), (json!("5"), json!(5)), (json!(null), json!(5)), (json!(1.5), json!(5))] {
            assert_eq!(of(wait, writes), None);
        }
        assert_eq!(Limits::read(&json!({"forumWaitAfter": 5})), None);
        assert_eq!(Limits::read(&json!([5, 5])), None);
    }

    #[test]
    fn a_minute_holds_so_many_writes_for_each_account_and_room() {
        let budget = WriteBudget::default();
        let start = Instant::now();
        for _ in 0..3 {
            assert!(budget.take(1, "r", 3, start));
        }
        assert!(!budget.take(1, "r", 3, start + Duration::from_secs(59)));
        assert!(budget.take(1, "other", 3, start));
        assert!(budget.take(2, "r", 3, start), "another account has its own");
        assert!(budget.take(1, "r", 3, start + Duration::from_secs(60)));
        assert_eq!(budget.0.lock().unwrap().len(), 1, "what is over is forgotten");
    }
}
