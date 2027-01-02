//! Wabi Tailcat addon — private-access transport for family/friend instances.
//!
//! Runs `tailcat serve <pipe_port>` as a subprocess (Lore external-binary
//! pattern) and a loopback tagging forwarder (see `forwarder.rs`). The pipe
//! is transport-only: Wabi auth always gates membership. Settings persist
//! under `<data_dir>/tailcat/` and apply hot — a config change bounces only
//! the listener subprocess, never wabi-server (design invariants in
//! docs/plans/2026-09-01-tailcat-private-access.md).
//!
//! Deliberate deviations from the mesh pattern (documented in the plan doc):
//! - runtime-gated, unconditionally compiled (like mesh) so one binary serves
//!   both postures;
//! - config is file+audit-log backed, NOT env vars — no restart ever required.

pub mod forwarder;
pub mod invited;
pub mod store;
mod tied;

use std::collections::{BTreeSet, HashMap};
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rand::RngCore;
use serde::Serialize;
use tokio::process::Command;
use tokio::sync::{watch, Mutex, Notify, RwLock};
use tracing::{error, info, warn};

pub use invited::{InvitedAddress, InvitedKey, InvitedKeys};
use store::KEYS_UNREADABLE;
use tied::{Heard, Tied};
pub use store::{AuditEntry, MemberKeyRecord, PersistedSettings, TailcatStore};

/// Env override for the tailcat binary path (bootstrap only; everything else
/// is runtime config). Defaults to `tailcat` on PATH.
pub const BINARY_ENV: &str = "WABI_TAILCAT_BINARY";

/// Optional env pointing at a self-hosted DERP map JSON (passed to the
/// listener as `--derpmap-url`). Bootstrap-level infra config, like the
/// binary path. See docs/deployment/DERP_SELF_HOST_GUIDE.md.
pub const DERPMAP_ENV: &str = "WABI_TAILCAT_DERPMAP_URL";

/// Set to `1`, private access stays shut after this start although it is switched
/// on. The desktop app sets it while nobody but the person at the computer is let
/// in; what was chosen stays saved. Switching it on again opens it.
pub const HOLD_ENV: &str = "WABI_TAILCAT_HOLD";

/// A client whose connections just stop answering waits a long time before it
/// looks. So they are closed first, and this is how long the program has to say so.
const GOODBYE: Duration = Duration::from_millis(150);

/// After this long without an address the admin page says so.
const ADDRESS_LATE: Duration = Duration::from_secs(10);
const NO_ADDRESS: &str = "listener started but produced no address within 10s";

/// A listener that ended sooner than this did not work: the next one waits
/// longer, so that a program that cannot run is not started again and again.
const WORKED: Duration = Duration::from_secs(60);

/// How long a stopping server waits for both listeners to end.
const LAST_WAIT: Duration = Duration::from_secs(3);

/// Refusal when the accounts behind a device key changed between a caller's
/// rank check and the write.
pub const KEYS_CHANGED: &str = "Device keys changed; reload and try again";

/// Refusal when a device key is already registered to another account. The
/// same text whoever holds the key (member, guest, bot, blocked or not), so
/// it reveals no account and no kind of account.
pub const DEVICE_KEY_HELD: &str = "This computer's key is already registered to another account on this server. Ask the server owner or an admin to forget the old key, then register again.";

/// The computers one account may have here, and how many of them may be new within an
/// hour. Each new one starts the members' listener again.
const DEVICES_EACH: usize = 10;
const NEW_DEVICES_AN_HOUR: usize = 5;
/// All of them stand in the program's command line: 32,000 characters on Windows, and
/// 128 KiB for one argument on Linux.
const DEVICES_IN_ALL: usize = if cfg!(windows) { 400 } else { 1600 };
/// The last quarter is for whoever has no device here yet.
const ROOM_FOR_MORE: usize = DEVICES_IN_ALL / 4 * 3;
/// The longest name of a device, in characters.
const LABEL_MAX: usize = 100;
/// The shortest time between two restarts for new devices. Whoever comes meanwhile waits
/// for the next one: each restart makes everybody dial anew.
const GATHER: Duration = Duration::from_secs(20);

/// First wait before a key owner whose account could not be read while the
/// listener started is checked again; each later wait doubles, up to
/// `OWNER_RECHECK_MAX`.
const OWNER_RECHECK_FIRST: Duration = Duration::from_secs(30);
const OWNER_RECHECK_MAX: Duration = Duration::from_secs(300);

/// Start of the `lastError` text when key owners could not be checked.
const UNCHECKED_OWNERS_PREFIX: &str = "Could not check the account for";
/// Start of the `lastError` text when more devices are allowed than fit.
const TOO_MANY_PREFIX: &str = "Private access has no room for";

/// Whether the account holding a device key may use private access (owner's
/// answer 13: registered members only). The server installs the check; the
/// add-on knows nothing about guests or bots.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyOwnerVerdict {
    Accepted,
    /// Refused, with a short reason for the admin view (`guest`, `bot`,
    /// `no_account`, `banned`, `inactive`).
    Refused(&'static str),
    /// The account could not be read; treated like a refusal.
    Unknown(String),
}

/// Answers whether a key owner (by user id) is accepted on the pipe.
pub type KeyOwnerCheck =
    Arc<dyn Fn(i64) -> Pin<Box<dyn Future<Output = KeyOwnerVerdict> + Send>> + Send + Sync>;

/// Answers whether a user id is the server owner. Asked only while keys.json
/// cannot be read, so the owner's devices stay on.
pub type ServerOwnerCheck =
    Arc<dyn Fn(i64) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

/// The listener's `--allow` list, and how many otherwise allowed device keys
/// were left off because their owner's account could not be read.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AllowList {
    pub keys: String,
    pub unchecked_keys: usize,
    /// keys.json could not be read: `keys` holds only the owner's devices as
    /// last seen in it.
    pub keys_unreadable: bool,
    /// Accepted devices there was no room for (`DEVICES_IN_ALL`), the newest ones.
    pub left_out: BTreeSet<String>,
}

impl AllowList {
    /// What is wrong with this list, for the admin status.
    fn to_say(&self) -> Option<String> {
        self.incomplete().or_else(|| {
            let n = self.left_out.len();
            let devices = if n == 1 { "device" } else { "devices" };
            (n > 0).then(|| format!("{TOO_MANY_PREFIX} {n} {devices}: {DEVICES_IN_ALL} fit, and the newest ones wait outside. Forget or block some that nobody uses"))
        })
    }

