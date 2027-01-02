//! What the live connections of one account take together: so many of them, and so much that waits
//! to be sent. A connection on which nobody signed in counts for nobody, and takes in only little
//! (`engineioxide::visitor`).

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError, Weak},
};

use engineioxide::visitor::{Account, Visitor};

/// Every window and every device has one. A new one is told to try again.
const CONNECTIONS: usize = 100;
/// The connection that gets above this ends, and the app opens another and asks for what it needs.
/// A line that takes anything at all has far less waiting.
const WAITING_BYTES: usize = 32 * 1024 * 1024;

pub const ENOUGH: &str = "This account has as many live connections as it can have. Close some of them";

#[derive(Default)]
pub struct LiveAccounts(Mutex<HashMap<i64, Weak<Account>>>);

impl LiveAccounts {
    fn account(&self, user: i64) -> Arc<Account> {
        let mut accounts = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(account) = accounts.get(&user).and_then(Weak::upgrade) {
            return account;
        }
        accounts.retain(|_, account| account.strong_count() > 0);
        let account = Arc::new(Account::new(WAITING_BYTES, user, |user| crate::limit_log::reached("live messages that wait to be sent", Some(user))));
        accounts.insert(user, Arc::downgrade(&account));
        account
    }

    /// Somebody signed in on the connection that began with this request.
    pub fn sign_in(&self, user: i64, opened: &axum::http::request::Parts) -> bool {
        let room = opened.extensions.get::<Visitor>().is_none_or(|visitor| visitor.sign_in(&self.account(user), CONNECTIONS));
        if !room {
            crate::limit_log::reached("live connections", Some(user));
        }
        room
    }

    /// Tests only.
    #[doc(hidden)]
    pub fn connections_for_tests(&self, user: i64) -> usize {
        self.account(user).connections()
    }
}
