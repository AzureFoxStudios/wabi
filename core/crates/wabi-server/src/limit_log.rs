//! One line in the server's log when somebody reaches a limit, so whoever runs the server sees
//! when one is set too low: `limit reached: messages in an hour (account 12)`. The same limit and
//! account again only after an hour, so nobody can fill the log with it.

use std::{
    collections::HashMap,
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

const HOUR: Duration = Duration::from_secs(3600);

#[derive(Default)]
struct Told(Option<HashMap<(&'static str, Option<i64>), Instant>>);

static TOLD: Mutex<Told> = Mutex::new(Told(None));

impl Told {
    fn is_new(&mut self, limit: &'static str, account: Option<i64>, now: Instant) -> bool {
        let told = self.0.get_or_insert_default();
        if told.get(&(limit, account)).is_some_and(|at| now.saturating_duration_since(*at) < HOUR) {
            return false;
        }
        told.retain(|_, at| now.saturating_duration_since(*at) < HOUR);
        told.insert((limit, account), now);
        true
    }
}

/// `account`: the one that reached it, when it is known here.
pub(crate) fn reached(limit: &'static str, account: Option<i64>) {
    if !TOLD.lock().unwrap_or_else(PoisonError::into_inner).is_new(limit, account, Instant::now()) {
        return;
    }
    match account {
        Some(account) => tracing::warn!("limit reached: {limit} (account {account})"),
        None => tracing::warn!("limit reached: {limit}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_is_told_once_an_hour_for_each_account() {
        let (mut told, start) = (Told::default(), Instant::now());
        assert!(told.is_new("messages", Some(1), start));
        assert!(!told.is_new("messages", Some(1), start + Duration::from_secs(3599)));
        assert!(told.is_new("messages", Some(2), start) && told.is_new("messages", None, start) && told.is_new("keys", Some(1), start));
        assert!(told.is_new("messages", Some(1), start + HOUR));
        assert_eq!(told.0.unwrap().len(), 1, "what is over is forgotten");
    }
}