    /// Something could not be read, so the list has to be worked out again
    /// later; the text says what, for the admin status.
    fn incomplete(&self) -> Option<String> {
        if self.keys_unreadable && self.keys.is_empty() {
            // After a start with the damaged file not even the owner's are known.
            Some(format!("{KEYS_UNREADABLE}; no device can connect"))
        } else if self.keys_unreadable {
            Some(format!("{KEYS_UNREADABLE}; only the owner's devices stay on"))
        } else {
            (self.unchecked_keys > 0).then(|| unchecked_owners_message(self.unchecked_keys))
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusSnapshot {
    pub enabled: bool,
    pub running: bool,
    pub address: Option<String>,
    pub pipe_port: u16,
    pub server_port: u16,
    pub binary_path: String,
    pub binary_version: Option<String>,
    pub keys: Vec<MemberKeyRecord>,
    /// keys.json could not be read, so `keys` is empty although it may not be.
    pub keys_unreadable: bool,
    pub last_error: Option<String>,
    pub started_at: Option<String>,
}

#[derive(Debug, Default)]
struct Inner {
    /// Configured state (persisted). `running` tracks the subprocess.
    wanted: bool,
    running: bool,
    listener_generation: u64,
    address: Option<String>,
    last_error: Option<String>,
    started_at: Option<String>,
    binary_version: Option<String>,
    binary_version_checked: bool,
    /// The `--allow` list the running listener was started with.
    running_allow: Option<String>,
    /// The devices that list has no room for.
    left_out: BTreeSet<String>,
    /// A re-check of unreadable key owners is scheduled (at most one).
    owner_recheck_active: bool,
}

impl Inner {
    /// Says what is wrong with the list, or takes it back. Any other fault stays.
    fn say_about(&mut self, allow: &AllowList) {
        self.left_out = allow.left_out.clone();
        let about_the_list = [UNCHECKED_OWNERS_PREFIX, KEYS_UNREADABLE, TOO_MANY_PREFIX];
        if self.last_error.as_deref().is_none_or(|said| about_the_list.iter().any(|one| said.starts_with(one))) {
            self.last_error = allow.to_say();
        }
    }
}

pub struct TailcatManager {
    server_port: u16,
    binary_path: PathBuf,
    store: TailcatStore,
    /// Startup-generated secret shared with the tagging forwarder. Never
    /// leaves the process; public clients cannot forge pipe identity.
    pipe_auth_token: String,
    inner: RwLock<Inner>,
    rebounce: Notify,
    /// A device was added. Unlike `rebounce`, which also takes devices away, this may wait.
    more_devices: Notify,
    gather_ms: AtomicU64,
    tasks: tokio::sync::OnceCell<()>,
    shutdown_tx: std::sync::OnceLock<watch::Sender<bool>>,
    /// What keeps the two listeners, for `shutdown` to wait for.
    keepers: std::sync::Mutex<Vec<tokio::task::JoinHandle<()>>>,
    changes: Mutex<()>,
    forwarder: Mutex<Option<(watch::Sender<bool>, tokio::task::JoinHandle<()>)>>,
    key_owner_check: std::sync::OnceLock<KeyOwnerCheck>,
    server_owner_check: std::sync::OnceLock<ServerOwnerCheck>,
    /// The device keys as last read from keys.json, for the owner's devices
    /// while the file cannot be read.
    last_keys: std::sync::Mutex<Vec<MemberKeyRecord>>,
    /// The log says once that keys.json cannot be read.
    keys_reported: AtomicBool,
    /// First wait before an unreadable key owner is checked again, in ms.
    owner_recheck_delay_ms: AtomicU64,
    /// Runs `recheck_key_owners` one at a time and holds the allow list the
    /// restart it asked for will use, until `spawn_listener` works out its
    /// list (it does so under this lock and clears it). Lock order: this
    /// before `inner`.
    recheck_lock: Mutex<Option<String>>,
    /// How many times `recheck_key_owners` was called.
    recheck_requests: AtomicU64,
    /// Ends the members' open connections, right before their listener starts again.
    hang_up: Arc<Notify>,
    /// The door for people with an invitation (`invited.rs`).
    invited: invited::Invited,
}

impl TailcatManager {
    pub fn new(server_port: u16, data_dir: &Path) -> Arc<Self> {
        let binary_path = std::env::var(BINARY_ENV)
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("tailcat"));
        Arc::new(Self {
            server_port,
            binary_path,
            store: TailcatStore::new(data_dir),
            pipe_auth_token: new_token(),
            inner: RwLock::new(Inner::default()),
            rebounce: Notify::new(),
            more_devices: Notify::new(),
            gather_ms: AtomicU64::new(GATHER.as_millis() as u64),
            tasks: tokio::sync::OnceCell::new(),
            shutdown_tx: std::sync::OnceLock::new(),
            keepers: std::sync::Mutex::default(),
            changes: Mutex::new(()),
            forwarder: Mutex::new(None),
            key_owner_check: std::sync::OnceLock::new(),
            server_owner_check: std::sync::OnceLock::new(),
            last_keys: std::sync::Mutex::new(Vec::new()),
            keys_reported: AtomicBool::new(false),
            owner_recheck_delay_ms: AtomicU64::new(OWNER_RECHECK_FIRST.as_millis() as u64),
            recheck_lock: Mutex::new(None),
            recheck_requests: AtomicU64::new(0),
            hang_up: Arc::default(),
            invited: invited::Invited::new(),
        })
    }

    /// Install the account check that decides whose device keys reach the
    /// listener and who gets the address. Set once; later calls are ignored.
    /// With no check installed every key owner is accepted.
    pub fn set_key_owner_check(&self, check: KeyOwnerCheck) {
        let _ = self.key_owner_check.set(check);
    }

    /// Install the check that says who the server owner is. Set once.
    pub fn set_server_owner_check(&self, check: ServerOwnerCheck) {
        let _ = self.server_owner_check.set(check);
    }

    /// The device keys that may count for access, and whether keys.json could
    /// not be read. While it cannot, only the owner's devices as last seen in
    /// it count, with every block that was on them.
    async fn keys_for_access(&self) -> (Vec<MemberKeyRecord>, bool) {
        match self.store.try_load_keys() {
            Ok(keys) => {
                self.keys_reported.store(false, Ordering::Relaxed);
                *self.last_keys.lock().unwrap_or_else(|e| e.into_inner()) = keys.clone();
                (keys, false)
            }
            Err(e) => {
                // Asked at every connection; said once until it reads well again.
                if !self.keys_reported.swap(true, Ordering::Relaxed) {
                    error!(
                        "[tailcat] {e}. Nobody new can use private access: at most the owner's devices that were already known stay on. \
                         Restore tailcat/keys.json from a backup, or remove it and register the devices again. \
                         The private access panel in Server Center shows this too"
                    );
                }
                let mut known = self
                    .last_keys
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let mut owners = HashMap::new();
                for key in &known {
                    if let std::collections::hash_map::Entry::Vacant(slot) =
                        owners.entry(key.user_id)
                    {
                        slot.insert(match self.server_owner_check.get() {
                            Some(check) => check(key.user_id).await,
                            None => false,
                        });
                    }
                }
                // Blocks count whoever holds them, as in `allow_list`.
                known.retain(|k| !k.allowed || owners.get(&k.user_id) == Some(&true));
                (known, true)
            }
        }
    }

    fn save_keys(&self, keys: &[MemberKeyRecord]) -> anyhow::Result<()> {
        self.store.save_keys(keys)?;
        *self.last_keys.lock().unwrap_or_else(|e| e.into_inner()) = keys.to_vec();
        Ok(())
    }

    async fn key_owner_verdict(&self, user_id: i64) -> KeyOwnerVerdict {
        match self.key_owner_check.get() {
            Some(check) => check(user_id).await,
            None => KeyOwnerVerdict::Accepted,
        }
    }

    /// The key owner's standing for the admin view: "member", "guest",
    /// "bot", "no_account", "banned", "inactive" or "unknown".
    pub async fn key_owner_access(&self, user_id: i64) -> &'static str {
        match self.key_owner_verdict(user_id).await {
            KeyOwnerVerdict::Accepted => "member",
            KeyOwnerVerdict::Refused(reason) => reason,
            KeyOwnerVerdict::Unknown(_) => "unknown",
        }
    }

    /// Test-only: shorten the first wait before an unreadable key owner is
    /// checked again (30 seconds otherwise). Later waits still double up to
    /// five minutes.
    #[doc(hidden)]
    pub fn set_owner_recheck_delay_for_tests(&self, delay: Duration) {
        self.owner_recheck_delay_ms
            .store(delay.as_millis().max(1) as u64, Ordering::Relaxed);
    }

    /// Test-only: shorten the time between two restarts for new devices.
    #[doc(hidden)]
    pub fn set_gather_time_for_tests(&self, time: Duration) {
        self.gather_ms.store(time.as_millis() as u64, Ordering::Relaxed);
    }

    /// Test-only: the in-process forwarder token (never exposed via HTTP).
    #[doc(hidden)]
    pub fn pipe_auth_token_for_tests(&self) -> &str {
        &self.pipe_auth_token
    }

    #[doc(hidden)]
    pub fn invited_token_for_tests(&self) -> &str {
        self.invited.token()
    }

    pub fn pipe_port(&self) -> u16 {
        self.store
            .load_settings()
            .pipe_port
            .unwrap_or(self.server_port.saturating_add(1).max(1))
    }

    /// Load persisted state and start tasks if the pipe should run. Called
    /// once from main; also implicitly via mutations in tests.
    pub async fn init(self: &Arc<Self>) {
        let settings = self.store.load_settings();
        let on = settings.enabled && std::env::var(HOLD_ENV).as_deref() != Ok("1");
        self.inner.write().await.wanted = on;
        if on {
            info!("[tailcat] enabled in persisted settings; starting listener");
        }
        self.ensure_tasks().await;
        if on {
            self.rebounce.notify_one();
        }
    }

    /// Process shutdown, not a persisted user setting change. Stop the monitor
    /// and its owned child without disabling private access on the next launch.
    pub async fn shutdown(&self) {
        // Nobody comes in any more, but the port is let go only after the program has ended.
        if let Some((stop, _)) = &*self.forwarder.lock().await {
            let _ = stop.send(true);
        }
        // Cut off without a word, the members' apps only notice after half a minute.
        if self.inner.read().await.running {
            tokio::time::sleep(GOODBYE).await;
        }
        if let Some(tx) = self.shutdown_tx.get() {
            let _ = tx.send(true);
            let keepers = std::mem::take(&mut *self.keepers.lock().unwrap_or_else(|e| e.into_inner()));
            let until = tokio::time::Instant::now() + LAST_WAIT;
            for keeper in keepers {
                let _ = tokio::time::timeout_at(until, keeper).await;
            }
        }
        self.stop_forwarder().await;
    }

    /// Spawn the forwarder + monitor exactly once.
    async fn ensure_tasks(self: &Arc<Self>) {
        self.tasks
            .get_or_init(|| async {
                let (tx, rx) = watch::channel(false);
                let _ = self.shutdown_tx.set(tx);
                let folder = self.store.dir().to_path_buf();
                let _ = tokio::task::spawn_blocking(move || tied::end_leftovers(&folder)).await;
                if let Err(e) = self.replace_forwarder(None).await {
                    self.set_running(
                        false,
                        Some(format!("Private-access port could not be bound: {e}")),
                    )
                    .await;
                }
                let keepers = [
                    tokio::spawn(Self::invited_task(self.clone(), rx.clone())),
                    tokio::spawn(Self::monitor_task(self.clone(), rx)),
                ];
                self.keepers.lock().unwrap_or_else(|e| e.into_inner()).extend(keepers);
            })
            .await;
    }

    async fn stop_forwarder(&self) {
        if let Some((stop, mut task)) = self.forwarder.lock().await.take() {
            let _ = stop.send(true);
            drop(stop);
            if tokio::time::timeout(std::time::Duration::from_secs(2), &mut task)
                .await
                .is_err()
            {
                task.abort();
            }
        }
    }

    async fn replace_forwarder(
        self: &Arc<Self>,
        listeners: Option<Vec<tokio::net::TcpListener>>,
    ) -> anyhow::Result<()> {
        let listeners = match listeners {
            Some(listeners) => listeners,
            None => forwarder::on_this_computer(self.pipe_port()).await?,
        };
        let before = self.forwarder.lock().await.replace(self.forward(listeners));
        if let Some((stop, _)) = before {
            let _ = stop.send(true);
            // The program that runs now hands over to that port until it has ended.
            let generation = self.inner.read().await.listener_generation;
            let manager = self.clone();
            tokio::spawn(async move {
                while manager.listens_as(generation).await {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                drop(stop);
            });
        }
        Ok(())
    }

    fn forward(&self, listeners: Vec<tokio::net::TcpListener>) -> (watch::Sender<bool>, tokio::task::JoinHandle<()>) {
        let (stop, rx) = watch::channel(false);
        let target = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), self.server_port);
        let token = self.pipe_auth_token.clone();
        let hang_up = self.hang_up.clone();
        let task = tokio::spawn(async move {
            if let Err(e) = forwarder::run_gated(listeners, target, token, None, hang_up, rx).await {
                warn!("[tailcat] forwarder stopped: {e}");
            }
        });
        (stop, task)
    }

    /// The port may have been taken when the server started. Held throughout, so
    /// a change of the port is never undone by this.
    async fn mend_forwarder(&self) -> anyhow::Result<()> {
        let mut forwarder = self.forwarder.lock().await;
        if forwarder.as_ref().is_some_and(|(_, task)| !task.is_finished()) {
            return Ok(());
        }
        let listeners = forwarder::on_this_computer(self.pipe_port())
            .await
            .map_err(|e| anyhow::anyhow!("Private-access port could not be bound: {e}"))?;
        *forwarder = Some(self.forward(listeners));
        Ok(())
    }

