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
/// The most counts one network (an IPv4 address or an IPv6 /48) may hold. Its
/// further tries share 256 counts, with waits of at most `SHARED_MAX_WAIT`.
pub const MAX_PER_NETWORK: u32 = 1024;
pub const SHARED_MAX_WAIT: u64 = 30;
/// The most counts kept for strangers, and for signed-in or known devices.
pub const MAX_STRANGERS: usize = 65_536;
pub const MAX_SIGN_INS: usize = 16_384;
/// Where new tries are counted while a table is full, by who tries what.
const OVERFLOW_SLOTS: usize = 4096;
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

/// The count an attempt is charged to.
#[derive(Clone)]
pub struct Lane {
    table: Table,
    key: Fingerprint,
    /// Whose account or typed name this is, so an admin can clear it.
    about: Fingerprint,
    crowded: Option<Crowded>,
    max_wait: u64,
    /// A right password forgets this count, not just its own try.
    own: bool,
}

/// The network a stranger's count belongs to, and the shared count it falls
/// back to when that network holds too many.
#[derive(Clone)]
struct Crowded {
    holder: Fingerprint,
    key: Fingerprint,
}

#[derive(Clone, Copy, Default)]
struct Count {
    about: Fingerprint,
    holder: Option<Fingerprint>,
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
    /// How many counts each network holds.
    held: HashMap<Fingerprint, u32>,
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
    match tries.checked_sub(FREE_TRIES) {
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
        self.recount();
    }

    fn recount(&mut self) {
        self.held.clear();
        for holder in self.strangers.values().filter_map(|count| count.holder) {
            *self.held.entry(holder).or_default() += 1;
        }
    }

    fn let_go(&mut self, holder: Fingerprint) {
        if let Some(held) = self.held.get_mut(&holder) {
            *held -= 1;
            if *held == 0 {
                self.held.remove(&holder);
            }
        }
    }

    /// Whether this count exists already or may still be added.
    fn has_room(&self, lane: &Lane, room: usize) -> bool {
        let table = match lane.table {
            Table::Strangers => &self.strangers,
            Table::SignIns => &self.sign_ins,
        };
        table.contains_key(&lane.key)
            || (table.len() < room
                && lane.crowded.as_ref().is_none_or(|crowded| {
                    self.held.get(&crowded.holder).is_none_or(|held| *held < MAX_PER_NETWORK)
                }))
    }
}

