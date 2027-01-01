//! How much memory the latest messages of the rooms take (`AppState::session_messages`): so many
//! bytes for one room, and so many for all. The oldest go first, as they do when a room has more
//! of them than it keeps. A stored message is read from the database then. One of a live room is
//! kept nowhere else, so stored ones give way first when all rooms together have too many.

use std::{collections::{BinaryHeap, HashMap}, sync::{Mutex, PoisonError}};

use serde_json::Value;

use crate::event_budget::Weight;

/// 1,000 usual messages take about a third of it.
const ONE_ROOM: usize = 8 * 1024 * 1024;
const ALL_ROOMS: usize = 128 * 1024 * 1024;

type Rooms = HashMap<String, Vec<Value>>;

/// What each room takes at most. Only additions are counted. What was deleted meanwhile comes off
/// when a limit is reached and the messages are weighed anew.
#[derive(Default)]
pub struct LatestBytes(Mutex<HashMap<String, usize>>);

impl LatestBytes {
    /// Ask with the rooms still locked, right after a message was added or made longer.
    pub(crate) fn added(&self, rooms: &mut Rooms, room: &str, message_bytes: usize) {
        self.keep_below(rooms, room, message_bytes, ONE_ROOM, ALL_ROOMS);
    }

    fn keep_below(&self, rooms: &mut Rooms, room: &str, message_bytes: usize, one: usize, all: usize) {
        let mut held = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let bytes = held.entry(room.to_owned()).or_default();
        *bytes += message_bytes;
        // A quarter less than the limit, so that not every message is followed by a weighing.
        if *bytes > one {
            *bytes = rooms.get_mut(room).map_or(0, |messages| keep_newest(messages, one / 4 * 3));
        }
        if held.values().sum::<usize>() <= all {
            return;
        }
        held.retain(|room, bytes| {
            *bytes = rooms.get(room).map_or(0, |messages| messages.iter().map(Weight::bytes).sum());
            *bytes > 0
        });
        let mut sum: usize = held.values().sum();
        let mut fullest: BinaryHeap<(bool, usize, String)> = held.iter()
            .map(|(room, bytes)| (!rooms.get(room).and_then(|messages| messages.first()).is_some_and(only_here), *bytes, room.clone()))
            .collect();
        while sum > all / 4 * 3 {
            let Some((stored, bytes, room)) = fullest.pop() else { break };
            let left = rooms.get_mut(&room).map_or(0, |messages| keep_newest(messages, bytes / 2));
            sum -= bytes - left;
            if left > 0 {
                held.insert(room.clone(), left);
                fullest.push((stored, left, room));
            } else {
                held.remove(&room);
            }
        }
    }
}

/// A message of a room that stores none.
fn only_here(message: &Value) -> bool {
    message.get("id").and_then(Value::as_str).is_some_and(|id| id.starts_with("live_"))
}

/// Drop the oldest until the rest takes no more than `most`; what it takes.
fn keep_newest(messages: &mut Vec<Value>, most: usize) -> usize {
    let mut bytes = 0;
    let mut kept = 0;
    for message in messages.iter().rev() {
        let next = bytes + message.bytes();
        if next > most {
            break;
        }
        bytes = next;
        kept += 1;
    }
    messages.drain(..messages.len() - kept);
    bytes
}

/// The newest of these that take no more than `most` bytes when they are sent, but at least one.
pub(crate) fn newest_to_send(mut messages: Vec<Value>, most: usize) -> Vec<Value> {
    /// Counts what would be written.
    struct Sent(usize);
    impl std::io::Write for Sent {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut sent = Sent(0);
    let mut kept = 0;
    for message in messages.iter().rev() {
        if serde_json::to_writer(&mut sent, message).is_err() || (sent.0 > most && kept > 0) {
            break;
        }
        kept += 1;
    }
    messages.drain(..messages.len() - kept);
    messages
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_newest_are_sent_and_counted_as_they_go_out() {
        let messages: Vec<_> = (0..10).map(|n| json!({ "id": n, "text": "\u{1}".repeat(100) })).collect();
        let ids = |most| newest_to_send(messages.clone(), most).iter().map(|message| message["id"].as_u64().unwrap()).collect::<Vec<_>>();
        assert_eq!(ids(2_000), [7, 8, 9], "one is written as 600 and a little more");
        assert_eq!(ids(1), [9]);
        assert_eq!(ids(1_000_000).len(), 10);
        assert!(newest_to_send(vec![], 1).is_empty());
    }

    fn add(held: &LatestBytes, rooms: &mut Rooms, room: &str, n: usize) {
        let message = json!({ "id": n, "text": "a".repeat(1_000) });
        let bytes = message.bytes();
        rooms.entry(room.into()).or_default().push(message);
        held.keep_below(rooms, room, bytes, 100_000, 300_000);
    }
    fn weigh(rooms: &Rooms) -> usize {
        rooms.values().flatten().map(Weight::bytes).sum()
    }

    #[test]
    fn a_room_keeps_its_newest_messages_within_its_bytes() {
        let (held, mut rooms) = (LatestBytes::default(), Rooms::new());
        for n in 0..1_000 {
            add(&held, &mut rooms, "a", n);
            assert!(weigh(&rooms) <= 100_000);
        }
        let ids: Vec<u64> = rooms["a"].iter().map(|message| message["id"].as_u64().unwrap()).collect();
        assert_eq!(ids, (1_000 - ids.len() as u64..1_000).collect::<Vec<_>>());
        assert!(ids.len() > 60);
    }

    #[test]
    fn all_rooms_together_stay_within_theirs_and_the_fullest_gives_first() {
        let (held, mut rooms) = (LatestBytes::default(), Rooms::new());
        for n in 0..10 {
            add(&held, &mut rooms, "quiet", n);
        }
        for n in 0..5_000 {
            add(&held, &mut rooms, &format!("busy-{}", n % 7), n);
            assert!(weigh(&rooms) <= 300_000);
        }
        assert_eq!(rooms["quiet"].len(), 10);
    }

    #[test]
    fn rooms_whose_messages_are_stored_give_first() {
        let (held, mut rooms) = (LatestBytes::default(), Rooms::new());
        for n in 0..5_000 {
            for (room, id) in [("live", format!("live_{n}")), ("stored-a", n.to_string()), ("stored-b", n.to_string())] {
                if room == "live" && n >= 90 {
                    continue;
                }
                let message = json!({ "id": id, "text": "a".repeat(1_000) });
                let bytes = message.bytes();
                rooms.entry(room.into()).or_default().push(message);
                held.keep_below(&mut rooms, room, bytes, 200_000, 300_000);
                assert!(weigh(&rooms) <= 300_000);
            }
        }
        assert_eq!(rooms["live"].len(), 90);
        assert!(rooms["stored-a"].len() + rooms["stored-b"].len() > 20);
    }

    #[test]
    fn what_was_deleted_is_not_counted_for_ever() {
        let (held, mut rooms) = (LatestBytes::default(), Rooms::new());
        for n in 0..5_000 {
            add(&held, &mut rooms, &format!("room-{n}"), n);
            rooms.remove(&format!("room-{n}"));
        }
        add(&held, &mut rooms, "a", 0);
        assert_eq!(rooms["a"].len(), 1);
        assert!(held.0.lock().unwrap().len() < 1_000);
    }
}