    /// Change only this instance's Wabi pipe. Other LAN services are never targets.
    pub async fn set_pipe_port(
        self: &Arc<Self>,
        port: u16,
        actor: i64,
    ) -> anyhow::Result<StatusSnapshot> {
        let _change = self.changes.lock().await;
        anyhow::ensure!(
            port >= 1024 && port != self.server_port,
            "Choose a port from 1024 to 65535 distinct from the Wabi server port"
        );
        self.ensure_tasks().await;
        if port == self.pipe_port() {
            return Ok(self.status().await);
        }
        // Reserve before changing saved settings; a conflict leaves the current pipe intact.
        let listeners = forwarder::on_this_computer(port).await?;
        let mut settings = self.store.load_settings();
        anyhow::ensure!(
            settings.invited_port != Some(port),
            "This port is used for invitations. Choose another one"
        );
        settings.pipe_port = Some(port);
        self.store.save_settings(&settings)?;
        self.replace_forwarder(Some(listeners)).await?;
        self.store
            .append_audit(actor, "pipe-port-change", Some(port.to_string()));
        self.inner.write().await.address = None;
        self.rebounce.notify_one();
        Ok(self.status().await)
    }

    pub async fn set_key_allowed(
        self: &Arc<Self>,
        key_id: &str,
        allowed: bool,
        actor: i64,
    ) -> anyhow::Result<()> {
        self.set_key_allowed_checked(key_id, allowed, None, actor).await
    }

    /// `set_key_allowed`, refused when the accounts holding this device
    /// identity are no longer `expected_owners` (the set the caller checked).
    pub async fn set_key_allowed_for(
        self: &Arc<Self>,
        key_id: &str,
        allowed: bool,
        expected_owners: &BTreeSet<i64>,
        actor: i64,
    ) -> anyhow::Result<()> {
        self.set_key_allowed_checked(key_id, allowed, Some(expected_owners), actor)
            .await
    }

    async fn set_key_allowed_checked(
        self: &Arc<Self>,
        key_id: &str,
        allowed: bool,
        expected_owners: Option<&BTreeSet<i64>>,
        actor: i64,
    ) -> anyhow::Result<()> {
        let _change = self.changes.lock().await;
        let mut keys = self.store.try_load_keys()?;
        if let Some(expected) = expected_owners {
            // A missing key falls through to the "No such device key" refusal below.
            if let Some(owners) = identity_owners(&keys, key_id) {
                anyhow::ensure!(owners == *expected, KEYS_CHANGED);
            }
        }
        let identity = keys
            .iter()
            .find(|k| k.id == key_id)
            .map(|k| canonical_key(&k.public_key))
            .ok_or_else(|| anyhow::anyhow!("No such device key"))?;
        for key in keys
            .iter_mut()
            .filter(|k| canonical_key(&k.public_key) == identity)
        {
            key.allowed = allowed;
        }
        self.save_keys(&keys)?;
        self.store.append_audit(
            actor,
            if allowed { "key-allow" } else { "key-block" },
            Some(key_id.to_string()),
        );
        self.bounce_if_wanted().await;
        Ok(())
    }

    async fn monitor_task(self: Arc<Self>, mut shutdown: watch::Receiver<bool>) {
        let mut child: Option<Tied> = None;
        let mut consecutive_failures: u32 = 0;
        // Listeners in a row that ended too soon, and when this one began.
        let mut ended_early: u32 = 0;
        let mut began = std::time::Instant::now();
        // When the next restart for new devices is due, and when the last one was.
        let mut due: Option<tokio::time::Instant> = None;
        let mut gathered: Option<tokio::time::Instant> = None;
        loop {
            if *shutdown.borrow() {
                if let Some(mut c) = child.take() {
                    c.end().await;
                }
                break;
            }
            // No listener runs here, so a restart asked for up to now is answered
            // by what follows: whoever asks has saved the change first, and
            // everything is read again below. Left standing, the request would
            // stop the new listener at once and start it a second time. This has
            // to come before `wanted` is read: a switch-off that arrives in
            // between must keep its request, or the listener would stay on.
            if child.is_none() {
                tokio::select! {
                    biased;
                    _ = self.rebounce.notified() => {}
                    _ = std::future::ready(()) => {}
                }
                tokio::select! {
                    biased;
                    _ = self.more_devices.notified() => {}
                    _ = std::future::ready(()) => {}
                }
                due = None;
            }
            let wanted = self.inner.read().await.wanted;
            if !wanted {
                if let Some(mut c) = child.take() {
                    c.end().await;
                }
                self.set_running(false, None).await;
                tokio::select! {
                    _ = self.rebounce.notified() => {},
                    _ = shutdown.changed() => {},
                }
                continue;
            }
            if child.is_none() {
                let started = tokio::select! {
                    started = self.spawn_listener() => started,
                    _ = shutdown.changed() => continue,
                };
                match started {
                    Ok(c) => {
                        child = Some(c);
                        began = std::time::Instant::now();
                        consecutive_failures = 0;
                    }
                    Err(e) => {
                        self.set_running(false, Some(e.to_string())).await;
                        let delay = std::time::Duration::from_secs(
                            (1u64 << consecutive_failures.min(5)).min(30),
                        );
                        // While a server has invitations out but no device yet, this
                        // is how it stands for days: said a few times is enough.
                        if consecutive_failures <= 5 {
                            warn!("[tailcat] listener spawn failed ({e}); retrying in {delay:?}");
                        }
                        tokio::select! {
                            _ = tokio::time::sleep(delay) => {},
                            _ = self.rebounce.notified() => {},
                            _ = self.more_devices.notified() => {},
                            _ = shutdown.changed() => {},
                        }
                        consecutive_failures += 1;
                        continue;
                    }
                }
            }
            // Own the child across the select to satisfy the borrow checker.
            let mut c = child.take().expect("child");
            tokio::select! {
                _ = shutdown.changed() => {
                    c.end().await;
                    break;
                }
                _ = self.rebounce.notified() => self.end_listener(&mut c).await,
                _ = self.more_devices.notified() => {
                    let now = tokio::time::Instant::now();
                    let gather = Duration::from_millis(self.gather_ms.load(Ordering::Relaxed));
                    due.get_or_insert_with(|| gathered.map_or(now, |last| now.max(last + gather)));
                    child = Some(c);
                }
                _ = tokio::time::sleep_until(due.unwrap_or_else(tokio::time::Instant::now)), if due.is_some() => {
                    gathered = Some(tokio::time::Instant::now());
                    self.end_listener(&mut c).await;
                }
                status = c.wait() => {
                    let error = match status {
                        Ok(code) => format!("listener exited: {code}"),
                        Err(e) => e.to_string(),
                    };
                    if began.elapsed() >= WORKED {
                        ended_early = 0;
                    }
                    let delay = Duration::from_secs((1u64 << ended_early.min(5)).min(30));
                    if ended_early <= 5 {
                        warn!("[tailcat] {error}; starting it again in {delay:?}");
                    }
                    ended_early += 1;
                    self.set_running(false, Some(error)).await;
                    tokio::select! {
                        _ = tokio::time::sleep(delay) => {},
                        _ = self.rebounce.notified() => {},
                        _ = self.more_devices.notified() => {},
                        _ = shutdown.changed() => {},
                    }
                }
            }
        }
        self.set_running(false, None).await;
    }

    /// Ends the members' listener so that the next one starts with fresh settings (the
    /// list of devices, the port).
    async fn end_listener(&self, listener: &mut Tied) {
        if self.inner.read().await.wanted {
            self.hang_up.notify_one();
            tokio::time::sleep(GOODBYE).await;
        }
        listener.end().await;
        self.set_running(false, None).await;
    }

    fn cannot_start(&self, error: std::io::Error) -> anyhow::Error {
        anyhow::anyhow!(
            "failed to spawn {} (set {BINARY_ENV} to override): {error}",
            self.binary_path.display(),
        )
    }

    /// Flags MUST precede positional args (tailcat rejects "--allow=..." after
    /// the port: it parses as a service name and exits).
    fn serve_command(&self, own_key: &Path, allow: &str, port: u16) -> Command {
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("serve").arg("--json").arg(key_argument(own_key)).arg(format!("--allow={allow}"));
        cmd.args(own_relays().map(|url| format!("--derpmap-url={url}")));
        cmd.arg(port.to_string());
        cmd
    }

    /// This server's own key for one of its two listeners, made at the first
    /// start. Without one the program takes a new key, and so a new address, at
    /// every start: whoever was given the old one never gets in again. The relay
    /// is part of the address too, so it is chosen once; with another list of
    /// relays (`DERPMAP_ENV`) there is another key.
    async fn listener_key(&self, name: &str) -> anyhow::Result<PathBuf> {
        let file = match own_relays() {
            None => format!("{name}.private.json"),
            Some(url) => {
                // FNV-1a: the name has to be the same after every update.
                let hash = url.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
                format!("{name}-{hash:016x}.private.json")
            }
        };
        let path = self.store.dir().join(file);
        match std::fs::read(&path) {
            Ok(saved) if serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(&saved).is_ok() => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            // Never replaced by itself: with another key everybody is shut out.
            _ => anyhow::bail!(
                "The key of this server's private address cannot be read: {}. Put it back from a backup. Without one, move the file away: \
                 the server then gets a new address, and everybody has to connect again",
                path.display()
            ),
        }
        std::fs::create_dir_all(self.store.dir())?;
        // Made beside it and moved, so that half a key never stands there.
        let fresh = self.store.dir().join(format!("{name}.{}.new.private.json", uuid::Uuid::new_v4()));
        let mut cmd = Command::new(&self.binary_path);
        cmd.arg("genkey").arg(key_argument(&fresh)).arg("--fixed-region");
        cmd.args(own_relays().map(|url| format!("--derpmap-url={url}")));
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
        let made = tokio::time::timeout(Duration::from_secs(20), cmd.status()).await;
        let result = match made {
            Ok(Ok(status)) if status.success() && fresh.is_file() => keep_for_good(&fresh, &path).map_err(Into::into),
            Ok(Err(error)) => Err(self.cannot_start(error)),
            _ => Err(anyhow::anyhow!("No relay could be reached to make this server's private address. Is the internet connection on?")),
        };
        if result.is_err() {
            let _ = std::fs::remove_file(&fresh);
        }
        result.map(|()| path)
    }

