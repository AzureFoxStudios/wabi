//! Slows down password guessing without giving a stranger a way to keep
//! somebody out. The design, with what the owner notices, is in
//! `docs/plans/2026-12-22-password-guessing.md`.
//!
//! A count belongs to whoever is guessing (network address and typed name, or
//! one sign-in), never to the account. Everything is in memory and bounded.
//! No name or address is kept, only keyed fingerprints.

use crate::rate_limit::address_group;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::{Duration, Instant},
};

/// Wrong tries before the first wait.
pub const FREE_TRIES: u32 = 5;
/// The wait after each further wrong try, in seconds; the last one repeats.
pub const WAITS: [u64; 6] = [30, 60, 120, 240, 480, 900];
/// A count is forgotten this long after its last wait ended.
pub const FORGET_AFTER: u64 = 3600;
/// One IPv6 customer often owns a whole /48. All of it together gets this many
/// wrong tries for one name, then waits of at most `WIDE_MAX_WAIT` seconds.
pub const WIDE_FREE_TRIES: u32 = 25;
pub const WIDE_MAX_WAIT: u64 = 60;
/// The most counts kept for strangers, and for signed-in or known devices.
pub const MAX_STRANGERS: usize = 65_536;
pub const MAX_SIGN_INS: usize = 16_384;
/// Where new strangers are counted, by name, while the table is full.
const OVERFLOW_SLOTS: usize = 1024;
const OVERFLOW_MAX_WAIT: u64 = 30;
/// The log line: this many wrong passwords for one name within an hour, at
/// most one line per ten minutes.
const ATTACK_NOTICE: u32 = 50;
const NOTICE_EVERY: u64 = 600;

type Fingerprint = [u8; 16];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Table {
    Strangers,
    SignIns,
}

/// One count an attempt is charged to.
#[derive(Clone)]
pub struct Lane {
    table: Table,
    key: Fingerprint,
    /// Whose account or typed name this is, so an admin can clear it.
    about: Fingerprint,
    free: u32,
    max_wait: u64,
    /// A right password forgets this count, not just its own try.
    own: bool,
}

#[derive(Clone, Copy, Default)]
struct Count {
    about: Fingerprint,
    /// Wrong tries, including tries still being checked.
    tries: u32,
    checking: u32,
    ready_at: u64,
    forget_at: u64,
}

struct Counts {
    strangers: HashMap<Fingerprint, Count>,
    sign_ins: HashMap<Fingerprint, Count>,
    overflow: Vec<Count>,
    /// Wrong passwords per name: (count, start of the hour).
    noise: Vec<(u32, u64)>,
    noticed_at: Option<u64>,
    swept_at: u64,
}

/// Where a count lives once it was charged.
#[derive(Clone, Copy)]
enum Place {
    Table(Table, Fingerprint),
    Overflow(usize),
}

pub struct LoginGuard {
    counts: Mutex<Counts>,
    salt: [u8; 32],
    started: Instant,
    skipped_ms: AtomicU64,
    max_strangers: usize,
    max_sign_ins: usize,
}

impl Default for LoginGuard {
    fn default() -> Self {
        Self::with_room_for(MAX_STRANGERS, MAX_SIGN_INS)
    }
}

/// Seconds to wait before the next try.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Wait(pub u64);

fn wait_for(tries: u32, lane: &Lane) -> u64 {
    match tries.checked_sub(lane.free) {
        None => 0,
        Some(over) => WAITS[(over as usize).min(WAITS.len() - 1)].min(lane.max_wait),
    }
}

impl Counts {
    fn count(&mut self, place: Place) -> Option<&mut Count> {
        match place {
            Place::Table(Table::Strangers, key) => self.strangers.get_mut(&key),
            Place::Table(Table::SignIns, key) => self.sign_ins.get_mut(&key),
            Place::Overflow(slot) => self.overflow.get_mut(slot),
        }
    }

    /// Counts that have run out are dropped; a running one never is.
    fn sweep(&mut self, now: u64, every: u64) {
        if now < self.swept_at + every {
            return;
        }
        self.swept_at = now;
        let running = |_: &Fingerprint, count: &mut Count| count.checking > 0 || count.forget_at > now;
        self.strangers.retain(running);
        self.sign_ins.retain(running);
    }
}

