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
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Wrong tries before the first wait.
pub const FREE_TRIES: u32 = 5;
/// The wait after each further wrong try, in seconds; the last one repeats.
pub const WAITS: [u64; 6] = [30, 60, 120, 240, 480, 900];
/// A count is forgotten this long after its last wait ended.
pub const FORGET_AFTER: u64 = 3600;
/// The most counts one network (an IPv4 address or an IPv6 /48) may hold. Its
/// further tries share 256 counts, with waits of at most `SHARED_MAX_WAIT`.
pub const MAX_PER_NETWORK: u32 = 1024;
/// The same for each size of IPv6 block, because nobody can tell whether a
/// customer owns a /64 or a whole /48. Each block has sixteen times the
/// addresses of the one before and twice the room, so nobody can use up more
/// than half of the next bigger one, where their neighbours are.
const V6_BLOCKS: [(u32, u32); 5] = [(64, 64), (60, 128), (56, 256), (52, 512), (48, MAX_PER_NETWORK)];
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

/// The most password checks at once for one address or one account. Everybody
/// else's stand in between, so one flood holds others up for a moment only.
const CHECKS_EACH: usize = 2;
/// How long a try waits for its turn before it is told to come back.
const TURN_WAIT: Duration = Duration::from_secs(8);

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
    /// The networks whose room a new count here takes, smallest first.
    networks: Vec<Network>,
    /// Whose checks wait behind one another.
    line: u64,
    max_wait: u64,
    /// A right password forgets this count, not just its own try.
    own: bool,
}

#[derive(Clone, Copy)]
struct Network {
    id: u64,
    room: u32,
}

#[derive(Clone, Copy, Default)]
struct Count {
    about: Fingerprint,
    /// The networks it takes room of; 0 is none.
    networks: [u64; V6_BLOCKS.len()],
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
    held: HashMap<u64, u32>,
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Right,
    Wrong,
    /// The server was too busy to look at the password.
    Unchecked,
}

/// A password check keeps a processor busy for a quarter of a second. These
/// keep a flood of them from taking every processor.
struct Checks {
    strangers: Arc<Semaphore>,
    /// Signed-in and known devices, so strangers cannot hold them up.
    known: Arc<Semaphore>,
    lines: Mutex<HashMap<u64, Arc<Semaphore>>>,
    for_strangers: usize,
}

/// Held while a password is being checked.
pub struct Turn {
    _all: OwnedSemaphorePermit,
    _line: OwnedSemaphorePermit,
}

pub struct LoginGuard {
    counts: Mutex<Counts>,
    checks: Checks,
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
        self.forget(|count| count.checking == 0 && count.forget_at <= now);
    }

    fn forget(&mut self, gone: impl Fn(&Count) -> bool) {
        let mut freed = vec![];
        for table in [&mut self.strangers, &mut self.sign_ins] {
            table.retain(|_, count| {
                let keep = !gone(count);
                if !keep {
                    freed.push(count.networks);
                }
                keep
            });
        }
        for networks in freed {
            self.let_go(networks);
        }
    }

    fn remove(&mut self, table: Table, key: &Fingerprint) {
        let gone = match table {
            Table::Strangers => self.strangers.remove(key),
            Table::SignIns => self.sign_ins.remove(key),
        };
        if let Some(count) = gone {
            self.let_go(count.networks);
        }
    }

    fn let_go(&mut self, networks: [u64; V6_BLOCKS.len()]) {
        for id in networks.into_iter().filter(|id| *id != 0) {
            if let Some(held) = self.held.get_mut(&id) {
                *held -= 1;
                if *held == 0 {
                    self.held.remove(&id);
                }
            }
        }
    }

    /// Where a try is counted: on its own, or, without room for one more
    /// count, on one it shares with others.
    fn place(&self, lane: &Lane, room: usize) -> Place {
        let table = match lane.table {
            Table::Strangers => &self.strangers,
            Table::SignIns => &self.sign_ins,
        };
        let own = Place::Table(lane.table, lane.key);
        if table.contains_key(&lane.key) {
            return own;
        }
        let full = |network: &&Network| self.held.get(&network.id).is_some_and(|held| *held >= network.room);
        match lane.networks.iter().find(full) {
            // 256 shared counts for each full network, chosen by name. The
            // smallest full one, so whoever filled it shares with themselves.
            Some(network) => Place::Overflow(
                network.id.wrapping_add(lane.about[0].into()) as usize % OVERFLOW_SLOTS,
            ),
            None if table.len() >= room => Place::Overflow(
                u16::from_le_bytes([lane.key[0], lane.key[1]]) as usize % OVERFLOW_SLOTS,
            ),
            None => own,
        }
    }
}