    async fn spawn_listener(self: &Arc<Self>) -> anyhow::Result<Tied> {
        self.probe_binary_version().await;
        let addr_file = self.store.dir().join("addr.txt");
        let _ = std::fs::remove_file(&addr_file);
        // Before the lock: the first one asks the relays, which takes a while.
        let own_key = self.listener_key("door").await?;

        // Held until the running list is recorded, so a re-check sees either
        // the restart it asked for still to come or the list it started with.
        let mut pending_recheck = self.recheck_lock.lock().await;
        let allow = self.allow_list().await;
        *pending_recheck = None;
        // Nothing to allow because owner checks failed, not because no device
        // is registered: say so. Still refuse to start; the monitor's spawn
        // backoff retries the check.
        if let Some(reason) = allow.incomplete().filter(|_| allow.keys.is_empty()) {
            anyhow::bail!(reason);
        }
        anyhow::ensure!(
            !allow.keys.is_empty(),
            "No allowed device keys. Register or allow a device before connecting."
        );
        self.mend_forwarder().await?;
        let mut cmd = self.serve_command(&own_key, &allow.keys, self.pipe_port());
        cmd.env("TAILCAT_ADDR_FILE", &addr_file);

        let mut child = Tied::start(cmd, Heard::Errors).await.map_err(|e| self.cannot_start(e))?;
        if let Some(stderr) = child.errors() {
            tokio::spawn(async move {
                use tokio::io::{AsyncBufReadExt, BufReader};
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    tracing::debug!("[tailcat-listener] {line}");
                }
            });
        }

        let started = chrono::Utc::now().to_rfc3339();
        let generation = {
            let mut inner = self.inner.write().await;
            inner.listener_generation += 1;
            inner.running = true;
            inner.started_at = Some(started);
            // Owners whose account could not be read are left off; say so.
            inner.last_error = allow.to_say();
            inner.left_out = allow.left_out.clone();
            inner.address = None;
            inner.running_allow = Some(allow.keys.clone());
            if allow.incomplete().is_some() {
                self.schedule_owner_recheck(&mut inner);
            }
            inner.listener_generation
        };
        drop(pending_recheck);

