//! The numbers that apps gave the messages they sent last (`clientMessageId`).
//!
//! An app whose connection broke before it heard that its message was saved finds the
//! message by this number in the history it loads next. The database does not keep it,
//! and after a restart of the server nobody knows it any more.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};

/// How many messages are remembered, of all rooms together: about two megabytes.
const MOST: usize = 10_000;

/// Longer than any app makes them.
const LONGEST: usize = 200;

#[derive(Default)]
pub struct SentIds(Mutex<Last>);

#[derive(Default)]
struct Last {
    by_message: HashMap<Arc<str>, String>,
    /// The oldest first.
    order: VecDeque<Arc<str>>,
}

impl SentIds {
    pub fn remember(&self, message_id: &str, client_message_id: &str) {
        if client_message_id.len() > LONGEST {
            return;
        }
        let mut last = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if last.order.len() >= MOST {
            if let Some(oldest) = last.order.pop_front() {
                last.by_message.remove(&oldest);
            }
        }
        let id: Arc<str> = message_id.into();
        if last.by_message.insert(id.clone(), client_message_id.to_owned()).is_none() {
            last.order.push_back(id);
        }
    }

    pub fn of(&self, message_id: &str) -> Option<String> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).by_message.get(message_id).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_messages_are_known_and_no_more_than_so_many() {
        let sent = SentIds::default();
        for n in 0..MOST + 5 {
            sent.remember(&format!("msg_{n}"), &format!("mine_{n}"));
        }
        sent.remember("msg_long", &"x".repeat(LONGEST + 1));
        assert_eq!((sent.of("msg_4"), sent.of("msg_5").as_deref()), (None, Some("mine_5")));
        assert_eq!(sent.of(&format!("msg_{}", MOST + 4)), Some(format!("mine_{}", MOST + 4)));
        assert_eq!(sent.of("msg_long"), None);
        let last = sent.0.lock().unwrap();
        assert_eq!((last.by_message.len(), last.order.len()), (MOST, MOST));
    }
}