impl LoginGuard {
    pub fn with_room_for(max_strangers: usize, max_sign_ins: usize) -> Self {
        Self {
            counts: Mutex::new(Counts {
                strangers: HashMap::new(),
                sign_ins: HashMap::new(),
                overflow: vec![Count::default(); OVERFLOW_SLOTS],
                noise: vec![(0, 0); OVERFLOW_SLOTS],
                noticed_at: None,
                swept_at: 0,
            }),
            salt: rand::random(),
            started: Instant::now(),
            skipped_ms: AtomicU64::new(0),
            max_strangers,
            max_sign_ins,
        }
    }

    /// Tests move the clock instead of sleeping.
    #[doc(hidden)]
    pub fn skip_time_for_tests(&self, by: Duration) {
        self.skipped_ms.fetch_add(by.as_millis() as u64, Ordering::SeqCst);
    }

    /// How many counts are kept: (strangers, sign-ins).
    pub fn len(&self) -> (usize, usize) {
        let counts = self.lock();
        (counts.strangers.len(), counts.sign_ins.len())
    }

    pub fn is_empty(&self) -> bool {
        self.len() == (0, 0)
    }

    fn now(&self) -> u64 {
        // Milliseconds, so a wait never ends early by rounding.
        self.started.elapsed().as_millis() as u64 + self.skipped_ms.load(Ordering::SeqCst)
    }

    fn lock(&self) -> MutexGuard<'_, Counts> {
        self.counts.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn fingerprint(&self, parts: &[&[u8]]) -> Fingerprint {
        let mut hash = Sha256::new();
        hash.update(self.salt);
        for part in parts {
            hash.update((part.len() as u64).to_le_bytes());
            hash.update(part);
        }
        let digest = hash.finalize();
        let mut out = [0; 16];
        out.copy_from_slice(&digest[..16]);
        out
    }

    fn about_name(&self, typed: &str) -> Fingerprint {
        let key = wabidb::projections::users::login_name_key(typed);
        self.fingerprint(&[b"name", key.as_bytes()])
    }

    fn about_account(&self, user_id: i64) -> Fingerprint {
        self.fingerprint(&[b"account", &user_id.to_le_bytes()])
    }

    fn from_address(&self, kind: &[u8], source: &Source, about: Fingerprint) -> Vec<Lane> {
        let mut lanes = vec![Lane {
            table: Table::Strangers,
            key: self.fingerprint(&[kind, source.near.as_bytes(), &about]),
            about,
            free: FREE_TRIES,
            max_wait: u64::MAX,
            own: true,
        }];
        if let Some(wide) = &source.wide {
            lanes.push(Lane {
                table: Table::Strangers,
                key: self.fingerprint(&[kind, b"wide", wide.as_bytes(), &about]),
                about,
                free: WIDE_FREE_TRIES,
                max_wait: WIDE_MAX_WAIT,
                own: false,
            });
        }
        lanes
    }

    /// Somebody at `source` typing the name `typed`. Whether that name exists
    /// plays no part.
    pub fn stranger(&self, source: &Source, typed: &str) -> Vec<Lane> {
        self.from_address(b"sign-in", source, self.about_name(typed))
    }

    /// Somebody at `source` trying recovery codes.
    pub fn recovery(&self, source: &Source) -> Vec<Lane> {
        self.from_address(b"recovery", source, self.fingerprint(&[b"recovery"]))
    }

    /// One sign-in of one account: step-up, changing the password, and signing
    /// in again on a device with a proof. Tokens from before sign-in ids share
    /// one count per account.
    pub fn sign_in(&self, user_id: i64, sign_in: Option<&str>) -> Vec<Lane> {
        let about = self.about_account(user_id);
        vec![Lane {
            table: Table::SignIns,
            key: self.fingerprint(&[b"device", &about, sign_in.unwrap_or("").as_bytes()]),
            about,
            free: FREE_TRIES,
            max_wait: u64::MAX,
            own: true,
        }]
    }

    /// One staff member clearing one account's counts. Counted like wrong
    /// passwords: with a stolen admin session, clearing again and again would
    /// otherwise buy endless tries at that account.
    pub fn clearing(&self, actor: i64, target: i64) -> Vec<Lane> {
        vec![Lane {
            table: Table::SignIns,
            key: self.fingerprint(&[b"clearing", &actor.to_le_bytes(), &target.to_le_bytes()]),
            about: self.fingerprint(&[b"clearing"]),
            free: FREE_TRIES,
            max_wait: u64::MAX,
            own: false,
        }]
    }