        // Status and `/connect` have the address as soon as the program says it. On a
        // weak line that takes longer than `ADDRESS_LATE`: said as a fault then, and
        // still waited for while this listener lives, because nothing else asks again.
        let manager = Arc::downgrade(self);
        tokio::spawn(async move {
            let began = std::time::Instant::now();
            let mut late = false;
            loop {
                let Some(m) = manager.upgrade() else { return };
                if !m.listens_as(generation).await {
                    return;
                }
                if let Ok(raw) = tokio::fs::read_to_string(&addr_file).await {
                    let trimmed = raw.trim().to_string();
                    if trimmed.starts_with("tc") {
                        m.publish_listener_result(generation, Some(trimmed)).await;
                        return;
                    }
                }
                if !late && began.elapsed() > ADDRESS_LATE {
                    late = true;
                    m.publish_listener_result(generation, None).await;
                }
                drop(m);
                tokio::time::sleep(Duration::from_millis(if late { 1000 } else { 100 })).await;
            }
        });
        Ok(child)
    }

    /// Toggle the pipe. Hot: bounces only the listener subprocess; disabling
    /// is an immediate kill-switch. Audited.
    pub async fn set_enabled(
        self: &Arc<Self>,
        enabled: bool,
        actor: i64,
    ) -> anyhow::Result<StatusSnapshot> {
        let _change = self.changes.lock().await;
        let mut settings = self.store.load_settings();
        // Every invitation for another house asks for it. What runs already is left
        // alone: a restart would hang up on the friends who are inside.
        if enabled && settings.enabled && self.runs_with_todays_list().await {
            self.invitations_changed();
            return Ok(self.status().await);
        }
        settings.enabled = enabled;
        self.store.save_settings(&settings)?;
        self.store
            .append_audit(actor, if enabled { "enable" } else { "disable" }, None);
        self.inner.write().await.wanted = enabled;
        self.ensure_tasks().await;
        self.rebounce.notify_one();
        self.invitations_changed();

        // Give the monitor a moment to reflect the transition in status.
        for _ in 0..30 {
            let snap = self.status().await;
            if snap.running == enabled {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        Ok(self.status().await)
    }

    /// Register a client public key for a member (idempotent per
    /// user+key; label updates allowed). Audited. The listener takes it in with its
    /// next restart for new devices (`GATHER`): `address_for` says nothing before that.
    pub async fn register_key(
        self: &Arc<Self>,
        user_id: i64,
        public_key: String,
        label: Option<String>,
    ) -> anyhow::Result<MemberKeyRecord> {
        let _change = self.changes.lock().await;
        let key = device_key(&public_key)?;
        let label: Option<String> = label.map(|label| label.chars().take(LABEL_MAX).collect());
        let mut keys = self.store.try_load_keys()?;
        if let Some(existing) = keys
            .iter_mut()
            .find(|k| k.user_id == user_id && canonical_key(&k.public_key) == key)
        {
            let before = existing.label.clone();
            existing.label = label.or_else(|| before.clone());
            let updated = existing.clone();
            if updated.label != before {
                self.save_keys(&keys)?;
                self.store
                    .append_audit(user_id, "key-label-update", Some(key.clone()));
            }
            // A friend whose signal broke off registers once more: that is no reason to
            // hang up on everybody, unless the listener runs with another list than today's.
            if !self.runs_with_todays_list().await {
                self.take_in_more().await;
            }
            return Ok(updated);
        }
        anyhow::ensure!(
            !keys.iter().any(|k| canonical_key(&k.public_key) == key),
            DEVICE_KEY_HELD
        );
        let an_hour_ago = chrono::Utc::now().timestamp() - 3600;
        let is_new = |k: &&MemberKeyRecord| {
            chrono::DateTime::parse_from_rfc3339(&k.created_at).is_ok_and(|at| at.timestamp() > an_hour_ago)
        };
        let mine = || keys.iter().filter(|k| k.user_id == user_id);
        anyhow::ensure!(
            mine().count() < DEVICES_EACH,
            "This account has {DEVICES_EACH} computers with private access already. Ask the server owner or an admin to forget one"
        );
        anyhow::ensure!(
            mine().filter(is_new).count() < NEW_DEVICES_AN_HOUR,
            "This account got {NEW_DEVICES_AN_HOUR} new computers within an hour. Try again in an hour"
        );
        let room = if mine().next().is_none() { DEVICES_IN_ALL } else { ROOM_FOR_MORE };
        // Only devices that may come in take room. Asked when it matters: it looks up every account.
        let full = keys.len() >= room && {
            let allow = self.allow_list().await;
            allow.keys.split(',').filter(|key| !key.is_empty()).count() + allow.unchecked_keys >= room
        };
        anyhow::ensure!(
            !full,
            "This server has no room for another computer with private access. Ask the server owner or an admin to forget some"
        );
        let record = MemberKeyRecord {
            allowed: true,
            id: uuid::Uuid::new_v4().to_string(),
            user_id,
            public_key: key.clone(),
            label,
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        keys.push(record.clone());
        self.save_keys(&keys)?;
        self.store.append_audit(user_id, "key-register", Some(key));
        self.take_in_more().await;
        Ok(record)
    }

    /// Revoke one key (admin action). Audited. Hot allow-list update.
    pub async fn revoke_key(self: &Arc<Self>, key_id: &str, actor: i64) -> anyhow::Result<()> {
        self.revoke_key_checked(key_id, None, actor).await
    }

    /// `revoke_key`, refused when the key's account is no longer the one in
    /// `expected_owners` or its access is no longer `expected_allowed` (what
    /// the caller checked).
    pub async fn revoke_key_for(
        self: &Arc<Self>,
        key_id: &str,
        expected_owners: &BTreeSet<i64>,
        expected_allowed: bool,
        actor: i64,
    ) -> anyhow::Result<()> {
        self.revoke_key_checked(
            key_id,
            Some((expected_owners, expected_allowed)),
            actor,
        )
        .await
    }

    async fn revoke_key_checked(
        self: &Arc<Self>,
        key_id: &str,
        expected: Option<(&BTreeSet<i64>, bool)>,
        actor: i64,
    ) -> anyhow::Result<()> {
        let _change = self.changes.lock().await;
        let mut keys = self.store.try_load_keys()?;
        if let Some((owners, allowed)) = expected {
            // A missing key falls through to the "no such key" refusal below.
            if let Some(key) = keys.iter().find(|k| k.id == key_id) {
                anyhow::ensure!(
                    *owners == BTreeSet::from([key.user_id]) && key.allowed == allowed,
                    KEYS_CHANGED
                );
            }
        }
        let before = keys.len();
        keys.retain(|k| k.id != key_id);
        if keys.len() == before {
            anyhow::bail!("no such key: {key_id}");
        }
        self.save_keys(&keys)?;
        self.store
            .append_audit(actor, "key-revoke", Some(key_id.to_string()));
        self.bounce_if_wanted().await;
        Ok(())
    }

    /// Whether this account has a registered device. While keys.json cannot be
    /// read only the server owner's are known; for others it is an error.
    pub async fn has_registered_key(&self, user_id: i64) -> anyhow::Result<bool> {
        let (keys, unreadable) = self.keys_for_access().await;
        let found = keys.iter().any(|k| k.user_id == user_id && (k.allowed || !unreadable));
        anyhow::ensure!(found || !unreadable, KEYS_UNREADABLE);
        Ok(found)
    }

    /// An error while keys.json cannot be read, so a missing key is not
    /// mistaken for one that was never there.
    pub fn check_keys_readable(&self) -> anyhow::Result<()> {
        self.store.try_load_keys().map(|_| ())
    }

    pub fn keys(&self) -> Vec<MemberKeyRecord> {
        self.store.load_keys()
    }

    /// The account that registered one device key.
    pub fn key_owner(&self, key_id: &str) -> Option<i64> {
        self.store
            .load_keys()
            .iter()
            .find(|k| k.id == key_id)
            .map(|k| k.user_id)
    }

    /// Every account holding a key with the same device identity as `key_id`
    /// (the keys a block or re-allow of `key_id` changes).
    pub fn key_identity_owners(&self, key_id: &str) -> Option<BTreeSet<i64>> {
        identity_owners(&self.store.load_keys(), key_id)
    }

    /// Connection info for a member: the address blob iff the pipe is
    /// enabled AND that member has at least one registered key. While the running
    /// listener does not know one of their devices yet, there is no address: dialled
    /// now it would turn that device away. One there is no room for holds up no other.
    /// The account check runs first, before the state lock is taken; only an
    /// accepted owner gets the address.
    pub async fn address_for(&self, user_id: i64) -> Option<String> {
        if self.key_owner_verdict(user_id).await != KeyOwnerVerdict::Accepted {
            return None;
        }
        let keys = self.keys_for_access().await.0;
        let inner = self.inner.read().await;
        if !inner.wanted {
            return None;
        }
        let same = |a: &MemberKeyRecord, b: &MemberKeyRecord| canonical_key(&a.public_key) == canonical_key(&b.public_key);
        let mut mine = keys
            .iter()
            .filter(|k| k.user_id == user_id && k.allowed)
            .filter(|k| !keys.iter().any(|other| !other.allowed && same(other, k)))
            .filter(|k| !inner.left_out.contains(&canonical_key(&k.public_key)))
            .peekable();
        mine.peek()?;
        let running: BTreeSet<&str> = inner.running_allow.as_deref().unwrap_or_default().split(',').collect();
        if !mine.all(|k| running.contains(canonical_key(&k.public_key).as_str())) {
            return None;
        }
        inner.address.clone()
    }

    pub async fn status(&self) -> StatusSnapshot {
        self.probe_binary_version().await;
        let keys = self.store.try_load_keys();
        let inner = self.inner.read().await;
        StatusSnapshot {
            enabled: inner.wanted,
            running: inner.running,
            address: inner.address.clone(),
            pipe_port: self.pipe_port(),
            server_port: self.server_port,
            binary_path: self.binary_path.display().to_string(),
            binary_version: inner.binary_version.clone(),
            keys_unreadable: keys.is_err(),
            keys: keys.unwrap_or_default(),
            last_error: inner.last_error.clone(),
            started_at: inner.started_at.clone(),
        }
    }

    /// Audit tail (admin visibility).
    pub fn audit_tail(&self, limit: usize) -> Vec<AuditEntry> {
        self.store.read_audit(limit)
    }

    /// Whether a request came through the members' door, so from a registered device.
    pub fn came_as_member(&self, headers: &http::HeaderMap, peer: &std::net::SocketAddr) -> bool {
        peer.ip().is_loopback()
            && headers
                .get(forwarder::PIPE_AUTH_HEADER)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v == self.pipe_auth_token)
    }

    /// Stable IP bucket for the authenticated loopback transport, scoped
    /// separately from public ingress. The forwarder has no remote member
    /// identity: its ephemeral source port must never reset a creation quota.
    /// Untrusted or malformed tags fall back to the physical peer IP.
    pub fn rate_limit_key(&self, headers: &http::HeaderMap, peer: &std::net::SocketAddr) -> String {
        // Whoever holds an invitation shares a count with the others who do, never
        // with the members.
        if self.came_invited(headers, peer) {
            return "pipe:invited".into();
        }
        if self.came_as_member(headers, peer) {
            if let Some(client) = headers
                .get(forwarder::PIPE_CLIENT_HEADER)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<std::net::SocketAddr>().ok())
            {
                // Both of this computer's own addresses are one (`on_this_computer`).
                let ip = if client.ip().is_loopback() { Ipv4Addr::LOCALHOST.into() } else { client.ip() };
                return format!("pipe:{ip}");
            }
        }
        peer.ip().to_string()
    }

    async fn listens_as(&self, generation: u64) -> bool {
        let inner = self.inner.read().await;
        inner.running && inner.listener_generation == generation
    }

    // A reader belongs to one child, not the manager's entire lifetime. The
    // existing state lock makes ownership validation and publication indivisible.
    async fn publish_listener_result(&self, generation: u64, address: Option<String>) {
        let mut inner = self.inner.write().await;
        if !inner.wanted || !inner.running || inner.listener_generation != generation {
            return;
        }
        match address {
            Some(address) => {
                inner.address = Some(address);
                inner.last_error.take_if(|error| *error == *NO_ADDRESS);
            }
            // What is wrong already says more, and does not go away with the address.
            None => {
                inner.last_error.get_or_insert_with(|| NO_ADDRESS.into());
            }
        }
    }

    async fn set_running(&self, running: bool, err: Option<String>) {
        let mut inner = self.inner.write().await;
        inner.running = running;
        if !running {
            inner.address = None;
            inner.started_at = None;
            inner.running_allow = None;
        }
        if err.is_some() {
            inner.last_error = err;
        }
    }

    async fn bounce_if_wanted(self: &Arc<Self>) {
        if self.inner.read().await.wanted {
            self.ensure_tasks().await;
            self.rebounce.notify_one();
        }
    }

    /// `bounce_if_wanted` for what only adds devices: it waits for its turn.
    async fn take_in_more(self: &Arc<Self>) {
        if self.inner.read().await.wanted {
            self.ensure_tasks().await;
            self.more_devices.notify_one();
        }
    }

    /// How many times `recheck_key_owners` was called.
    pub fn recheck_requests(&self) -> u64 {
        self.recheck_requests.load(Ordering::SeqCst)
    }

    /// Work out the accepted list again now (for example after a server ban
    /// is saved or lifted) and restart the listener only if it would change.
    /// Re-checks run one at a time. While a restart one of them asked for
    /// has not yet worked out its list, a later re-check only records its
    /// list: that restart reads the accounts afresh, so two quick re-checks
    /// restart the listener at most once. Never writes keys.json or the
    /// audit log.
    pub async fn recheck_key_owners(self: &Arc<Self>) {
        self.recheck_requests.fetch_add(1, Ordering::SeqCst);
        let mut pending = self.recheck_lock.lock().await;
        if !self.inner.read().await.wanted {
            return;
        }
        let allow = self.allow_list().await;
        if pending.is_some() {
            // A requested restart has not yet worked out its list; it will
            // read every account after this point.
            *pending = Some(allow.keys);
            return;
        }
        let changed = {
            let inner = self.inner.read().await;
            match (&inner.running_allow, inner.running) {
                (Some(running), true) => *running != allow.keys,
                _ => !allow.keys.is_empty(),
            }
        };
        if !changed {
            // Something could not be read and nothing restarts now: for a ban
            // just lifted, that person's devices would otherwise stay off.
            let mut inner = self.inner.write().await;
            if inner.running {
                inner.say_about(&allow);
                if allow.incomplete().is_some() {
                    self.schedule_owner_recheck(&mut inner);
                }
            }
        } else {
            info!("[tailcat] key owner re-check changed the allow list; restarting listener");
            *pending = Some(allow.keys);
            self.ensure_tasks().await;
            self.rebounce.notify_one();
        }
    }

    fn schedule_owner_recheck(self: &Arc<Self>, inner: &mut Inner) {
        if !inner.owner_recheck_active {
            inner.owner_recheck_active = true;
            tokio::spawn(Self::owner_recheck_task(Arc::downgrade(self)));
        }
    }

    /// Checks again, after a wait that starts at `owner_recheck_delay_ms` and
    /// doubles up to `OWNER_RECHECK_MAX`, whether key owners whose account
    /// could not be read when the listener started can be read now. The
    /// listener restarts only when the allow list would change, so a re-check
    /// never drops connected members for nothing. Stops once every owner
    /// resolves, or when the listener stops, is disabled or shuts down.
    /// Started only by `schedule_owner_recheck`, which keeps it to one at a time.
    async fn owner_recheck_task(manager: std::sync::Weak<Self>) {
        let (mut delay, mut shutdown) = match manager.upgrade() {
            Some(m) => (
                Duration::from_millis(m.owner_recheck_delay_ms.load(Ordering::Relaxed)),
                m.shutdown_tx.get().map(|tx| tx.subscribe()),
            ),
            None => return,
        };
        loop {
            let stopping = match shutdown.as_mut() {
                Some(rx) => tokio::select! {
                    _ = tokio::time::sleep(delay) => *rx.borrow(),
                    _ = rx.changed() => true,
                },
                None => {
                    tokio::time::sleep(delay).await;
                    false
                }
            };
            let Some(m) = manager.upgrade() else { return };
            if owner_recheck_should_stop(&mut *m.inner.write().await, stopping) {
                return;
            }
            // Outside the lock: this reads accounts.
            let allow = m.allow_list().await;
            let mut inner = m.inner.write().await;
            if owner_recheck_should_stop(&mut inner, false) {
                return;
            }
            let changed = inner.running_allow.as_deref() != Some(allow.keys.as_str());
            if changed {
                info!("[tailcat] key owner re-check changed the allow list; restarting listener");
                m.rebounce.notify_one();
            }
            if allow.incomplete().is_none() {
                // A restart sets lastError afresh.
                if !changed {
                    inner.say_about(&allow);
                }
                inner.owner_recheck_active = false;
                return;
            }
            drop(inner);
            delay = next_recheck_delay(delay);
        }
    }

    /// Whether a restart of the listener would change nothing.
    async fn runs_with_todays_list(&self) -> bool {
        let allow = self.allow_list().await;
        let inner = self.inner.read().await;
        inner.wanted && inner.running && inner.running_allow.as_deref() == Some(allow.keys.as_str())
    }

    /// Blocked devices come from ALL keys, whoever holds them; allowed keys
    /// reach the list only when their owner is accepted. An owner whose
    /// account could not be read is left off too (counted in
    /// `unchecked_keys`). keys.json is never rewritten here.
    async fn allow_list(&self) -> AllowList {
        let (keys, keys_unreadable) = self.keys_for_access().await;
        let blocked: std::collections::HashSet<_> = keys
            .iter()
            .filter(|k| !k.allowed)
            .map(|k| canonical_key(&k.public_key))
            .collect();
        let mut verdicts: HashMap<i64, KeyOwnerVerdict> = HashMap::new();
        for key in keys.iter().filter(|k| k.allowed) {
            if !verdicts.contains_key(&key.user_id) {
                let verdict = self.key_owner_verdict(key.user_id).await;
                if let KeyOwnerVerdict::Unknown(reason) = &verdict {
                    warn!(
                        "[tailcat] could not check account {} for private access: {reason}",
                        key.user_id
                    );
                }
                verdicts.insert(key.user_id, verdict);
            }
        }
        let (mut unchecked_keys, mut left_out) = (0, BTreeSet::new());
        let mut allowed = BTreeSet::new();
        let mut waiting: Vec<_> = keys.iter().filter(|k| k.allowed).collect();
        // There can be too many: blocked ones took no room and were allowed again. A list
        // that is too long for the command line would shut out everybody. So whoever was
        // here first stays, and the server's owner comes before all.
        if waiting.len() > DEVICES_IN_ALL {
            if let Some(is_owner) = self.server_owner_check.get() {
                let mut owners = BTreeSet::new();
                for &user_id in verdicts.keys() {
                    if is_owner(user_id).await {
                        owners.insert(user_id);
                    }
                }
                waiting.sort_by_key(|k| !owners.contains(&k.user_id));
            }
        }
        for key in waiting {
            let canonical = canonical_key(&key.public_key);
            if blocked.contains(&canonical) {
                continue;
            }
            match verdicts.get(&key.user_id) {
                Some(KeyOwnerVerdict::Accepted) if allowed.len() < DEVICES_IN_ALL || allowed.contains(&canonical) => {
                    allowed.insert(canonical);
                }
                Some(KeyOwnerVerdict::Accepted) => {
                    left_out.insert(canonical);
                }
                Some(KeyOwnerVerdict::Unknown(_)) => unchecked_keys += 1,
                _ => {}
            }
        }
        AllowList {
            keys: allowed.into_iter().collect::<Vec<_>>().join(","),
            unchecked_keys,
            keys_unreadable,
            left_out,
        }
    }

    /// One-time `tailcat version` probe so the admin panel can say whether
    /// the binary is actually present/working.
    async fn probe_binary_version(&self) {
        {
            let inner = self.inner.read().await;
            if inner.binary_version_checked {
                return;
            }
        }
        let version = Command::new(&self.binary_path)
            .arg("version")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        let mut inner = self.inner.write().await;
        inner.binary_version = version;
        inner.binary_version_checked = true;
    }
}

