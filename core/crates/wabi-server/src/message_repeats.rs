//! A message that comes a second time.
//!
//! On a weak signal the answer to a message can get lost, and the app can't tell whether the message
//! arrived. So it sends it again, with the same `clientMessageId`, and the server has to know it.
//! No list is kept for that: the id of a stored message is made from who wrote what, where, when and
//! under which `clientMessageId`. The same message gets the same id again, also after a restart and over
//! the other way in (live connection or `POST /api/messages`). What it says, which files and pictures it
//! carries and what it answers are part of it, because an app may use one `clientMessageId` for two different messages.
//!
//! A room that keeps nothing has no record to look at. For those `LiveSent` remembers for a quarter
//! of an hour which messages there were, so that one that was deleted or cleared away stays away. It
//! is gone after a restart, so an app sends such a message again only to the same run of the server
//! (`announce`).

use crate::state::AppState;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use wabidb::engine::wabi_store::WabiStore;

/// An app sends a message to such a room again for ten minutes (`messageDelivery.ts`).
const REMEMBER_LIVE_FOR: Duration = Duration::from_secs(15 * 60);

/// The messages of rooms that keep nothing: id, time, and whether it only made room for newer
/// ones. Never what they say.
#[derive(Default)]
pub struct LiveSent(Mutex<(HashMap<String, (i64, bool)>, VecDeque<(Instant, String)>)>);

impl LiveSent {
    pub(crate) fn remember(&self, message_id: &str, timestamp: i64) {
        let mut kept = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (times, order) = &mut *kept;
        forget_old(times, order);
        times.insert(message_id.to_owned(), (timestamp, false));
        order.push_back((Instant::now(), message_id.to_owned()));
    }

    /// The oldest of a full room go, so that a new one fits. Nobody deleted them.
    pub(crate) fn make_room(&self, rows: &mut Vec<Value>, most: usize) {
        if rows.len() < most { return; }
        let mut kept = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        for row in rows.drain(0..rows.len() - most.saturating_sub(1)) {
            if let Some(sent) = row["id"].as_str().and_then(|id| kept.0.get_mut(id)) { sent.1 = true; }
        }
    }

    fn time_of(&self, message_id: &str) -> Option<(i64, bool)> {
        let mut kept = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (times, order) = &mut *kept;
        forget_old(times, order);
        times.get(message_id).copied()
    }
}

fn forget_old(times: &mut HashMap<String, (i64, bool)>, order: &mut VecDeque<(Instant, String)>) {
    while order.front().is_some_and(|(at, _)| at.elapsed() > REMEMBER_LIVE_FOR) {
        if let Some((_, old)) = order.pop_front() { times.remove(&old); }
    }
}

/// Messages are written side by side. Two copies of the same one take turns, so that the second
/// finds the first. Others only wait for each other when they happen to share one of these places.
pub struct MessageTurns([tokio::sync::Mutex<()>; 64]);

impl Default for MessageTurns {
    fn default() -> Self { Self(std::array::from_fn(|_| Default::default())) }
}

/// What makes a message this one and no other.
pub(crate) struct Sent<'a> {
    pub user_id: i64,
    pub channel_id: &'a str,
    pub client_message_id: Option<&'a str>,
    pub text: &'a str,
    /// Its files and pictures, and what it answers (`message_content::carried`).
    pub carries: &'a [String],
}

/// The message the server has already.
#[derive(Debug, PartialEq)]
pub(crate) struct Known {
    pub message_id: String,
    pub timestamp: i64,
    /// Deleted since. It must not come back.
    pub deleted: bool,
}