    /// Ask to check one password. The try is charged at once, so tries sent
    /// together cannot all slip through; a right password takes it back.
    pub fn admit(self: &Arc<Self>, lanes: Vec<Lane>) -> Result<Attempt, Wait> {
        let now = self.now();
        let mut counts = self.lock();
        counts.sweep(now, 60_000);
        let mut places = Vec::with_capacity(lanes.len());
        let mut wait_ms = 0;
        for lane in &lanes {
            let (known, full) = match lane.table {
                Table::Strangers => (
                    counts.strangers.contains_key(&lane.key),
                    counts.strangers.len() >= self.max_strangers,
                ),
                Table::SignIns => (
                    counts.sign_ins.contains_key(&lane.key),
                    counts.sign_ins.len() >= self.max_sign_ins,
                ),
            };
            if full && !known {
                counts.sweep(now, 1_000);
            }
            let full = match lane.table {
                Table::Strangers => counts.strangers.len() + lanes.len() > self.max_strangers,
                Table::SignIns => counts.sign_ins.len() >= self.max_sign_ins,
            };
            let place = if full && !known {
                let slot = u16::from_le_bytes([lane.about[0], lane.about[1]]) as usize;
                Place::Overflow(slot % OVERFLOW_SLOTS)
            } else {
                Place::Table(lane.table, lane.key)
            };
            if let Some(count) = counts.count(place) {
                if count.checking == 0 && count.forget_at <= now {
                    *count = Count::default();
                } else if count.tries >= lane.free && now < count.ready_at {
                    // Only tries still being checked stand in the way: they
                    // may well turn out right, so ask again shortly.
                    let wait = if count.tries - count.checking < lane.free {
                        1_000
                    } else {
                        count.ready_at - now
                    };
                    wait_ms = wait_ms.max(wait);
                }
            }
            places.push(place);
        }
        if wait_ms > 0 {
            return Err(Wait(wait_ms.div_ceil(1000)));
        }
        for (lane, place) in lanes.iter().zip(&places) {
            let count = match *place {
                Place::Table(Table::Strangers, key) => counts.strangers.entry(key).or_default(),
                Place::Table(Table::SignIns, key) => counts.sign_ins.entry(key).or_default(),
                Place::Overflow(slot) => &mut counts.overflow[slot],
            };
            count.about = lane.about;
            count.tries = count.tries.saturating_add(1);
            count.checking += 1;
            charge(count, lane, *place, now);
        }
        drop(counts);
        Ok(Attempt { guard: Arc::clone(self), charged: lanes.into_iter().zip(places).collect() })
    }

    /// Forget every count about this account. `names` are what people type for
    /// it: its name and its handle.
    pub fn clear_account(&self, user_id: i64, names: &[&str]) {
        let mut about: Vec<_> = names.iter().map(|name| self.about_name(name)).collect();
        about.push(self.about_account(user_id));
        let mut counts = self.lock();
        counts.strangers.retain(|_, count| !about.contains(&count.about));
        counts.sign_ins.retain(|_, count| !about.contains(&count.about));
        for count in &mut counts.overflow {
            if about.contains(&count.about) {
                *count = Count::default();
            }
        }
    }

    fn settle(&self, charged: &[(Lane, Place)], right: bool) {
        let now = self.now();
        let mut counts = self.lock();
        for (lane, place) in charged {
            let place = *place;
            if right && lane.own {
                if let Place::Table(table, key) = place {
                    match table {
                        Table::Strangers => counts.strangers.remove(&key),
                        Table::SignIns => counts.sign_ins.remove(&key),
                    };
                    continue;
                }
            }
            // Missing when it was cleared meanwhile: then this try is
            // forgotten as well.
            let Some(count) = counts.count(place) else { continue };
            if count.checking == 0 {
                continue;
            }
            count.checking -= 1;
            if right {
                count.tries = count.tries.saturating_sub(1);
                count.ready_at = now;
            } else {
                charge(count, lane, place, now);
            }
        }
        if right {
            return;
        }
        let Some((lane, _)) = charged.iter().find(|(lane, _)| lane.table == Table::Strangers) else {
            return;
        };
        let slot = u16::from_le_bytes([lane.about[0], lane.about[1]]) as usize % OVERFLOW_SLOTS;
        let noise = &mut counts.noise[slot];
        if now >= noise.1 + 3_600_000 {
            *noise = (0, now);
        }
        noise.0 = noise.0.saturating_add(1);
        let loud = noise.0 >= ATTACK_NOTICE;
        if loud && counts.noticed_at.is_none_or(|at| now >= at + NOTICE_EVERY * 1000) {
            counts.noticed_at = Some(now);
            drop(counts);
            tracing::warn!(
                "Somebody is guessing at the password of one account: at least {ATTACK_NOTICE} wrong passwords within an hour. The tries are being slowed down."
            );
        }
    }
}

