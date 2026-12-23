//! How fast one account may send live events (Socket.IO).
//!
//! The rate limit of ordinary requests is per address and never sees an event,
//! because the live connection answers before it. Here every account has one
//! bucket for all its connections. Whoever is too fast waits: nothing is lost when
//! somebody comes back and sends what they wrote offline. Only when far too much is
//! waiting is an event dropped, and the sender told (`rate-limited`).
//!
//! The wait comes before an event takes any lock, so it holds up nobody else.
//! Sound and picture of a call (`wabidb-media`) have their own, larger budget
//! (`socketio/call_security.rs`).

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::time::Instant;

/// Points that come back in a second, and the most that are saved up.
const PER_SECOND: f64 = 100.0;
const SAVED_UP: f64 = 600.0;
/// Events of one account that may wait. The next one is dropped.
const WAITING: usize = 200;

/// What an event costs. Most cost one point. `join` answers with everything the
/// app shows at the start, for that person alone.
pub(crate) const ORDINARY: f64 = 1.0;
pub(crate) const READS_HISTORY: f64 = 3.0;
pub(crate) const TOLD_TO_OTHERS: f64 = 4.0;
pub(crate) const WHOLE_SERVER: f64 = 30.0;

pub(crate) struct EventBudget {
    /// A fair lock: whoever came first goes first.
    bucket: tokio::sync::Mutex<(f64, Instant)>,
    waiting: AtomicUsize,
}

struct Place<'a>(&'a AtomicUsize);
impl Drop for Place<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

fn refilled((points, since): (f64, Instant), now: Instant) -> f64 {
    (points + now.duration_since(since).as_secs_f64() * PER_SECOND).min(SAVED_UP)
}

impl EventBudget {
    fn new() -> Self {
        Self { bucket: tokio::sync::Mutex::new((SAVED_UP, Instant::now())), waiting: AtomicUsize::new(0) }
    }

    /// Wait for the turn. False: too many are waiting, drop this one.
    pub(crate) async fn turn(&self, cost: f64) -> bool {
        let place = Place(&self.waiting);
        if self.waiting.fetch_add(1, Ordering::Relaxed) >= WAITING {
            return false;
        }
        let mut bucket = self.bucket.lock().await;
        let mut points = refilled(*bucket, Instant::now());
        if points < cost {
            tokio::time::sleep(Duration::from_secs_f64((cost - points) / PER_SECOND)).await;
            points = refilled(*bucket, Instant::now()).max(cost);
        }
        *bucket = (points - cost, Instant::now());
        drop(place);
        true
    }

    fn at_rest(&self) -> bool {
        self.bucket.try_lock().is_ok_and(|bucket| refilled(*bucket, Instant::now()) >= SAVED_UP)
    }
}

/// The buckets of the accounts that were connected lately. A new connection does
/// not bring a full bucket: an old one stays until it is full again.
#[derive(Clone, Default)]
pub struct EventBudgets(Arc<Mutex<HashMap<i64, Arc<EventBudget>>>>);

impl EventBudgets {
    pub(crate) fn of(&self, account: i64) -> Arc<EventBudget> {
        let mut all = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if !all.contains_key(&account) {
            all.retain(|_, budget| Arc::strong_count(budget) > 1 || !budget.at_rest());
        }
        all.entry(account).or_insert_with(|| Arc::new(EventBudget::new())).clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_burst_passes_then_everybody_waits_their_turn_and_too_many_are_dropped() {
        let budgets = EventBudgets::default();
        let budget = budgets.of(7);
        let began = Instant::now();
        for _ in 0..600 {
            assert!(budget.turn(ORDINARY).await);
        }
        assert!(began.elapsed() < Duration::from_millis(100), "ordinary use waited");
        for _ in 0..100 {
            assert!(budget.turn(ORDINARY).await);
        }
        assert!(began.elapsed() >= Duration::from_millis(900), "nobody waited: {:?}", began.elapsed());
        let answers = futures::future::join_all((0..WAITING + 50).map(|_| budget.turn(ORDINARY))).await;
        assert_eq!(answers.iter().filter(|taken| !**taken).count(), 50);
    }

    #[tokio::test(start_paused = true)]
    async fn connecting_again_brings_no_full_bucket_and_others_have_their_own() {
        let budgets = EventBudgets::default();
        for _ in 0..20 {
            assert!(budgets.of(7).turn(WHOLE_SERVER).await);
        }
        let _other = budgets.of(8);
        let began = Instant::now();
        budgets.of(7).turn(WHOLE_SERVER).await;
        assert!(began.elapsed() >= Duration::from_millis(250));
        let began = Instant::now();
        budgets.of(8).turn(WHOLE_SERVER).await;
        assert_eq!(began.elapsed(), Duration::ZERO);
        tokio::time::sleep(Duration::from_secs(10)).await;
        budgets.of(9);
        assert!(!budgets.0.lock().unwrap().contains_key(&7), "a full bucket nobody uses is kept");
    }
}