impl Sent<'_> {
    fn number(&self) -> Option<uuid::Uuid> {
        let client_id = self.client_message_id.filter(|id| !id.trim().is_empty())?;
        let mut hash = Sha256::new();
        let user_id = self.user_id.to_string();
        for part in [user_id.as_str(), self.channel_id, client_id, self.text].into_iter().chain(self.carries.iter().map(String::as_str)) {
            hash.update((part.len() as u64).to_le_bytes());
            hash.update(part.as_bytes());
        }
        let hash: [u8; 32] = hash.finalize().into();
        Some(uuid::Builder::from_custom_bytes(hash[..16].try_into().expect("16 of 32 bytes")).into_uuid())
    }

    /// The id it gets, or has. A message without a `clientMessageId` is new each time.
    pub fn message_id(&self, live: bool) -> String {
        match self.number() {
            number if live => format!("live_{}", number.unwrap_or_else(uuid::Uuid::new_v4)),
            Some(number) => stored_id(self.in_order(number)),
            None => crate::adapter::new_message_id(),
        }
    }

    /// The `clientMessageId` of the app says when the message was written, in milliseconds
    /// (`createClientMessageId`). With that in front the ids come in an order, like those of
    /// `new_message_id`.
    fn in_order(&self, number: uuid::Uuid) -> uuid::Uuid {
        let written = self.client_message_id.and_then(|id| id.rsplit(':').nth(1)?.parse::<u64>().ok());
        let Some(written) = written.filter(|millis| millis >> 48 == 0) else { return number };
        let mut bytes = number.into_bytes();
        bytes[..6].copy_from_slice(&written.to_be_bytes()[2..]);
        uuid::Uuid::from_bytes(bytes)
    }

    /// Held from the look at `known` until the message is written. Taken after
    /// `retention_policy_lock`, never before it.
    pub async fn turn<'s>(&self, state: &'s AppState) -> Option<tokio::sync::MutexGuard<'s, ()>> {
        let place = usize::from(self.number()?.as_bytes()[0]) % state.message_turns.0.len();
        Some(state.message_turns.0[place].lock().await)
    }

    /// The same message from before, also one that was deleted since.
    pub async fn known(&self, state: &AppState) -> wabidb::error::Result<Option<Known>> {
        let Some(number) = self.number() else { return Ok(None) };
        // Both, because the room may have changed what it keeps in between.
        let live = self.message_id(true);
        let shown = state.session_messages.read().await.get(self.channel_id)
            .and_then(|rows| rows.iter().rev().find(|row| row["id"] == live.as_str()).and_then(|row| row["timestamp"].as_i64()));
        if let Some(timestamp) = shown { return Ok(Some(Known { message_id: live, timestamp, deleted: false })); }
        if let Some((timestamp, made_room)) = state.live_sent.time_of(&live) { return Ok(Some(Known { message_id: live, timestamp, deleted: !made_room })); }
        let id = self.in_order(number);
        // Until January 2027 the time was not in front. What an app sent before the update may come again after it.
        for id in [Some(id), (id != number).then_some(number)].into_iter().flatten() {
            if let Some(message) = state.wdb.get_message_typed(&stored_id(id)).await? {
                return Ok(Some(Known { message_id: message.message_id, timestamp: message.created_at_micros / 1000, deleted: message.is_deleted }));
            }
        }
        Ok(None)
    }
}

fn stored_id(number: uuid::Uuid) -> String {
    format!("msg_{}", number.simple())
}

/// Said in `init`: an app sends a message again by itself only to a server that says this. The value
/// is another one after each start, because what `LiveSent` knew is gone then.
pub(crate) fn announce(init: &mut Value) { init["knowsRepeats"] = Value::from(this_run()); }