fn charge(count: &mut Count, lane: &Lane, place: Place, now: u64) {
    let mut wait = wait_for(count.tries, lane);
    if matches!(place, Place::Overflow(_)) {
        wait = wait.min(OVERFLOW_MAX_WAIT);
    }
    count.ready_at = now + wait * 1000;
    count.forget_at = count.ready_at + FORGET_AFTER * 1000;
}

/// A password that may be checked now. Dropping it (the caller hung up) leaves
/// the try counted.
pub struct Attempt {
    guard: Arc<LoginGuard>,
    charged: Vec<(Lane, Place)>,
}

impl Attempt {
    pub fn right(mut self) {
        let charged = std::mem::take(&mut self.charged);
        self.guard.settle(&charged, true);
    }

    pub fn wrong(self) {
        drop(self);
    }
}

impl Drop for Attempt {
    fn drop(&mut self) {
        if !self.charged.is_empty() {
            self.guard.settle(&self.charged, false);
        }
    }
}

/// Where a request comes from, as far as counting goes.
pub struct Source {
    near: String,
    wide: Option<String>,
}

impl Source {
    pub fn from_ip(ip: IpAddr) -> Self {
        let near = address_group(ip);
        let wide = match near {
            IpAddr::V6(v6) => {
                let [a, b, c, ..] = v6.segments();
                Some(format!("{a:x}:{b:x}:{c:x}"))
            }
            IpAddr::V4(_) => None,
        };
        Self { near: near.to_string(), wide }
    }