/// Whether the timed re-check must end. Decides and clears the "one is
/// running" flag in the same step, so a listener that starts meanwhile either
/// keeps this re-check or starts its own.
fn owner_recheck_should_stop(inner: &mut Inner, stopping: bool) -> bool {
    let stop = stopping || !inner.wanted || !inner.running;
    if stop {
        inner.owner_recheck_active = false;
    }
    stop
}

fn next_recheck_delay(prev: Duration) -> Duration {
    prev.saturating_mul(2).min(OWNER_RECHECK_MAX)
}

fn unchecked_owners_message(n: usize) -> String {
    match n {
        1 => format!("{UNCHECKED_OWNERS_PREFIX} 1 device key"),
        n => format!("{UNCHECKED_OWNERS_PREFIX} {n} device keys"),
    }
}

fn identity_owners(keys: &[MemberKeyRecord], key_id: &str) -> Option<BTreeSet<i64>> {
    let identity = keys
        .iter()
        .find(|k| k.id == key_id)
        .map(|k| canonical_key(&k.public_key))?;
    Some(
        keys.iter()
            .filter(|k| canonical_key(&k.public_key) == identity)
            .map(|k| k.user_id)
            .collect(),
    )
}

fn new_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

/// The operator's own list of relays, if there is one.
fn own_relays() -> Option<String> {
    std::env::var(DERPMAP_ENV).ok().map(|url| url.trim().to_string()).filter(|url| !url.is_empty())
}