/// The same word for who has no live connection yet: it stands beside the messages of a room (`GET /api/messages/{room}`).
pub(crate) fn this_run() -> &'static str {
    static THIS_RUN: LazyLock<String> = LazyLock::new(|| uuid::Uuid::new_v4().simple().to_string());
    &THIS_RUN
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sent<'a>(user_id: i64, channel_id: &'a str, client: &'a str, text: &'a str) -> Sent<'a> {
        Sent { user_id, channel_id, client_message_id: Some(client), text, carries: &[] }
    }

    #[test]
    fn the_same_message_has_the_same_id_and_any_difference_another() {
        let id = sent(1, "general", "c1", "hello").message_id(false);
        assert_eq!(id, sent(1, "general", "c1", "hello").message_id(false));
        assert_eq!((id.len(), &id[..4]), (36, "msg_"));
        assert!(id[4..].bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()));
        for other in [sent(2, "general", "c1", "hello"), sent(1, "other", "c1", "hello"), sent(1, "general", "c2", "hello"),
            sent(1, "general", "c1", "hello!"), sent(1, "general", "c1h", "ello"), sent(1, "generalc", "1", "hello")] {
            assert_ne!(id, other.message_id(false));
        }
    }

    #[test]
    fn the_ids_come_in_the_order_in_which_the_messages_were_written() {
        let id = |client: &str| sent(1, "general", client, "hello").message_id(false);
        let ids: Vec<_> = (0..300).map(|n| id(&format!("optimistic:general:{}:{}", 1_767_000_000_000_u64 + n, n * 7_919 % 1_000))).collect();
        assert!(ids.is_sorted(), "{ids:?}");
        // Among those without a number of their own, which say when they were made.
        assert!(ids[299] < crate::adapter::new_message_id());
        assert!(id(&format!("optimistic:general:{}:x", chrono::Utc::now().timestamp_millis() + 60_000)) > crate::adapter::new_message_id());
        // Two in the same millisecond, and any other number of a message.
        assert_ne!(id("optimistic:general:1767000000000:a"), id("optimistic:general:1767000000000:b"));
        for client in ["c1", ":", "a:b", "a:-5:b", "a:281474976710656:b", "a:99999999999999999999:b"] {
            let number = sent(1, "general", client, "hello").number().unwrap();
            assert_eq!(id(client), stored_id(number), "{client}");
        }
    }

    #[test]
    fn another_file_is_another_message() {
        let with = |files: &[&str]| {
            let carries: Vec<String> = files.iter().map(|file| file.to_string()).collect();
            Sent { user_id: 1, channel_id: "general", client_message_id: Some("c1"), text: "", carries: &carries }.message_id(false)
        };
        assert_eq!(with(&["/uploads/a.png"]), with(&["/uploads/a.png"]));
        let ids = [with(&[]), with(&["/uploads/a.png"]), with(&["/uploads/b.png"]), with(&["/uploads/a.png", "/uploads/b.png"])];
        assert_eq!(ids.iter().collect::<std::collections::HashSet<_>>().len(), ids.len());
    }

    #[test]
    fn whoever_signs_in_hears_the_name_of_this_run() {
        let (mut first, mut second) = (serde_json::json!({}), serde_json::json!({"channels": []}));
        announce(&mut first);
        announce(&mut second);
        assert!(first["knowsRepeats"].as_str().is_some_and(|name| !name.is_empty()));
        assert_eq!(first["knowsRepeats"], second["knowsRepeats"]);
    }

    #[test]
    fn a_live_message_is_forgotten_after_its_time_also_in_a_quiet_house() {
        let sent = LiveSent::default();
        sent.remember("live_1", 5);
        assert_eq!(sent.time_of("live_1"), Some((5, false)));
        let Some(long_ago) = Instant::now().checked_sub(REMEMBER_LIVE_FOR + Duration::from_secs(1)) else { return };
        sent.0.lock().unwrap().1[0].0 = long_ago;
        assert_eq!(sent.time_of("live_1"), None);
        assert!(sent.0.lock().unwrap().0.is_empty());
    }

    #[test]
    fn without_a_client_id_every_message_is_new() {
        for none in [None, Some(""), Some("  ")] {
            let message = Sent { user_id: 1, channel_id: "general", client_message_id: none, text: "hello", carries: &[] };
            assert_ne!(message.message_id(false), message.message_id(false));
        }
    }
}