impl LoginGuard {
    pub fn with_room_for(max_strangers: usize, max_sign_ins: usize) -> Self {
        let processors = std::thread::available_parallelism().map_or(1, usize::from);
        let for_strangers = (processors - 1).max(1);
        Self {
            checks: Checks {
                strangers: Arc::new(Semaphore::new(for_strangers)),
                known: Arc::new(Semaphore::new((processors / 2).max(1))),
                lines: Mutex::default(),
                for_strangers,
            },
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

    /// How many strangers' passwords are being checked at this moment.
    pub fn checks_running(&self) -> usize {
        self.checks.for_strangers - self.checks.strangers.available_permits()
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

    /// Shorter, never 0.
    fn id(&self, parts: &[&[u8]]) -> u64 {
        let [a, b, c, d, e, f, g, h, ..] = self.fingerprint(parts);
        u64::from_le_bytes([a, b, c, d, e, f, g, h]) | 1
    }

    fn about_name(&self, typed: &str) -> Fingerprint {
        let key = wabidb::projections::users::login_name_key(typed);
        self.fingerprint(&[b"name", key.as_bytes()])
    }

    fn about_account(&self, user_id: i64) -> Fingerprint {
        self.fingerprint(&[b"account", &user_id.to_le_bytes()])
    }

    /// Somebody at `source` typing the name `typed`. Whether that name exists
    /// plays no part.
    pub fn stranger(&self, source: &Source, typed: &str) -> Lane {
        let about = self.about_name(typed);
        Lane {
            table: Table::Strangers,
            key: self.fingerprint(&[b"sign-in", source.near.as_bytes(), &about]),
            about,
            networks: source
                .networks
                .iter()
                .map(|(name, room)| Network { id: self.id(&[b"network", name.as_bytes()]), room: *room })
                .collect(),
            line: self.id(&[b"line", source.near.as_bytes()]),
            max_wait: u64::MAX,
            own: true,
        }
    }

    fn for_account(&self, kind: &[u8], user_id: i64, sign_in: &str) -> Lane {
        let about = self.about_account(user_id);
        Lane {
            table: Table::SignIns,
            key: self.fingerprint(&[kind, &about, sign_in.as_bytes()]),
            about,
            networks: vec![],
            line: self.id(&[b"line", &about]),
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
        let mut place = counts.place(&lane, room);
        if matches!(place, Place::Overflow(_)) {
            counts.sweep(now, 1_000);
            place = counts.place(&lane, room);
        }
        if matches!(place, Place::Overflow(_)) {
            // Nothing running is thrown out. A network that already holds its
            // share of counts gets shared ones, so a flood of made-up names
            // hurts only its own network.
            lane.networks.clear();
            lane.max_wait = SHARED_MAX_WAIT;
            lane.own = false;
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
        } else {
            for network in &lane.networks {
                *counts.held.entry(network.id).or_default() += 1;
            }
        }
        let count = match place {
            Place::Table(Table::Strangers, key) => counts.strangers.entry(key).or_default(),
            Place::Table(Table::SignIns, key) => counts.sign_ins.entry(key).or_default(),
            Place::Overflow(slot) => &mut counts.overflow[slot],
        };
        count.about = lane.about;
        for (id, network) in count.networks.iter_mut().zip(&lane.networks) {
            *id = network.id;
        }
        count.tries = count.tries.saturating_add(1);
        count.checking += 1;
        charge(count, &lane, now);
        drop(counts);
        Ok(Attempt { guard: Arc::clone(self), charged: Some((lane, place)), checked: false })
    }

    /// Wait until this caller's password may take a processor. `None` when
    /// that takes too long. Never call it while holding a lock.
    pub async fn turn(&self, lane: &Lane) -> Option<Turn> {
        let line = {
            let mut lines = self.checks.lines.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if lines.len() >= 1_000 {
                lines.retain(|_, line| Arc::strong_count(line) > 1);
            }
            Arc::clone(lines.entry(lane.line).or_insert_with(|| Arc::new(Semaphore::new(CHECKS_EACH))))
        };
        let all = match lane.table {
            Table::Strangers => &self.checks.strangers,
            Table::SignIns => &self.checks.known,
        };
        tokio::time::timeout(TURN_WAIT, async {
            // Its own line first: whoever floods waits there, not in front of others.
            let line = line.acquire_owned().await.ok()?;
            let all = Arc::clone(all).acquire_owned().await.ok()?;
            Some(Turn { _all: all, _line: line })
        })
        .await
        .ok()
        .flatten()
    }

    /// Forget every count about this account. `names` are what people type for
    /// it: its name and its handle.
    pub fn clear_account(&self, user_id: i64, names: &[&str]) {
        let mut about: Vec<_> = names.iter().map(|name| self.about_name(name)).collect();
        about.push(self.about_account(user_id));
        let mut counts = self.lock();
        counts.forget(|count| about.contains(&count.about));
        for count in &mut counts.overflow {
            if about.contains(&count.about) {
                *count = Count::default();
            }
        }
    }

    fn settle(&self, lane: &Lane, place: Place, outcome: Outcome) {
        let now = self.now();
        let mut counts = self.lock();
        let mut done = outcome == Outcome::Right && lane.own;
        if !done {
            // Missing when it was cleared meanwhile: then this try is
            // forgotten as well.
            if let Some(count) = counts.count(place).filter(|count| count.checking > 0) {
                count.checking -= 1;
                if outcome == Outcome::Wrong {
                    charge(count, lane, now);
                } else {
                    count.tries = count.tries.saturating_sub(1);
                    count.ready_at = now;
                    done = count.tries == 0;
                }
            }
        }
        if let (true, Place::Table(table, key)) = (done, place) {
            counts.remove(table, &key);
        }
        if outcome != Outcome::Wrong || lane.table != Table::Strangers {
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

/// A password that may be checked once it is its turn. Dropping it before that
/// takes the try back; afterwards it stays counted.
pub struct Attempt {
    guard: Arc<LoginGuard>,
    charged: Option<(Lane, Place)>,
    checked: bool,
}

impl Attempt {
    /// Wait for this try's turn. From then on it counts, whatever happens.
    pub async fn turn(&mut self) -> Option<Turn> {
        let turn = match &self.charged {
            Some((lane, _)) => self.guard.turn(lane).await,
            None => None,
        };
        self.checked |= turn.is_some();
        turn
    }

    pub fn right(mut self) {
        self.settle(Outcome::Right);
    }

    pub fn wrong(mut self) {
        self.settle(Outcome::Wrong);
    }

    fn settle(&mut self, outcome: Outcome) {
        if let Some((lane, place)) = self.charged.take() {
            self.guard.settle(&lane, place, outcome);
        }
    }
}

impl Drop for Attempt {
    fn drop(&mut self) {
        self.settle(if self.checked { Outcome::Wrong } else { Outcome::Unchecked });
    }
}

/// Where a request comes from, as far as counting goes.
pub struct Source {
    near: String,
    /// The networks it is part of, smallest first, and how many counts each
    /// may hold.
    networks: Vec<(String, u32)>,
}

impl Source {
    pub fn from_ip(ip: IpAddr) -> Self {
        let near = address_group(ip);
        let networks = match near {
            IpAddr::V6(v6) => V6_BLOCKS
                .iter()
                .map(|(bits, room)| {
                    let block = u128::from(v6) >> (128 - bits) << (128 - bits);
                    (format!("{}/{bits}", std::net::Ipv6Addr::from(block)), *room)
                })
                .collect(),
            IpAddr::V4(v4) => vec![(v4.to_string(), MAX_PER_NETWORK)],
        };
        Self { near: near.to_string(), networks }
    }

    /// Private access arrives through the server's own forwarder and is kept
    /// apart from the public address it would otherwise share.
    pub fn of(state: &crate::state::AppState, headers: &axum::http::HeaderMap, peer: SocketAddr) -> Self {
        let pipe = state.tailcat.rate_limit_key(headers, &peer);
        if pipe.starts_with("pipe:") {
            return Self { near: pipe.clone(), networks: vec![(pipe, MAX_PER_NETWORK)] };
        }
        Self::from_ip(crate::rate_limit::trusted_client_address(headers, peer))
    }

    /// The home a visitor comes from, for the hourly limits on new accounts:
    /// one IPv4 address, one IPv6 /64, or private access as a whole.
    pub fn home(state: &crate::state::AppState, headers: &axum::http::HeaderMap, peer: SocketAddr) -> String {
        Self::of(state, headers, peer).near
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
        drop(held.into_iter().map(|mut attempt| { attempt.checked = true; attempt }).collect::<Vec<_>>());
        assert_eq!(wrong(&guard, lanes), Err(Wait(30)));
    }

    #[test]
    fn a_try_dropped_before_its_turn_is_taken_back() {
        let guard = guard();
        let lane = guard.stranger(&at("192.0.2.1"), "iris");
        for _ in 0..3 * FREE_TRIES {
            drop(guard.admit(lane.clone()).ok().unwrap());
        }
        assert_eq!(guard.len().0, 0);
        assert!(guard.lock().held.is_empty());
        for _ in 0..FREE_TRIES {
            wrong(&guard, lane.clone()).unwrap();
        }
        guard.skip_time_for_tests(Duration::from_secs(30));
        drop(guard.admit(lane.clone()).ok().unwrap());
        assert_eq!(wrong(&guard, lane.clone()), Ok(()), "the turn after the wait was not used up");
        assert_eq!(wrong(&guard, lane), Err(Wait(60)));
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
        // The networks with a count of their own, then one shared count for
        // each block that is full: two /52s and the /48 itself.
        assert_eq!(guard.len().0 as u32, MAX_PER_NETWORK);
        assert!((MAX_PER_NETWORK + FREE_TRIES..=MAX_PER_NETWORK + 3 * FREE_TRIES).contains(&passed), "{passed}");
        assert_eq!(wrong(&guard, guard.stranger(&at("2001:db8:2:1::1"), "iris")), Ok(()));
    }

    #[test]
    fn whoever_owns_an_ipv6_block_leaves_room_in_every_bigger_one() {
        // For each size of block: somebody floods it, and the nearest
        // neighbour outside it still gets a count of their own.
        for (bits, neighbour) in [(64, 0x0001), (60, 0x0010), (56, 0x0100), (52, 0x1000), (48, 0)] {
            let guard = guard();
            for n in 0..5_000_u32 {
                let part = n.wrapping_mul(0x9e37) & ((1 << (64 - bits)) - 1) & 0xffff;
                let _ = wrong(&guard, guard.stranger(&at(&format!("2001:db8:1:{part:x}::1")), &format!("made-up-{n}")));
            }
            let room = V6_BLOCKS.iter().find(|block| block.0 == bits).unwrap().1;
            assert_eq!(guard.len().0 as u32, room, "/{bits}");
            let near = if bits == 48 { "2001:db8:2::1".into() } else { format!("2001:db8:1:{neighbour:x}::1") };
            wrong(&guard, guard.stranger(&at(&near), "iris")).unwrap();
            assert_eq!(guard.len().0 as u32, room + 1, "/{bits}");
        }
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