    /// Private access arrives through the server's own forwarder and is kept
    /// apart from the public address it would otherwise share.
    pub fn of(state: &crate::state::AppState, headers: &axum::http::HeaderMap, peer: SocketAddr) -> Self {
        let pipe = state.tailcat.rate_limit_key(headers, &peer);
        if pipe.starts_with("pipe:") {
            return Self { near: pipe, wide: None };
        }
        Self::from_ip(crate::rate_limit::trusted_client_address(headers, peer))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn guard() -> Arc<LoginGuard> {
        Arc::new(LoginGuard::default())
    }

    fn at(ip: &str) -> Source {
        Source::from_ip(ip.parse().unwrap())
    }

    fn wrong(guard: &Arc<LoginGuard>, lanes: Vec<Lane>) -> Result<(), Wait> {
        guard.admit(lanes).map(Attempt::wrong)
    }

    #[test]
    fn five_free_tries_then_growing_waits_and_an_hour_later_all_is_forgotten() {
        let guard = guard();
        let lanes = guard.stranger(&at("192.0.2.1"), "iris");
        for _ in 0..FREE_TRIES {
            assert_eq!(wrong(&guard, lanes.clone()), Ok(()));
        }
        for wait in WAITS.into_iter().chain([900, 900]) {
            assert_eq!(wrong(&guard, lanes.clone()), Err(Wait(wait)));
            guard.skip_time_for_tests(Duration::from_secs(wait));
            assert_eq!(wrong(&guard, lanes.clone()), Ok(()));
        }
        guard.skip_time_for_tests(Duration::from_secs(900 + FORGET_AFTER));
        for _ in 0..FREE_TRIES {
            assert_eq!(wrong(&guard, lanes.clone()), Ok(()));
        }
    }

    #[test]
    fn a_right_password_clears_only_that_persons_count() {
        let guard = guard();
        let (mine, theirs) = (at("192.0.2.1"), at("192.0.2.2"));
        for _ in 0..FREE_TRIES {
            wrong(&guard, guard.stranger(&theirs, "iris")).unwrap();
        }
        for _ in 0..4 {
            wrong(&guard, guard.stranger(&mine, "iris")).unwrap();
        }
        guard.admit(guard.stranger(&mine, "iris")).unwrap().right();
        for _ in 0..FREE_TRIES {
            wrong(&guard, guard.stranger(&mine, "iris")).unwrap();
        }
        assert!(wrong(&guard, guard.stranger(&theirs, "iris")).is_err());
    }

    #[test]
    fn spellings_of_one_name_share_a_count() {
        let guard = guard();
        let source = at("192.0.2.1");
        for typed in ["iris", " Iris ", "@IRIS", "ｉｒｉｓ", "ir\u{200D}is"] {
            wrong(&guard, guard.stranger(&source, typed)).unwrap();
        }
        assert!(wrong(&guard, guard.stranger(&source, "iris")).is_err());
        assert_eq!(guard.len().0, 1);
    }

    #[test]
    fn tries_sent_together_do_not_pass_the_limit_and_a_dropped_one_counts() {
        let guard = guard();
        let lanes = guard.stranger(&at("192.0.2.1"), "iris");
        let held: Vec<_> = (0..FREE_TRIES).map(|_| guard.admit(lanes.clone()).ok().unwrap()).collect();
        assert_eq!(wrong(&guard, lanes.clone()), Err(Wait(1)), "the running tries may still be right");
        drop(held);
        assert_eq!(wrong(&guard, lanes), Err(Wait(30)));
    }

    #[test]
    fn one_ipv6_customer_cannot_multiply_tries_with_addresses() {
        let guard = guard();
        for host in 1..=FREE_TRIES {
            wrong(&guard, guard.stranger(&at(&format!("2001:db8:1:1::{host:x}")), "iris")).unwrap();
        }
        assert!(wrong(&guard, guard.stranger(&at("2001:db8:1:1:ffff::1"), "iris")).is_err());
        for net in 2..=(WIDE_FREE_TRIES - FREE_TRIES + 1) {
            wrong(&guard, guard.stranger(&at(&format!("2001:db8:1:{net:x}::1")), "iris")).unwrap();
        }
        assert_eq!(wrong(&guard, guard.stranger(&at("2001:db8:1:ffff::1"), "iris")), Err(Wait(30)));
        assert_eq!(wrong(&guard, guard.stranger(&at("2001:db8:2:1::1"), "iris")), Ok(()));
        assert_eq!(wrong(&guard, guard.stranger(&at("2001:db8:1:ffff::1"), "leo")), Ok(()));
    }

    #[test]
    fn a_flood_of_made_up_names_is_bounded_and_pushes_nothing_out() {
        let guard = Arc::new(LoginGuard::with_room_for(100, 10));
        let source = at("192.0.2.1");
        let attacked = guard.stranger(&source, "iris");
        for _ in 0..=FREE_TRIES {
            let _ = wrong(&guard, attacked.clone());
        }
        for n in 0..5_000 {
            let _ = wrong(&guard, guard.stranger(&source, &format!("made-up-{n}")));
        }
        assert!(guard.len().0 <= 100);
        assert!(wrong(&guard, attacked).is_err(), "the real attack is still slowed");
        // Known devices have their own room.
        assert_eq!(wrong(&guard, guard.sign_in(1, Some("a"))), Ok(()));
    }

    #[test]
    fn a_full_table_still_slows_a_new_attack_with_short_waits() {
        let guard = Arc::new(LoginGuard::with_room_for(1, 1));
        wrong(&guard, guard.stranger(&at("192.0.2.1"), "leo")).unwrap();
        let mut passed = 0;
        for host in 1..=200 {
            match wrong(&guard, guard.stranger(&at(&format!("198.51.100.{host}")), "iris")) {
                Ok(()) => passed += 1,
                Err(Wait(wait)) => assert!(wait <= OVERFLOW_MAX_WAIT),
            }
        }
        assert_eq!(passed, FREE_TRIES);
    }

    #[test]
    fn clearing_an_account_forgets_its_names_and_its_sign_ins_only() {
        let guard = guard();
        let source = at("192.0.2.1");
        let lanes = [
            guard.stranger(&source, "Iris"),
            guard.stranger(&source, "iris_handle"),
            guard.sign_in(7, Some("a")),
        ];
        let other = [guard.stranger(&source, "leo"), guard.sign_in(8, Some("a"))];
        for lane in lanes.iter().chain(&other) {
            for _ in 0..FREE_TRIES {
                wrong(&guard, lane.clone()).unwrap();
            }
        }
        guard.clear_account(7, &["Iris", "iris_handle"]);
        assert!(lanes.iter().all(|lane| wrong(&guard, lane.clone()).is_ok()));
        assert!(other.iter().all(|lane| wrong(&guard, lane.clone()).is_err()));
    }
}