/// Gives a finished file its name, so that it is still there after a power cut.
fn keep_for_good(fresh: &Path, path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(fresh, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::OpenOptions::new().write(true).open(fresh)?.sync_all()?;
    std::fs::rename(fresh, path)?;
    #[cfg(unix)]
    if let Some(folder) = path.parent() {
        std::fs::File::open(folder)?.sync_all()?;
    }
    Ok(())
}

/// The program takes a key for a path only if there is a slash in it, and for a
/// name of its own otherwise. Windows reads forward slashes as well.
fn key_argument(path: &Path) -> String {
    let path = path.display().to_string();
    format!("--key={}", if cfg!(windows) { path.replace('\\', "/") } else { path })
}

/// A device's public key in the one spelling the lists use.
pub fn device_key(typed: &str) -> anyhow::Result<String> {
    let typed = typed.trim();
    let material = typed.strip_prefix("nodekey:").unwrap_or(typed);
    anyhow::ensure!(
        material.len() == 64 && material.bytes().all(|b| b.is_ascii_hexdigit()),
        "Device public key must contain 64 hexadecimal digits"
    );
    Ok(canonical_key(typed))
}

fn canonical_key(key: &str) -> String {
    format!(
        "nodekey:{}",
        key.strip_prefix("nodekey:")
            .unwrap_or(key)
            .to_ascii_lowercase()
    )
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;

    fn key(id: &str, user_id: i64, public_key: &str, allowed: bool) -> MemberKeyRecord {
        MemberKeyRecord {
            allowed,
            id: id.into(),
            user_id,
            public_key: public_key.into(),
            label: None,
            created_at: "2026-12-01T00:00:00Z".into(),
        }
    }

    /// With no owner check installed, the allow list is what it was before
    /// answer 13: every allowed key of any holder, minus blocked devices.
    #[tokio::test]
    async fn allow_list_without_an_owner_check_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let manager = TailcatManager::new(3001, dir.path());
        let a = "a".repeat(64);
        let b = "B".repeat(64);
        let c = "c".repeat(64);
        manager
            .store
            .save_keys(&[
                key("1", 7, &format!("nodekey:{a}"), true),
                key("2", 8, &b, true),
                key("3", 9, &c, true),
                // A block on device c by another holder still blocks it.
                key("4", 10, &format!("nodekey:{}", c.to_uppercase()), false),
                key("5", -1, &format!("nodekey:{a}"), true),
            ])
            .unwrap();
        let list = manager.allow_list().await;
        assert_eq!(
            list,
            AllowList {
                keys: format!("nodekey:{a},nodekey:{}", b.to_ascii_lowercase()),
                unchecked_keys: 0,
                keys_unreadable: false,
                left_out: BTreeSet::new(),
            }
        );
        assert_eq!(manager.key_owner_access(-1).await, "member");
    }

    /// Switching private access on starts the listener once, not twice, and a
    /// later change of the device keys still restarts it.
    #[cfg(unix)]
    #[tokio::test]
    async fn switching_on_starts_the_listener_once() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("listener.sh");
        std::fs::write(&program, "#!/bin/sh\nexec sleep 60\n").unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut manager = TailcatManager::new(3001, dir.path());
        Arc::get_mut(&mut manager).unwrap().binary_path = program;
        manager.inner.write().await.binary_version_checked = true;
        let port = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
        let settings = PersistedSettings { pipe_port: Some(port), ..manager.store.load_settings() };
        manager.store.save_settings(&settings).unwrap();
        std::fs::write(manager.store.dir().join("door.private.json"), "{}").unwrap();
        manager
            .store
            .save_keys(&[key("1", 7, &format!("nodekey:{}", "a".repeat(64)), true)])
            .unwrap();

        manager.set_enabled(true, 7).await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(manager.status().await.running);
        assert_eq!(manager.inner.read().await.listener_generation, 1, "the listener started twice");

        manager.register_key(7, "b".repeat(64), None).await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let inner = manager.inner.read().await;
        assert_eq!(inner.listener_generation, 2, "a new device must reach the listener");
        assert!(inner.running_allow.as_deref().is_some_and(|keys| keys.contains(&"b".repeat(64))));
        drop(inner);

        // A server that stops closes the members' connections first, and the program
        // gets the time to tell them: without that they wait for half a minute.
        use tokio::io::AsyncReadExt;
        let mut member = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let began = std::time::Instant::now();
        let closed = tokio::spawn(async move { let _ = member.read_u8().await; began.elapsed() });
        manager.shutdown().await;
        let (closed, whole) = (closed.await.unwrap(), began.elapsed());
        assert!(whole >= closed + GOODBYE / 2, "closed after {closed:?}, over after {whole:?}");
    }

    #[cfg(unix)]
    pub(crate) fn runs(program: &str) -> bool {
        // SAFETY: asks only.
        unsafe { libc::kill(program.trim().parse().unwrap(), 0) == 0 }
    }

    /// The program hands over to this port for as long as it runs.
    #[cfg(unix)]
    pub(crate) async fn holds_the_port_until_it_ends(program: &str, port: u16) {
        let until = std::time::Instant::now() + Duration::from_secs(10);
        while runs(program) {
            let taken = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_err();
            assert!(taken || !runs(program), "the port was free and the program still ran");
            assert!(std::time::Instant::now() < until, "the program goes on");
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_members_port_is_kept_until_the_program_has_ended() {
        let dir = tempfile::tempdir().unwrap();
        let free = || std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
        let port = free();
        let script = "#!/bin/sh\necho $$ > \"$0.ran\"\nprintf tcHERE > \"$TAILCAT_ADDR_FILE\"\nexec sleep 60\n";
        let manager = with_one_device(dir.path(), script, port);
        manager.set_enabled(true, 7).await.unwrap();
        comes_true(&manager, 3, |status| status.address.is_some()).await;
        let program = || std::fs::read_to_string(dir.path().join("listener.sh.ran")).unwrap();
        let (first, next) = (program(), free());
        assert!(runs(&first));
        // Another port, chosen in Admin.
        let (changed, ()) = tokio::join!(manager.set_pipe_port(next, 7), holds_the_port_until_it_ends(&first, port));
        changed.unwrap();
        comes_true(&manager, 3, |status| status.address.is_some()).await;
        std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).expect("the old one is free");
        let (program, port) = (program(), next);
        // A server that stops.
        tokio::join!(manager.shutdown(), holds_the_port_until_it_ends(&program, port));
        std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).expect("free again");
    }

    /// Private access switched on with one device, and a stand-in for the program that
    /// runs `script`.
    #[cfg(unix)]
    fn with_one_device(dir: &Path, script: &str, pipe_port: u16) -> Arc<TailcatManager> {
        use std::os::unix::fs::PermissionsExt;
        let program = dir.join("listener.sh");
        std::fs::write(&program, script).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut manager = TailcatManager::new(3001, dir);
        let inside = Arc::get_mut(&mut manager).unwrap();
        inside.binary_path = program;
        inside.inner.get_mut().binary_version_checked = true;
        let settings = PersistedSettings { pipe_port: Some(pipe_port), ..manager.store.load_settings() };
        manager.store.save_settings(&settings).unwrap();
        std::fs::write(manager.store.dir().join("door.private.json"), "{}").unwrap();
        manager.store.save_keys(&[key("1", 7, &format!("nodekey:{}", "a".repeat(64)), true)]).unwrap();
        manager
    }

    #[cfg(unix)]
    async fn comes_true(manager: &TailcatManager, seconds: u64, what: impl Fn(&StatusSnapshot) -> bool) -> StatusSnapshot {
        for _ in 0..seconds * 10 {
            let status = manager.status().await;
            if what(&status) {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("not in {seconds} seconds: {:?} {:?}", manager.status().await.address, manager.status().await.last_error);
    }

    /// Nothing else would ask for it again: a friend who joins over a weak line could
    /// press "Join" for ever.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_address_that_comes_late_still_counts() {
        let dir = tempfile::tempdir().unwrap();
        let script = "#!/bin/sh\nsleep 12\nprintf tcLATE > \"$TAILCAT_ADDR_FILE\"\nexec sleep 60\n";
        let manager = with_one_device(dir.path(), script, 0);
        manager.set_enabled(true, 7).await.unwrap();
        comes_true(&manager, 11, |status| status.last_error.as_deref() == Some(NO_ADDRESS)).await;
        // The friend presses once more: the same device, the same list.
        manager.register_key(7, "a".repeat(64), None).await.unwrap();
        let status = comes_true(&manager, 8, |status| status.address.as_deref() == Some("tcLATE")).await;
        assert_eq!(status.last_error, None);
        let generation = manager.inner.read().await.listener_generation;
        assert_eq!(generation, 1, "nobody inside was cut off for it");
        // What is wrong with an account stays, whether the address comes or not.
        manager.inner.write().await.last_error = Some("an account".into());
        manager.publish_listener_result(generation, None).await;
        manager.publish_listener_result(generation, Some("tcLATE".into())).await;
        assert_eq!(manager.status().await.last_error.as_deref(), Some("an account"));
        manager.shutdown().await;
    }

    /// Everybody inside dials anew at each restart. So several new computers wait for one,
    /// and only whoever has to go goes at once.
    #[cfg(unix)]
    #[tokio::test]
    async fn new_devices_wait_for_one_restart_and_a_removed_one_does_not() {
        let dir = tempfile::tempdir().unwrap();
        let script = "#!/bin/sh\nprintf tcHERE > \"$TAILCAT_ADDR_FILE\"\nexec sleep 60\n";
        let manager = with_one_device(dir.path(), script, 0);
        manager.set_gather_time_for_tests(Duration::from_secs(4));
        manager.set_enabled(true, 7).await.unwrap();
        comes_true(&manager, 3, |status| status.address.is_some()).await;
        let count = || async { manager.inner.read().await.listener_generation };
        let add = |user: i64, digit: &str| manager.register_key(user, digit.repeat(64), None);

        add(8, "b").await.unwrap();
        tokio::time::sleep(Duration::from_millis(1000)).await;
        assert_eq!(count().await, 2, "the first one is let in at once");
        let first = add(8, "c").await.unwrap();
        add(9, "d").await.unwrap();
        add(8, "c").await.unwrap();
        tokio::time::sleep(Duration::from_millis(1000)).await;
        assert_eq!(count().await, 2, "nobody is hung up on again so soon");
        assert_eq!(manager.address_for(8).await, None, "the listener would turn the new one away");
        assert_eq!(manager.address_for(7).await.as_deref(), Some("tcHERE"));
        for _ in 0..50 {
            if manager.address_for(9).await.is_some() { break; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(manager.address_for(8).await.is_some() && manager.address_for(9).await.is_some());
        assert_eq!(count().await, 3, "one restart for all of them");

        add(9, "e").await.unwrap();
        manager.revoke_key(&first.id, 7).await.unwrap();
        tokio::time::sleep(Duration::from_millis(1000)).await;
        assert_eq!(count().await, 4, "a device that was taken away is out at once");
        assert!(manager.address_for(9).await.is_some(), "and who was waiting came in with that");
        tokio::time::sleep(Duration::from_millis(4000)).await;
        assert_eq!(count().await, 4);
        manager.shutdown().await;
    }

    #[tokio::test]
    async fn an_account_has_room_for_ten_computers_and_five_new_ones_an_hour() {
        let dir = tempfile::tempdir().unwrap();
        let manager = TailcatManager::new(3001, dir.path());
        let nth = |n: usize| format!("{n:064x}");
        let named = manager.register_key(7, nth(0), Some("é".repeat(300))).await.unwrap();
        assert_eq!(named.label.unwrap().chars().count(), LABEL_MAX);
        for n in 1..NEW_DEVICES_AN_HOUR {
            manager.register_key(7, nth(n), None).await.unwrap();
        }
        assert!(manager.register_key(7, nth(90), None).await.unwrap_err().to_string().contains("hour"));
        manager.register_key(8, nth(91), None).await.unwrap();
        manager.register_key(7, nth(0), None).await.expect("one that is known already is no new one");

        let old: Vec<_> = (0..DEVICES_EACH).map(|n| key(&n.to_string(), 7, &nth(n), true)).collect();
        manager.store.save_keys(&old).unwrap();
        assert!(manager.register_key(7, nth(90), None).await.unwrap_err().to_string().contains("already"));
        manager.register_key(7, nth(3), None).await.unwrap();
        let full: Vec<_> = (0..DEVICES_IN_ALL).map(|n| key(&n.to_string(), n as i64 + 100, &nth(n), true)).collect();
        manager.store.save_keys(&full).unwrap();
        assert!(manager.register_key(7, nth(99_999), None).await.unwrap_err().to_string().contains("no room"));
        let words = manager.allow_list().await.keys.len();
        assert!(words < if cfg!(windows) { 30_000 } else { 128 * 1024 - 100 }, "{words}");

        // The last quarter is for whoever has none yet, and a blocked one takes no room.
        let mut most = full[..ROOM_FOR_MORE].to_vec();
        manager.store.save_keys(&most).unwrap();
        assert!(manager.register_key(100, nth(99_999), None).await.unwrap_err().to_string().contains("no room"));
        manager.register_key(7, nth(99_999), None).await.expect("the first one of an account");
        most[5].allowed = false;
        manager.store.save_keys(&most).unwrap();
        manager.register_key(100, nth(99_999), None).await.expect("one of them is blocked");
    }

    /// Blocked ones take no room, so later there can be more than fit.
    #[tokio::test]
    async fn devices_that_are_allowed_again_never_make_the_list_too_long() {
        let dir = tempfile::tempdir().unwrap();
        let manager = TailcatManager::new(3001, dir.path());
        manager.set_server_owner_check(Arc::new(|id| Box::pin(async move { id == 7 })));
        let nth = |n: usize| format!("{n:064x}");
        // The owner's computer is the newest of all.
        let mut all: Vec<_> = (0..DEVICES_IN_ALL + 1).map(|n| key(&n.to_string(), n as i64 + 100, &nth(n), true)).collect();
        all.push(key("owner", 7, &nth(99_999), true));
        manager.store.save_keys(&all).unwrap();
        let list = manager.allow_list().await;
        let has = |n: usize| list.keys.contains(&nth(n));
        assert_eq!((list.keys.split(',').count(), list.left_out.len()), (DEVICES_IN_ALL, 2));
        assert!(has(0) && has(DEVICES_IN_ALL - 2) && has(99_999));
        assert!(!has(DEVICES_IN_ALL - 1) && !has(DEVICES_IN_ALL));
        let said = list.to_say().unwrap();
        assert!(said.starts_with("Private access has no room for 2 devices"), "{said}");
        assert!(list.incomplete().is_none(), "nothing to ask again");

        // It is said without a restart, goes away again, and hides no other fault.
        let mut inner = Inner::default();
        inner.say_about(&list);
        assert_eq!(inner.last_error, Some(said));
        inner.say_about(&AllowList::default());
        assert_eq!(inner.last_error, None);
        inner.last_error = Some("something else".into());
        inner.say_about(&list);
        assert_eq!(inner.last_error.as_deref(), Some("something else"));

        // Somebody has one computer on the list and one that waits outside.
        all[DEVICES_IN_ALL].user_id = 100;
        manager.store.save_keys(&all).unwrap();
        {
            let mut inner = manager.inner.write().await;
            (inner.wanted, inner.address) = (true, Some("tcHERE".into()));
            inner.running_allow = Some(list.keys.clone());
            inner.say_about(&list);
        }
        assert_eq!(manager.address_for(100).await.as_deref(), Some("tcHERE"), "the first one still gets in");
        assert_eq!(manager.address_for(DEVICES_IN_ALL as i64 + 99).await, None, "their only one waits");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_key_of_this_server_is_for_its_own_account_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = "#!/bin/sh\necho '{}' > \"${2#--key=}\"\nchmod 644 \"${2#--key=}\"\n";
        let manager = with_one_device(dir.path(), script, 0);
        let made = manager.listener_key("another").await.unwrap();
        assert_eq!(std::fs::metadata(made).unwrap().permissions().mode() & 0o777, 0o600);
    }

    /// Another program had the port when the server started, and let go of it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_port_that_was_taken_at_the_start_is_tried_again() {
        let dir = tempfile::tempdir().unwrap();
        let taken = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = taken.local_addr().unwrap().port();
        let manager = with_one_device(dir.path(), "#!/bin/sh\nexec sleep 60\n", port);
        manager.set_enabled(true, 7).await.unwrap();
        comes_true(&manager, 3, |status| status.last_error.as_deref().is_some_and(|e| e.contains("could not be bound"))).await;
        drop(taken);
        comes_true(&manager, 10, |status| status.running && status.last_error.is_none()).await;
        tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.expect("the members' way in is there");
        // A listener that was just starting when the server stopped leaves nothing open.
        let late = { let manager = manager.clone(); async move { tokio::time::sleep(GOODBYE / 2).await; manager.mend_forwarder().await } };
        let (_, late) = tokio::join!(manager.shutdown(), late);
        late.unwrap();
        tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.expect_err("shut with the server");
    }

    /// A saved key that cannot be read is never replaced and never retried in a
    /// rush: with another key everybody who has the address is shut out.
    #[tokio::test]
    async fn a_damaged_key_stays_and_is_said() {
        let dir = tempfile::tempdir().unwrap();
        let manager = TailcatManager::new(3001, dir.path());
        std::fs::create_dir_all(manager.store.dir()).unwrap();
        let file = manager.store.dir().join("door.private.json");
        std::fs::write(&file, "half a k").unwrap();
        let said = manager.listener_key("door").await.unwrap_err().to_string();
        assert!(said.contains("door.private.json") && said.contains("backup"), "{said}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "half a k");
    }

    /// The app starts a place shut. What was chosen stays, and one press opens it.
    #[tokio::test]
    async fn held_shut_it_stays_switched_on_in_the_settings() {
        let dir = tempfile::tempdir().unwrap();
        let manager = TailcatManager::new(3001, dir.path());
        let settings = PersistedSettings { enabled: true, pipe_port: Some(0), invited_port: None };
        manager.store.save_settings(&settings).unwrap();
        std::env::set_var(HOLD_ENV, "1");
        manager.init().await;
        std::env::remove_var(HOLD_ENV);
        assert!(!manager.inner.read().await.wanted);
        assert!(manager.store.load_settings().enabled);
        manager.shutdown().await;
    }

    /// However close a switch-off follows a switch-on, the listener ends up off.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_quick_switch_off_always_stops_the_listener() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("listener.sh");
        std::fs::write(&program, "#!/bin/sh\nexec sleep 60\n").unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut manager = TailcatManager::new(3001, dir.path());
        Arc::get_mut(&mut manager).unwrap().binary_path = program;
        manager.inner.write().await.binary_version_checked = true;
        let settings = PersistedSettings { pipe_port: Some(0), ..manager.store.load_settings() };
        manager.store.save_settings(&settings).unwrap();
        std::fs::write(manager.store.dir().join("door.private.json"), "{}").unwrap();
        manager
            .store
            .save_keys(&[key("1", 7, &format!("nodekey:{}", "a".repeat(64)), true)])
            .unwrap();
        manager.ensure_tasks().await;
        for round in 0..300u64 {
            // What `set_enabled` does, without its wait for the status.
            manager.inner.write().await.wanted = true;
            manager.rebounce.notify_one();
            for _ in 0..(round * 37 % 2000) {
                std::hint::spin_loop();
            }
            manager.inner.write().await.wanted = false;
            manager.rebounce.notify_one();
            let mut off = false;
            for _ in 0..200 {
                tokio::time::sleep(Duration::from_millis(5)).await;
                off = !manager.inner.read().await.running;
                if off {
                    break;
                }
            }
            assert!(off, "round {round}: the listener stayed on after the switch-off");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!manager.inner.read().await.running, "the listener came back on");
        manager.shutdown().await;
    }

    #[tokio::test]
    async fn recheck_waits_double_up_to_five_minutes() {
        let dir = tempfile::tempdir().unwrap();
        let manager = TailcatManager::new(3001, dir.path());
        let first = manager.owner_recheck_delay_ms.load(Ordering::Relaxed);
        let mut delay = Duration::from_millis(first);
        for seconds in [60, 120, 240, 300, 300] {
            delay = next_recheck_delay(delay);
            assert_eq!(delay, Duration::from_secs(seconds));
        }
        assert_eq!(next_recheck_delay(Duration::MAX), Duration::from_secs(300));
    }

    #[test]
    fn recheck_stop_check_and_flag_clear_are_one_step() {
        for (wanted, running, stopping, stop) in [
            (true, false, false, true),
            (true, true, false, false),
            (true, true, true, true),
            (false, true, false, true),
        ] {
            let mut inner = Inner {
                wanted,
                running,
                owner_recheck_active: true,
                ..Inner::default()
            };
            assert_eq!(owner_recheck_should_stop(&mut inner, stopping), stop);
            assert_eq!(inner.owner_recheck_active, !stop);
        }
    }

    #[test]
    fn unchecked_owner_message_counts_keys() {
        assert_eq!(
            unchecked_owners_message(1),
            "Could not check the account for 1 device key"
        );
        assert!(unchecked_owners_message(3).ends_with("3 device keys"));
        for n in [1, 3] {
            assert!(unchecked_owners_message(n).starts_with(UNCHECKED_OWNERS_PREFIX));
        }
    }

    /// What was logged as an error, as text.
    #[derive(Clone, Default)]
    struct Errors(Arc<std::sync::Mutex<Vec<String>>>);
    impl tracing::Subscriber for Errors {
        fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool { *metadata.level() == tracing::Level::ERROR }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id { tracing::span::Id::from_u64(1) }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            struct Text(String);
            impl tracing::field::Visit for Text {
                fn record_debug(&mut self, _: &tracing::field::Field, value: &dyn std::fmt::Debug) { self.0 += &format!("{value:?}"); }
            }
            let mut text = Text(String::new());
            event.record(&mut text);
            self.0.lock().unwrap().push(text.0);
        }
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }

    /// The owner is told in the log and on the screen, once and without a key.
    #[tokio::test]
    async fn an_unreadable_key_file_is_said_once_until_it_is_repaired() {
        // With one listener alone, `tracing` asks only the thread that reaches a log line first, which can
        // be another test's, and then nobody hears that line again. With two it asks both.
        static SECOND: std::sync::LazyLock<tracing::Dispatch> =
            std::sync::LazyLock::new(|| tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default()));
        std::sync::LazyLock::force(&SECOND);
        let errors = Errors::default();
        let _logged = tracing::subscriber::set_default(errors.clone());
        let dir = tempfile::tempdir().unwrap();
        let secret = "a".repeat(64);
        TailcatManager::new(3001, dir.path()).store.save_keys(&[key("1", 7, &secret, true)]).unwrap();
        let path = dir.path().join("tailcat/keys.json");
        let whole = std::fs::read(&path).unwrap();
        let damaged = &whole[..whole.len() - 3];
        std::fs::write(&path, damaged).unwrap();
        // A server that starts with the damaged file, and is asked again and again.
        let manager = TailcatManager::new(3001, dir.path());
        manager.inner.write().await.wanted = true;
        for _ in 0..3 {
            assert!(manager.allow_list().await.keys.is_empty());
            assert!(manager.address_for(7).await.is_none());
        }
        assert!(manager.status().await.keys_unreadable);
        assert!(manager.allow_list().await.incomplete().unwrap().contains("no device can connect"));
        let said = errors.0.lock().unwrap().clone();
        assert!(said.len() == 1 && said[0].contains("tailcat/keys.json"), "{said:?}");
        assert!(!said[0].contains(&secret));
        // Repaired, then damaged again: a new event.
        std::fs::write(&path, &whole).unwrap();
        assert!(!manager.allow_list().await.keys_unreadable);
        std::fs::write(&path, damaged).unwrap();
        manager.allow_list().await;
        assert_eq!(errors.0.lock().unwrap().len(), 2);
    }

    /// While keys.json cannot be read the owner's devices stay on the list and
    /// everybody else's leave it; a block still counts; nothing is written
    /// over the file.
    #[tokio::test]
    async fn an_unreadable_key_file_keeps_only_the_owners_devices() {
        let dir = tempfile::tempdir().unwrap();
        let manager = TailcatManager::new(3001, dir.path());
        manager.set_server_owner_check(Arc::new(|id| Box::pin(async move { id == 7 })));
        manager.inner.write().await.wanted = true;
        manager.inner.write().await.address = Some("tc-test".into());
        let (a, b, c) = ("a".repeat(64), "b".repeat(64), "c".repeat(64));
        manager
            .store
            .save_keys(&[
                key("1", 7, &a, true),
                key("2", 7, &c, true),
                key("3", 8, &b, true),
                key("4", 9, &c, false),
            ])
            .unwrap();
        let list = manager.allow_list().await;
        assert!(list.keys == format!("nodekey:{a},nodekey:{b}") && !list.keys_unreadable);
        manager.inner.write().await.running_allow = Some(list.keys);

        let path = dir.path().join("tailcat/keys.json");
        std::fs::write(&path, "{ damaged").unwrap();
        let list = manager.allow_list().await;
        assert!(list.keys_unreadable);
        assert!(list.keys == format!("nodekey:{a}"), "only the owner's unblocked device");
        assert!(list.incomplete().is_some());
        assert!(manager.address_for(7).await.is_some());
        assert!(manager.address_for(8).await.is_none());

        assert!(manager.register_key(8, "d".repeat(64), None).await.is_err());
        assert!(manager.set_key_allowed("4", true, 7).await.is_err());
        assert!(manager.revoke_key("4", 7).await.is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ damaged");
    }

    #[tokio::test]
    async fn disabled_listener_rejects_publication_before_monitor_stops() {
        let dir = tempfile::tempdir().unwrap();
        let manager = TailcatManager::new(3001, dir.path());
        {
            let mut inner = manager.inner.write().await;
            inner.binary_version_checked = true;
            inner.running = true;
            inner.wanted = false;
            inner.listener_generation = 7;
        }
        manager.publish_listener_result(7, Some("tc-disabled".into())).await;
        manager.publish_listener_result(7, None).await;
        let status = manager.status().await;
        assert!(status.running);
        assert!(!status.enabled);
        assert!(status.address.is_none());
        assert!(status.last_error.is_none());
    }

    #[tokio::test]
    async fn stopped_and_replaced_listeners_reject_late_reader_publication() {
        let dir = tempfile::tempdir().unwrap();
        let manager = TailcatManager::new(3001, dir.path());
        // Skip the unrelated external binary probe.
        manager.inner.write().await.binary_version_checked = true;
        for generation in 1..=100 {
            {
                let mut inner = manager.inner.write().await;
                inner.wanted = true;
                inner.running = true;
                inner.listener_generation = generation;
            }
            manager
                .publish_listener_result(generation, Some("tc-current".into()))
                .await;
            assert_eq!(
                manager.status().await.address.as_deref(),
                Some("tc-current")
            );
            manager.set_running(false, None).await;
            // Historical HTTP failure: the detached reader completed AFTER stop.
            manager
                .publish_listener_result(generation, Some("tc-stale".into()))
                .await;
            manager.publish_listener_result(generation, None).await;
            let stopped = manager.status().await;
            assert!(!stopped.running);
            assert!(stopped.address.is_none());
            assert!(stopped.started_at.is_none());
            assert!(stopped.last_error.is_none());
            {
                let mut inner = manager.inner.write().await;
                inner.wanted = true;
                inner.running = true;
                inner.listener_generation = generation + 1;
            }
            manager
                .publish_listener_result(generation, Some("tc-old-child".into()))
                .await;
            manager.publish_listener_result(generation, None).await;
            let replaced = manager.status().await;
            assert!(replaced.address.is_none());
            assert!(replaced.last_error.is_none());
        }
    }
}