impl LoginGuard {
    pub fn with_room_for(max_strangers: usize, max_sign_ins: usize) -> Self {
        Self {
            counts: Mutex::new(Counts {
                strangers: HashMap::new(),
                sign_ins: HashMap::new(),
                overflow: vec![Count::default(); OVERFLOW_SLOTS],
                held: HashMap::new(),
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

    fn from_address(&self, kind: &[u8], source: &Source, about: Fingerprint) -> Lane {
        let holder = self.fingerprint(&[b"holder", source.holder.as_bytes()]);
        Lane {
            table: Table::Strangers,
            key: self.fingerprint(&[kind, source.near.as_bytes(), &about]),
            about,
            crowded: Some(Crowded {
                holder,
                // 256 shared counts for each network, chosen by name.
                key: self.fingerprint(&[b"crowded", &holder, &about[..1]]),
            }),
            max_wait: u64::MAX,
            own: true,
        }
    }

    /// Somebody at `source` typing the name `typed`. Whether that name exists
    /// plays no part.
    pub fn stranger(&self, source: &Source, typed: &str) -> Lane {
        self.from_address(b"sign-in", source, self.about_name(typed))
    }

    /// Somebody at `source` trying recovery codes.
    pub fn recovery(&self, source: &Source) -> Lane {
        self.from_address(b"recovery", source, self.fingerprint(&[b"recovery"]))
    }

    fn for_account(&self, kind: &[u8], user_id: i64, sign_in: &str) -> Lane {
        let about = self.about_account(user_id);
        Lane {
            table: Table::SignIns,
            key: self.fingerprint(&[kind, &about, sign_in.as_bytes()]),
            about,
            crowded: None,
            max_wait: u64::MAX,
            own: true,
        }
    }

    /// A signed-in session typing its own password: step-up and changing the
    /// password. Tokens from before sign-in ids share one count per account.
    pub fn sign_in(&self, user_id: i64, sign_in: Option<&str>) -> Lane {
        self.for_account(b"session", user_id, sign_in.unwrap_or(""))
    }

    /// Signing in on a device with a proof. Apart from the session's count, so
    /// a copied proof cannot hold up the step-up of somebody signed in.
    pub fn known_device(&self, user_id: i64, sign_in: &str) -> Lane {
        self.for_account(b"device", user_id, sign_in)
    }

    /// One staff member clearing one account's counts. Counted like wrong
    /// passwords: with a stolen admin session, clearing again and again would
    /// otherwise buy endless tries at that account.
    pub fn clearing(&self, actor: i64, target: i64) -> Lane {
        Lane {
            about: self.fingerprint(&[b"clearing"]),
            own: false,
            ..self.for_account(b"clearing", target, &actor.to_string())
        }
    }

    /// Ask to check one password. The try is charged at once, so tries sent
    /// together cannot all slip through; a right password takes it back.
    pub fn admit(self: &Arc<Self>, mut lane: Lane) -> Result<Attempt, Wait> {
        let now = self.now();
        let mut counts = self.lock();
        counts.sweep(now, 60_000);
        let room = match lane.table {
            Table::Strangers => self.max_strangers,
            Table::SignIns => self.max_sign_ins,
        };
        if !counts.has_room(&lane, room) {
            counts.sweep(now, 1_000);
        }
        let mut place = Place::Table(lane.table, lane.key);
        if !counts.has_room(&lane, room) {
            // Nothing running is thrown out. A network that already holds its
            // share of counts gets shared ones, so a flood of made-up names
            // hurts only its own network.
            if let Some(crowded) = lane.crowded.take() {
                lane.key = crowded.key;
                place = Place::Table(lane.table, lane.key);
            }
            lane.max_wait = SHARED_MAX_WAIT;
            lane.own = false;
            if !counts.has_room(&lane, room) {
                let slot = u16::from_le_bytes([lane.key[0], lane.key[1]]) as usize;
                place = Place::Overflow(slot % OVERFLOW_SLOTS);
            }
        }
        if let Some(count) = counts.count(place) {
            if count.checking == 0 && count.forget_at <= now {
                count.tries = 0;
                count.ready_at = 0;
            } else if count.tries >= FREE_TRIES && now < count.ready_at {
                // Only tries still being checked stand in the way: they may
                // well turn out right, so ask again shortly.
                let wait = if count.tries - count.checking < FREE_TRIES {
                    1_000
                } else {
                    count.ready_at - now
                };
                return Err(Wait(wait.div_ceil(1000)));
            }
        } else if let Some(crowded) = &lane.crowded {
            *counts.held.entry(crowded.holder).or_default() += 1;
        }
        let count = match place {
            Place::Table(Table::Strangers, key) => counts.strangers.entry(key).or_default(),
            Place::Table(Table::SignIns, key) => counts.sign_ins.entry(key).or_default(),
            Place::Overflow(slot) => &mut counts.overflow[slot],
        };
        count.about = lane.about;
        count.holder = lane.crowded.as_ref().map(|crowded| crowded.holder);
        count.tries = count.tries.saturating_add(1);
        count.checking += 1;
        charge(count, &lane, now);
        drop(counts);
        Ok(Attempt { guard: Arc::clone(self), charged: Some((lane, place)) })
    }

    /// Forget every count about this account. `names` are what people type for
    /// it: its name and its handle.
    pub fn clear_account(&self, user_id: i64, names: &[&str]) {
        let mut about: Vec<_> = names.iter().map(|name| self.about_name(name)).collect();
        about.push(self.about_account(user_id));
        let mut counts = self.lock();
        counts.strangers.retain(|_, count| !about.contains(&count.about));
        counts.sign_ins.retain(|_, count| !about.contains(&count.about));
        counts.recount();
        for count in &mut counts.overflow {
            if about.contains(&count.about) {
                *count = Count::default();
            }
        }
    }

    fn settle(&self, lane: &Lane, place: Place, right: bool) {
        let now = self.now();
        let mut counts = self.lock();
        if let (true, true, Place::Table(table, key)) = (right, lane.own, place) {
            let gone = match table {
                Table::Strangers => counts.strangers.remove(&key),
                Table::SignIns => counts.sign_ins.remove(&key),
            };
            if let Some(holder) = gone.and_then(|count| count.holder) {
                counts.let_go(holder);
            }
            return;
        }
        // Missing when it was cleared meanwhile: then this try is forgotten
        // as well.
        if let Some(count) = counts.count(place).filter(|count| count.checking > 0) {
            count.checking -= 1;
            if right {
                count.tries = count.tries.saturating_sub(1);
                count.ready_at = now;
            } else {
                charge(count, lane, now);
            }
        }
        if right || lane.table != Table::Strangers {
            return;
        }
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
                "Somebody is guessing passwords: at least {ATTACK_NOTICE} wrong ones for the same name within an hour. The tries are being slowed down."
            );
        }
    }
}

fn charge(count: &mut Count, lane: &Lane, now: u64) {
    count.ready_at = now + wait_for(count.tries, lane) * 1000;
    count.forget_at = count.ready_at + FORGET_AFTER * 1000;
}

/// A password that may be checked now. Dropping it (the caller hung up) leaves
/// the try counted.
pub struct Attempt {
    guard: Arc<LoginGuard>,
    charged: Option<(Lane, Place)>,
}

impl Attempt {
    pub fn right(mut self) {
        if let Some((lane, place)) = self.charged.take() {
            self.guard.settle(&lane, place, true);
        }
    }

    pub fn wrong(self) {
        drop(self);
    }
}

impl Drop for Attempt {
    fn drop(&mut self) {
        if let Some((lane, place)) = self.charged.take() {
            self.guard.settle(&lane, place, false);
        }
    }
}

/// Where a request comes from, as far as counting goes.
pub struct Source {
    near: String,
    /// The network whose share of the table a count here uses: one customer
    /// may own a whole IPv6 /48.
    holder: String,
}

impl Source {
    pub fn from_ip(ip: IpAddr) -> Self {
        let near = address_group(ip);
        let holder = match near {
            IpAddr::V6(v6) => {
                let [a, b, c, ..] = v6.segments();
                format!("{a:x}:{b:x}:{c:x}")
            }
            IpAddr::V4(v4) => v4.to_string(),
        };
        Self { near: near.to_string(), holder }
    }

    /// Private access arrives through the server's own forwarder and is kept
    /// apart from the public address it would otherwise share.
    pub fn of(state: &crate::state::AppState, headers: &axum::http::HeaderMap, peer: SocketAddr) -> Self {
        let pipe = state.tailcat.rate_limit_key(headers, &peer);
        if pipe.starts_with("pipe:") {
            return Self { near: pipe.clone(), holder: pipe };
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

    fn wrong(guard: &Arc<LoginGuard>, lanes: Lane) -> Result<(), Wait> {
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
    fn one_ipv6_network_is_one_address_and_its_neighbours_are_not_held_up() {
        let guard = guard();
        for host in 1..=FREE_TRIES {
            wrong(&guard, guard.stranger(&at(&format!("2001:db8:1:1::{host:x}")), "iris")).unwrap();
        }
        assert!(wrong(&guard, guard.stranger(&at("2001:db8:1:1:ffff::1"), "iris")).is_err());
        assert_eq!(wrong(&guard, guard.stranger(&at("2001:db8:1:2::1"), "iris")), Ok(()));
    }

    #[test]
    fn a_whole_48_runs_out_of_fresh_counts() {
        let guard = guard();
        let mut passed = 0;
        for net in 0..=0xffff_u32 {
            passed += wrong(&guard, guard.stranger(&at(&format!("2001:db8:1:{net:x}::1")), "iris")).is_ok() as u32;
        }
        // The networks with a count of their own, then one shared count.
        assert_eq!(passed, MAX_PER_NETWORK + FREE_TRIES);
        assert_eq!(wrong(&guard, guard.stranger(&at("2001:db8:2:1::1"), "iris")), Ok(()));
    }

    #[test]
    fn a_network_gets_its_room_back_after_right_passwords_clearing_and_time() {
        let guard = guard();
        let source = at("192.0.2.1");
        for n in 0..3_000 {
            guard.admit(guard.stranger(&source, &format!("person-{n}"))).ok().unwrap().right();
        }
        assert_eq!(guard.len().0, 0);
        assert!(guard.lock().held.is_empty());
        for n in 0..MAX_PER_NETWORK {
            wrong(&guard, guard.stranger(&source, &format!("made-up-{n}"))).unwrap();
        }
        guard.clear_account(1, &["made-up-0"]);
        assert_eq!(guard.lock().held.values().sum::<u32>(), MAX_PER_NETWORK - 1);
        guard.skip_time_for_tests(Duration::from_secs(FORGET_AFTER + 60));
        wrong(&guard, guard.stranger(&source, "iris")).unwrap();
        assert_eq!(guard.len().0, 1);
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
    fn a_full_table_still_slows_each_stranger_with_short_waits() {
        let guard = Arc::new(LoginGuard::with_room_for(1, 1));
        wrong(&guard, guard.stranger(&at("192.0.2.1"), "leo")).unwrap();
        let mut passed = 0;
        for _ in 0..200 {
            match wrong(&guard, guard.stranger(&at("198.51.100.1"), "iris")) {
                Ok(()) => passed += 1,
                Err(Wait(wait)) => assert!(wait <= SHARED_MAX_WAIT),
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
