//! Tailcat private-access client commands.
//!
//! Desktop-side half of the private-access feature
//! (docs/plans/2026-09-01-tailcat-private-access.md):
//! - `tailcat_register_key` generates a per-device client keypair and
//!   returns the public key; the frontend registers it against the member's
//!   Wabi account via POST /api/addons/tailcat/keys.
//! - `tailcat_connect` dials the server's tc… address through `tailcat
//!   socks` AND starts a local HTTP forwarder (tailcat_proxy) so the webview
//!   — which cannot speak SOCKS — can route all app traffic through the
//!   tunnel by pointing the server URL at `http://127.0.0.1:<proxyPort>`.
//! - `tailcat_visit` does the same with the key that came with an invitation, and
//!   `tailcat_open` with a server the app keeps as a place of its own.
//! - The program never comes back by itself after the server's listener started
//!   again, or after this computer slept. `keep` notices and dials anew, behind
//!   the same local address and key.
//! - `tailcat_disconnect` / `tailcat_status` manage the tunnel lifetime.
//! - `tailcat_access_get` / `tailcat_access_set`: this computer's switch that
//!   lets other programs use the tunnel. Closed unless a person opened it.
//!
//! Every connection gets a random key of its own; the forwarder lets a request
//! through when it carries that key (`tailcat_proxy.rs`). It exists in the
//! memory of the app only and is told to the main window alone.
//!
//! Binary resolution order: `WABI_TAILCAT_BINARY` env → bundled sidecar in
//! the resource dir (`binaries/tailcat`, see scripts/fetch-tailcat-sidecar.sh
//! and tauri.conf.json `externalBin`) → `tailcat` on PATH.

use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::tailcat_access::{keep_place, keep_port, known_ports, place_at, read_open, save_open, write_visit_key, KnownPorts, Place, ACCESS_FILE, PLACES_FILE, PORTS_FILE};
use crate::tailcat_proxy::{Door, Pulse, KEY_HEADER};
use serde::Serialize;

const BINARY_ENV: &str = "WABI_TAILCAT_BINARY";

/// Resolve the tailcat binary: env override → bundled sidecar → PATH.
fn resolve_binary(app: &tauri::AppHandle) -> String {
    if let Ok(from_env) = std::env::var(BINARY_ENV) {
        let trimmed = from_env.trim().to_string();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    // externalBin is installed beside the application, with .exe on Windows.
    let filename = if cfg!(windows) { "tailcat.exe" } else { "tailcat" };
    if let Ok(executable) = std::env::current_exe() {
        if let Some(parent) = executable.parent() {
            let bundled = parent.join(filename);
            if bundled.is_file() { return bundled.to_string_lossy().into_owned(); }
        }
    }
    use tauri::Manager;
    if let Ok(resource) = app.path().resource_dir() {
        for bundled in [resource.join(filename), resource.join("binaries").join(filename)] {
            if bundled.is_file() { return bundled.to_string_lossy().into_owned(); }
        }
    }
    "tailcat".to_string()
}

/// The running program. It ends with whoever holds it, whatever becomes of them,
/// and the file with an invitation's key goes at the latest then.
struct Program(Child, Option<Passing>);
impl Drop for Program {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The tunnel there is, or the one that is being opened: then the forwarder is
/// still missing. Dropping it ends all of it.
struct Tunnel {
    key: String,
    socks_port: u16,
    proxy_port: u16,
    /// With an invitation's key: of use to the page somebody joins on, and to no other.
    visiting: bool,
    program: Option<Program>,
    forwarder: Option<tokio::task::JoinHandle<()>>,
    shutdown: tokio::sync::watch::Sender<bool>,
}
impl Drop for Tunnel {
    fn drop(&mut self) {
        self.shutdown.send_replace(true);
        if let Some(forwarder) = self.forwarder.take() {
            forwarder.abort();
        }
    }
}

pub struct TailcatState {
    now: Mutex<Option<Tunnel>>,
    /// Counts up with every wish for another tunnel or for none. The newest one wins.
    wish: tokio::sync::watch::Sender<u64>,
    /// Held from the first step of a change to its last one.
    changing: tokio::sync::Mutex<()>,
    /// The switch as the running forwarder sees it.
    open: tokio::sync::watch::Sender<bool>,
}

impl Default for TailcatState {
    fn default() -> Self {
        Self {
            now: Mutex::new(None),
            wish: tokio::sync::watch::channel(0).0,
            changing: tokio::sync::Mutex::new(()),
            open: tokio::sync::watch::channel(false).0,
        }
    }
}

/// What somebody is told whose tunnel had to make way for another one.
const REPLACED: &str = "replaced: another connection was chosen meanwhile";

impl TailcatState {
    /// The key as a header, when this address is the door that is open now. For
    /// the app's own native requests; no other address ever gets it.
    pub(crate) fn key_header(&self, server: &url::Url) -> Option<(&'static str, http::HeaderValue)> {
        let now = self.now.lock().ok()?;
        let tunnel = now.as_ref()?;
        if server.scheme() != "http" || server.host_str() != Some("127.0.0.1") || server.port() != Some(tunnel.proxy_port) {
            return None;
        }
        let mut key = http::HeaderValue::from_str(&tunnel.key).ok()?;
        key.set_sensitive(true);
        Some((KEY_HEADER, key))
    }

    /// Whatever is being opened right now makes way from here on.
    fn new_wish(&self) -> u64 {
        let mut mine = 0;
        self.wish.send_modify(|wish| {
            *wish += 1;
            mine = *wish;
        });
        mine
    }

    /// One change at a time. `work` gets the wish it is for; a newer one breaks it
    /// off at whatever step it is, and nothing of it stays behind.
    async fn change<T, W>(&self, mine: &str, work: impl FnOnce(u64) -> W) -> Result<T, String>
    where
        W: std::future::Future<Output = Result<T, String>>,
    {
        let wish = self.new_wish();
        let mut newest = self.wish.subscribe();
        let _turn = self.changing.lock().await;
        let done = tokio::select! {
            biased;
            _ = newest.wait_for(|newest| *newest != wish) => Err(REPLACED.to_string()),
            done = work(wish) => done,
        };
        if done.is_err() {
            self.end(Some(mine));
        }
        done
    }

    /// From here on `end` finds this tunnel, with everything it will ever start.
    fn begin(&self, wish: u64, tunnel: Tunnel) -> Result<(), String> {
        let mut now = self.now.lock().map_err(|e| e.to_string())?;
        // Looked at under the lock: whoever wants none raises the number first and then takes what is here.
        if *self.wish.borrow() != wish {
            return Err(REPLACED.into());
        }
        *now = Some(tunnel);
        Ok(())
    }

    /// The tunnel with this key, unless it has made way.
    fn with<T>(&self, mine: &str, act: impl FnOnce(&mut Tunnel) -> T) -> Result<T, String> {
        match self.now.lock().map_err(|e| e.to_string())?.as_mut().filter(|tunnel| tunnel.key == mine) {
            Some(tunnel) => Ok(act(tunnel)),
            None => Err(REPLACED.into()),
        }
    }

    /// `None`: whichever it is.
    fn end(&self, mine: Option<&str>) {
        let Ok(mut now) = self.now.lock() else { return };
        let gone = if mine.is_none_or(|mine| now.as_ref().is_some_and(|tunnel| tunnel.key == mine)) { now.take() } else { None };
        drop(now);
        drop(gone);
    }
}

/// The gate in `own_page.rs` lets only the main window ask; this is the second
/// lock on the commands that give the key or change the switch.
fn only_main(window: &tauri::WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|e| e.to_string())?;
    if crate::hosting::local_main_origin(window.label(), &url, cfg!(debug_assertions)) {
        Ok(())
    } else {
        Err("Private access is controlled from Wabi's main window only".into())
    }
}

fn settings_file(app: &tauri::AppHandle, name: &str) -> Option<std::path::PathBuf> {
    use tauri::Manager;
    app.path().app_config_dir().ok().map(|folder| folder.join(name))
}

/// The browser part keeps loaded pictures on disk under the address they came
/// from, key included. On Linux it makes those folders readable for every
/// account of the computer, so they are closed before there is a key.
#[cfg(unix)]
fn keep_folders_private(app: &tauri::AppHandle) -> std::io::Result<()> {
    use tauri::Manager;
    let folders = [app.path().app_data_dir(), app.path().app_local_data_dir(), app.path().app_cache_dir()];
    folders.into_iter().flatten().filter(|folder| folder.is_dir()).try_for_each(|folder| private_folder(&folder))
}
#[cfg(unix)]
fn private_folder(folder: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mode = std::fs::metadata(folder)?.permissions().mode();
    if mode & 0o077 == 0 {
        return Ok(());
    }
    std::fs::set_permissions(folder, std::fs::Permissions::from_mode(mode & 0o700))
}

/// 256 random bits, written so that they can stand in an address.
fn new_key() -> Result<String, String> {
    let mut random = [0u8; 32];
    // The card knows this word and says it in plain language.
    getrandom::fill(&mut random).map_err(|e| format!("no-tunnel-key: {e}"))?;
    Ok(random.iter().map(|byte| format!("{byte:02x}")).collect())
}

// The answers that hold the key have no `Debug`, so no log line can print them.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TailcatTunnelStatus {
    pub connected: bool,
    pub socks_port: Option<u16>,
    pub proxy_port: Option<u16>,
    pub tunnel_key: Option<String>,
    pub open_to_local_programs: bool,
    /// Opened, or being opened, with the key of an invitation.
    pub visiting: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TailcatConnectResult {
    pub socks_port: u16,
    /// The port whose `http://127.0.0.1:<proxyPort>` the app should use as
    /// its server URL while the tunnel is up.
    pub proxy_port: u16,
    /// What the page puts in front of every path (`frontend/src/lib/tunnelDoor.ts`).
    pub tunnel_key: String,
    /// This server had this port before, so what is kept under the address is its own.
    pub same_address: bool,
    pub open_to_local_programs: bool,
}

/// Generate (once) this device's tailcat client key and return its public
/// key — the value the member registers with their Wabi account.
#[tauri::command]
pub fn tailcat_register_key(window: tauri::WebviewWindow, app: tauri::AppHandle) -> Result<String, String> {
    only_main(&window)?;
    own_public_key(&resolve_binary(&app))
}

/// This computer has one key for every place it goes to, so most of the time there
/// is one already: `genkey` ends with an error then and keeps it. `printpub` alone
/// would not do: without a saved key it prints one that it makes up on the spot.
fn own_public_key(bin: &str) -> Result<String, String> {
    let run = |args: &[&str]| Command::new(bin).args(args).stdin(Stdio::null()).output()
        .map_err(|e| format!("tailcat binary not available ({bin}): {e}"));
    let made = run(&["genkey", "--client", "--key=client-default"])?;
    let told = if made.status.success() {
        made
    } else if String::from_utf8_lossy(&made.stderr).contains("already exists") {
        run(&["printpub"])?
    } else {
        return Err("tailcat genkey failed".into());
    };
    let key = String::from_utf8_lossy(&told.stdout).trim().to_string();
    if !told.status.success() || !key.starts_with("nodekey:") {
        return Err("tailcat printpub failed".into());
    }
    Ok(key)
}

/// Pick a free local TCP port by binding to :0.
fn free_port() -> Result<u16, String> {
    std::net::TcpListener::bind("127.0.0.1:0")
        .map(|l| l.local_addr().map(|a| a.port()).unwrap_or(0))
        .map_err(|e| format!("no free local port: {e}"))
}

/// Any free port but those of the places this app knows: one that is not
/// connected now has nothing listening there, and still it is taken.
async fn any_listener(known: &KnownPorts) -> Result<tokio::net::TcpListener, String> {
    let mut taken = Vec::new();
    loop {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await
            .map_err(|e| format!("could not bind the private tunnel forwarder: {e}"))?;
        if taken.len() > 40 || !listener.local_addr().is_ok_and(|at| known.taken.contains(&at.port())) {
            return Ok(listener);
        }
        // Kept until there is another one, or the system would give the same one again.
        taken.push(listener);
    }
}

/// Where to dial, and as whom.
#[derive(Clone)]
struct Line {
    address: String,
    pipe_port: u16,
    /// An invitation's private key; this computer's own when there is none.
    visit: Option<String>,
}

fn valid_line(address: &str, pipe_port: u16, visit: Option<String>) -> Result<Line, String> {
    let address = address.trim().to_string();
    if !address.starts_with("tc") || address.len() > 2048 || !address.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte)) {
        return Err("not a tailcat address (must start with 'tc')".into());
    }
    if visit.as_ref().is_some_and(|key| key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit())) {
        return Err("not an invitation's key".into());
    }
    Ok(Line { address, pipe_port, visit })
}

/// A file that is there only until the program has read it.
struct Passing(std::path::PathBuf);
impl Drop for Passing {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// A crash in the middle of joining leaves such a file behind. Wabi runs once on a
/// computer, so at its start nobody needs one.
pub(crate) fn clear_passing(app: &tauri::AppHandle) {
    if let Some(folder) = settings_file(app, "x").as_deref().and_then(std::path::Path::parent) {
        clear_passing_in(folder);
    }
}

fn clear_passing_in(folder: &std::path::Path) {
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        // Half written it has another ending.
        if (name.starts_with("visit-") || name.starts_with("mint-")) && name.contains(".private.") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The program for this line, and the file with an invitation's key.
fn program_for(app: &tauri::AppHandle, line: &Line, socks_port: u16) -> Result<(Command, Option<Passing>), String> {
    let mut command = Command::new(resolve_binary(app));
    command.args(["socks", &format!("--listen=127.0.0.1:{socks_port}")]);
    let mut file = None;
    if let Some(key) = &line.visit {
        let path = settings_file(app, &format!("visit-{}.private.json", &new_key()?[..16])).ok_or("no folder for the settings of this app")?;
        file = Some(Passing(path.clone()));
        write_visit_key(&path, key).map_err(|e| format!("the invitation's key could not be used: {e}"))?;
        // The program takes forward slashes on Windows too, and wants one to see a path.
        command.arg(format!("--key={}", path.display().to_string().replace('\\', "/")));
    }
    command.arg(&line.address).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    Ok((command, file))
}

/// Start the program of the tunnel `mine`, in place of the one it had. It belongs
/// to the tunnel from its first moment, so whoever ends the tunnel ends it too,
/// also while this waits. It listens once it has reached the server, so one that is
/// silent after this has not failed: that server may be off, and `keep` goes on.
async fn start_program(state: &TailcatState, mine: &str, mut command: Command, key_file: Option<Passing>, socks_port: u16) -> Result<(), String> {
    state.with(mine, |tunnel| {
        tunnel.program = None;
        command.spawn()
            .map(|child| tunnel.program = Some(Program(child, key_file)))
            .map_err(|e| format!("failed to start tailcat socks ({}): {e}", command.get_program().to_string_lossy()))
    })??;
    // Before it listens the first requests would be faster than it.
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if !state.with(mine, |tunnel| tunnel.program.as_mut().is_some_and(|program| matches!(program.0.try_wait(), Ok(None))))? {
            return Err("tailcat socks exited immediately (bad address or no network)".into());
        }
        if tokio::net::TcpStream::connect(("127.0.0.1", socks_port)).await.is_ok() {
            // By now it has read its key. A computer that is slow to start it needs the file for longer.
            state.with(mine, |tunnel| tunnel.program.as_mut().map(|program| program.1.take()))?;
            break;
        }
    }
    Ok(())
}

/// Whether the server answers over a line of its own, not one that was open before.
async fn answers(socks_port: u16, pipe_port: u16, patience: Duration) -> bool {
    let Ok(client) = reqwest::Proxy::all(format!("socks5h://127.0.0.1:{socks_port}"))
        .and_then(|proxy| reqwest::Client::builder().proxy(proxy).timeout(patience).build()) else { return false };
    client.get(format!("http://server.tailcat:{pipe_port}/api/setup/status")).send().await.is_ok()
}

/// Nothing was heard for so long that somebody has to ask.
const QUIET: Duration = Duration::from_secs(60);
/// How long a server that is there may take, over a line that was just dialled too.
const PATIENCE: Duration = Duration::from_secs(15);
/// How long the first new line gets. The program says hello once: dialled while
/// the server was still starting, it never gets an answer, and the next one does.
/// Every further line gets more, for a weak signal.
const FIRST_PATIENCE: Duration = Duration::from_secs(6);

/// Look after the line for as long as the tunnel lasts.
async fn keep<A, D>(pulse: Arc<Pulse>, ask: impl Fn(Duration) -> A, dial: impl Fn() -> D)
where
    A: std::future::Future<Output = bool>,
    D: std::future::Future<Output = ()>,
{
    loop {
        let mut patience = tokio::select! {
            // The server closes its connections right before it starts its listener again.
            _ = pulse.broke_off.notified() => Duration::from_secs(5),
            _ = tokio::time::sleep(QUIET) => {
                if pulse.quiet_for() < QUIET { continue; }
                PATIENCE
            }
        };
        let (mut pause, mut fresh) = (Duration::from_secs(2), FIRST_PATIENCE);
        loop {
            let asked = std::time::Instant::now();
            // On a weak signal the answer can be late while something else still arrives.
            if ask(patience).await || pulse.quiet_for() < asked.elapsed() {
                pulse.hear();
                break;
            }
            log::info!("[tailcat] the line is dead; dialling anew");
            dial().await;
            if ask(fresh).await {
                pulse.hear();
                break;
            }
            fresh = (fresh + Duration::from_secs(4)).min(PATIENCE);
            patience = Duration::from_secs(2);
            tokio::time::sleep(pause).await;
            pause = (pause * 2).min(Duration::from_secs(30));
        }
    }
}

/// Which local port a tunnel gets.
enum Filed {
    /// The one this server had last, or any.
    AsBefore,
    /// A place of its own: everything about it is kept under its port. `None`: the
    /// one it had when somebody joined there before, or a new one.
    Place(Option<u16>),
    /// Any, and nobody remembers it.
    Passing,
}

/// A port for a new place. Below the ones the system hands out, so that it is
/// still free when the computer starts again.
async fn place_listener(known: &KnownPorts) -> Result<tokio::net::TcpListener, String> {
    for _ in 0..40 {
        let mut random = [0u8; 2];
        getrandom::fill(&mut random).map_err(|e| format!("no-tunnel-key: {e}"))?;
        let port = 20_000 + u16::from_ne_bytes(random) % 10_000;
        if known.taken.contains(&port) {
            continue;
        }
        if let Ok(listener) = tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            return Ok(listener);
        }
    }
    Err("could not bind the private tunnel forwarder".into())
}

/// This one and no other. The tunnel before this one may still be letting go of it.
async fn listener_at(port: u16) -> Option<tokio::net::TcpListener> {
    for _ in 0..20 {
        if let Ok(listener) = tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            return Some(listener);
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    None
}

/// Bound at once: another program must not be able to claim the address we return.
/// The answer says too whether this server had it before.
async fn bind(filed: &Filed, known: &KnownPorts) -> Result<(tokio::net::TcpListener, bool), String> {
    match filed {
        Filed::Passing => any_listener(known).await.map(|listener| (listener, false)),
        Filed::AsBefore => match known.last {
            Some(port) => match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
                Ok(listener) => Ok((listener, true)),
                Err(_) => any_listener(known).await.map(|listener| (listener, false)),
            },
            None => any_listener(known).await.map(|listener| (listener, false)),
        },
        Filed::Place(Some(port)) => listener_at(*port).await.map(|listener| (listener, true))
            .ok_or_else(|| "place-port-taken: another program uses the address of this place".into()),
        Filed::Place(None) => {
            if let Some(port) = known.last {
                if let Some(listener) = listener_at(port).await {
                    return Ok((listener, true));
                }
            }
            place_listener(known).await.map(|listener| (listener, false))
        }
    }
}

/// Dial the server's tailcat address (SOCKS tunnel) and start the local
/// HTTP forwarder. Returns both ports; the app points its server URL at
/// `http://127.0.0.1:<proxy_port>`.
async fn connect(app: &tauri::AppHandle, state: &TailcatState, line: Line, filed: Filed) -> Result<TailcatConnectResult, String> {
    // Before anything is stopped: without a key the present connection stays.
    let key = new_key()?;
    #[cfg(unix)]
    if let Err(error) = keep_folders_private(app) {
        // Not worth locking anybody out: the key is of use on this computer only, until the tunnel ends.
        log::warn!("[tailcat] the app's data folder could not be made private: {error}");
    }
    state.change(&key, |wish| open_line(app, state, wish, key.clone(), line, filed)).await
}

async fn open_line(app: &tauri::AppHandle, state: &TailcatState, wish: u64, key: String, line: Line, filed: Filed) -> Result<TailcatConnectResult, String> {
    // Replace any existing tunnel: one connection profile at a time.
    state.end(None);

    let socks_port = free_port()?;
    let (ports, places) = (settings_file(app, PORTS_FILE), settings_file(app, PLACES_FILE));
    let known = match (&ports, &places) {
        (Some(ports), Some(places)) => known_ports(ports, places, &line.address).map_err(|e| format!("could not read the places of this app: {e}"))?,
        _ => KnownPorts::default(),
    };
    let (proxy_listener, same_address) = bind(&filed, &known).await?;
    let proxy_port = proxy_listener
        .local_addr()
        .map_err(|e| format!("could not read the private tunnel port: {e}"))?
        .port();
    let (shutdown, rx) = tokio::sync::watch::channel(false);
    state.begin(wish, Tunnel { key: key.clone(), socks_port, proxy_port, visiting: line.visit.is_some(), program: None, forwarder: None, shutdown })?;
    let (command, key_file) = program_for(app, &line, socks_port)?;
    start_program(state, &key, command, key_file, socks_port).await?;

    let target = format!("server.tailcat:{}", line.pipe_port);
    let open_to_local_programs = settings_file(app, ACCESS_FILE).is_some_and(|file| read_open(&file));
    state.open.send_replace(open_to_local_programs);
    let door = Door::new(proxy_port, key.clone(), state.open.subscribe(), rx.clone());
    let pulse = door.pulse.clone();
    let forwarder = async move {
        if let Err(e) = crate::tailcat_proxy::run(proxy_listener, target, socks_port, door).await {
            log::warn!("[tailcat] local forwarder stopped: {e}");
        }
    };
    state.with(&key, |tunnel| tunnel.forwarder = Some(tokio::spawn(forwarder)))?;
    tokio::spawn(look_after(app.clone(), line.clone(), socks_port, key.clone(), pulse, rx));

    if !matches!(filed, Filed::Passing) {
        if let Some(Err(error)) = ports.map(|file| keep_port(&file, &line.address, proxy_port)) {
            // The next connection gets another address and asks for a new sign-in.
            log::warn!("[tailcat] could not remember the port of this server: {error}");
        }
    }
    if matches!(filed, Filed::Place(_)) {
        let file = places.ok_or("no folder for the settings of this app")?;
        keep_place(&file, Place { port: proxy_port, address: line.address, pipe_port: line.pipe_port })
            .map_err(|e| format!("could not remember this place: {e}"))?;
    }
    Ok(TailcatConnectResult {
        socks_port,
        proxy_port,
        tunnel_key: key,
        same_address,
        open_to_local_programs,
    })
}

async fn look_after(app: tauri::AppHandle, line: Line, socks_port: u16, mine: String, pulse: Arc<Pulse>, mut stopped: tokio::sync::watch::Receiver<bool>) {
    let pipe_port = line.pipe_port;
    let ask = move |patience| answers(socks_port, pipe_port, patience);
    let dial = move || dial_anew(app.clone(), line.clone(), socks_port, mine.clone());
    tokio::select! {
        _ = keep(pulse, ask, dial) => {}
        _ = stopped.wait_for(|stopped| *stopped) => {}
    }
}

/// `mine` is the key of the tunnel this is for: meanwhile the app may have another one, or none.
async fn dial_anew(app: tauri::AppHandle, line: Line, socks_port: u16, mine: String) {
    use tauri::Manager;
    let dialled = match program_for(&app, &line, socks_port) {
        Ok((command, key_file)) => start_program(&app.state::<TailcatState>(), &mine, command, key_file, socks_port).await,
        Err(error) => Err(error),
    };
    if let Err(error) = dialled {
        log::warn!("[tailcat] {error}");
    }
}

/// Connect to a server with this computer's own key. `place`: it is reached this
/// way only, and the app connects to it by itself from now on.
#[tauri::command]
pub async fn tailcat_connect(
    address: String,
    pipe_port: u16,
    place: Option<bool>,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, TailcatState>,
) -> Result<TailcatConnectResult, String> {
    only_main(&window)?;
    let filed = if place == Some(true) { Filed::Place(None) } else { Filed::AsBefore };
    connect(&app, &state, valid_line(&address, pipe_port, None)?, filed).await
}

/// Connect with the key that came with an invitation. It opens only what somebody
/// needs who is joining (`core/addons/tailcat/backend/src/invited.rs`).
#[tauri::command]
pub async fn tailcat_visit(
    address: String,
    pipe_port: u16,
    key: String,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, TailcatState>,
) -> Result<TailcatConnectResult, String> {
    only_main(&window)?;
    connect(&app, &state, valid_line(&address, pipe_port, Some(key))?, Filed::Passing).await
}

/// Connect to the place that is kept under this port, unless it is connected
/// already. `None`: there is no such place.
#[tauri::command]
pub async fn tailcat_open(
    port: u16,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, TailcatState>,
) -> Result<Option<TailcatTunnelStatus>, String> {
    only_main(&window)?;
    let now = status(&state);
    if now.connected && now.proxy_port == Some(port) {
        return Ok(Some(now));
    }
    let file = settings_file(&app, PLACES_FILE).ok_or("no folder for the settings of this app")?;
    let Some(place) = place_at(&file, port).map_err(|e| format!("could not read the places of this app: {e}"))? else { return Ok(None) };
    connect(&app, &state, valid_line(&place.address, place.pipe_port, None)?, Filed::Place(Some(port))).await?;
    Ok(Some(status(&state)))
}

/// A key pair for an invitation: what the friend's computer dials with, and the
/// half the server is told. Neither stays on this computer.
pub(crate) fn mint(app: &tauri::AppHandle) -> Result<(String, String), String> {
    let path = settings_file(app, &format!("mint-{}.private.json", &new_key()?[..16])).ok_or("no folder for the settings of this app")?;
    std::fs::create_dir_all(path.parent().ok_or("no folder for the settings of this app")?).map_err(|e| e.to_string())?;
    let made = Command::new(resolve_binary(app))
        .args(["genkey", "--client", &format!("--key={}", path.display().to_string().replace('\\', "/"))])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    let file = std::fs::read(&path);
    let _ = std::fs::remove_file(&path);
    let made = made.map_err(|e| format!("tailcat binary not available: {e}"))?;
    let private = file.ok().and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|file| file["Private"].as_str()?.strip_prefix("privkey:").map(str::to_string));
    let public = String::from_utf8_lossy(&made.stdout).trim().to_string();
    match private {
        Some(private) if made.status.success() && public.starts_with("nodekey:") => Ok((private, public)),
        _ => Err("tailcat genkey failed".into()),
    }
}

/// Kill the tunnel and the local forwarder (instant).
#[tauri::command]
pub async fn tailcat_disconnect(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, TailcatState>,
) -> Result<(), String> {
    only_main(&window)?;
    stop(&state)
}

/// What is being opened right now ends too.
pub(crate) fn stop(state: &TailcatState) -> Result<(), String> {
    state.new_wish();
    state.end(None);
    Ok(())
}

#[tauri::command]
pub fn tailcat_status(window: tauri::WebviewWindow, state: tauri::State<TailcatState>) -> Result<TailcatTunnelStatus, String> {
    only_main(&window)?;
    Ok(status(&state))
}

fn status(state: &TailcatState) -> TailcatTunnelStatus {
    let Ok(mut now) = state.now.lock() else {
        return TailcatTunnelStatus { connected: false, socks_port: None, proxy_port: None, tunnel_key: None, open_to_local_programs: false, visiting: false };
    };
    // The program alone does not count: when it ends, `keep` starts it again.
    let dead = if now.as_ref().is_some_and(|tunnel| tunnel.forwarder.as_ref().is_some_and(|task| task.is_finished())) { now.take() } else { None };
    // One that is being opened is none yet.
    let up = now.as_ref().filter(|tunnel| tunnel.forwarder.is_some());
    let status = TailcatTunnelStatus {
        connected: up.is_some(),
        socks_port: up.map(|tunnel| tunnel.socks_port),
        proxy_port: up.map(|tunnel| tunnel.proxy_port),
        tunnel_key: up.map(|tunnel| tunnel.key.clone()),
        open_to_local_programs: *state.open.borrow(),
        visiting: now.as_ref().is_some_and(|tunnel| tunnel.visiting),
    };
    drop(now);
    drop(dead);
    status
}

/// Whether other programs on this computer may use private access.
#[tauri::command]
pub fn tailcat_access_get(window: tauri::WebviewWindow, app: tauri::AppHandle) -> Result<bool, String> {
    only_main(&window)?;
    Ok(settings_file(&app, ACCESS_FILE).is_some_and(|file| read_open(&file)))
}

/// Works at once, for a connection that is running too. Opening waits until the
/// choice is saved; closing does not.
#[tauri::command]
pub fn tailcat_access_set(
    open: bool,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<TailcatState>,
) -> Result<(), String> {
    only_main(&window)?;
    if !open {
        state.open.send_replace(false);
    }
    let file = settings_file(&app, ACCESS_FILE).ok_or("no folder for the settings of this app")?;
    save_open(&file, open).map_err(|e| format!("the choice could not be saved: {e}"))?;
    state.open.send_replace(open);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tunnel(key: &str, proxy_port: u16) -> Tunnel {
        Tunnel { key: key.into(), socks_port: 1, proxy_port, visiting: false, program: None, forwarder: None, shutdown: tokio::sync::watch::channel(false).0 }
    }

    /// A program that says nothing and never listens, as one that is still starting.
    #[cfg(unix)]
    async fn opening(state: &TailcatState, wish: u64, key: &str) -> Result<(), String> {
        state.end(None);
        state.begin(wish, tunnel(key, 41000))?;
        let mut command = Command::new("sleep");
        command.arg("60");
        start_program(state, key, command, None, 1).await?;
        state.with(key, |tunnel| tunnel.forwarder = Some(tokio::spawn(std::future::pending())))
    }
    #[cfg(unix)]
    async fn program_of(state: &TailcatState, key: &str) -> u32 {
        for _ in 0..200 {
            if let Ok(Some(pid)) = state.with(key, |tunnel| tunnel.program.as_ref().map(|program| program.0.id())) {
                return pid;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("no program for {key}");
    }
    #[cfg(unix)]
    fn runs(pid: u32) -> bool {
        Command::new("kill").args(["-0", &pid.to_string()]).stderr(Stdio::null()).status().unwrap().success()
    }

    /// Joining a second place, and the second press of "Join": the key is there already. The
    /// stand-in does what the real program (0.4.0) does, tried on 2 January 2027.
    #[cfg(unix)]
    #[test]
    fn this_computer_has_one_key_however_often_it_is_asked_for() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("wabi-own-key-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let (program, saved) = (root.join("tailcat"), root.join("saved"));
        std::fs::write(&program, format!("#!/bin/sh\nF='{}'\n{}", saved.display(), r#"
case "$1" in
  genkey) [ -d "$F.full" ] && { echo "no space left on device" >&2; exit 1; }
    [ -e "$F" ] && { echo "$F already exists; use --force to overwrite" >&2; exit 1; }
    echo "nodekey:own" > "$F"; cat "$F";;
  printpub) [ -e "$F" ] || { echo "nodekey:made-up"; exit 0; }; [ -s "$F" ] || { echo "failed to parse" >&2; exit 1; }; cat "$F";;
esac
"#)).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        // Another test may start a program in this very moment and hold the file open for a blink.
        while Command::new(&program).arg("nothing").status().is_err() { std::thread::sleep(Duration::from_millis(10)); }
        let asked = || own_public_key(program.to_str().unwrap());
        std::fs::create_dir(root.join("saved.full")).unwrap();
        assert_eq!(asked().unwrap_err(), "tailcat genkey failed", "never a made-up one");
        std::fs::remove_dir(root.join("saved.full")).unwrap();
        for _ in 0..3 {
            assert_eq!(asked().unwrap(), "nodekey:own");
        }
        std::fs::write(&saved, "").unwrap();
        assert_eq!(asked().unwrap_err(), "tailcat printpub failed");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// On a slow computer the program may read its key long after it was started.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_key_of_an_invitation_lies_there_until_the_program_has_read_it() {
        let state = TailcatState::default();
        let file = std::env::temp_dir().join(format!("wabi-visit-{}.private.json", std::process::id()));
        let listens = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        for (port, lies_there) in [(1, true), (listens.local_addr().unwrap().port(), false)] {
            std::fs::write(&file, "key").unwrap();
            state.begin(state.new_wish(), tunnel("one", 41000)).unwrap();
            let mut command = Command::new("sleep");
            command.arg("60");
            start_program(&state, "one", command, Some(Passing(file.clone())), port).await.unwrap();
            assert_eq!(file.exists(), lies_there, "listening: {}", !lies_there);
            stop(&state).unwrap();
            assert!(!file.exists(), "it goes with the tunnel at the latest");
        }
    }

    #[test]
    fn a_crash_while_joining_leaves_no_key_after_the_next_start() {
        let folder = std::env::temp_dir().join(format!("wabi-passing-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        for name in ["mint-1.private.json", "tailcat_places.json", "visit-1.private.json", "visit-2.private.0a.tmp", "visitors.private.json"] {
            std::fs::write(folder.join(name), "{}").unwrap();
        }
        clear_passing_in(&folder);
        let mut left: Vec<_> = std::fs::read_dir(&folder).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, ["tailcat_places.json", "visitors.private.json"]);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    /// Somebody quits, or goes to another place, while the program is still starting.
    #[cfg(unix)]
    #[tokio::test]
    async fn nothing_is_left_of_a_tunnel_that_was_stopped_while_it_opened() {
        let state = Arc::new(TailcatState::default());
        let it = state.clone();
        let opened = tokio::spawn(async move { it.change("one", |wish| opening(&it, wish, "one")).await });
        let pid = program_of(&state, "one").await;
        assert!(runs(pid) && !status(&state).connected);
        stop(&state).unwrap();
        assert!(!runs(pid), "the program of a tunnel nobody has any more");
        assert_eq!(opened.await.unwrap().unwrap_err(), REPLACED);
        assert!(state.now.lock().unwrap().is_none());
    }

    /// The same while the line is dialled anew: `look_after` breaks off in the middle.
    #[cfg(unix)]
    #[tokio::test]
    async fn nothing_is_left_of_a_line_that_was_dialled_anew_meanwhile() {
        let state = Arc::new(TailcatState::default());
        state.change("one", |wish| opening(&state, wish, "one")).await.unwrap();
        assert!(status(&state).connected);
        let before = program_of(&state, "one").await;
        let it = state.clone();
        let dialling = tokio::spawn(async move {
            let mut command = Command::new("sleep");
            command.arg("60");
            start_program(&it, "one", command, None, 1).await
        });
        while program_of(&state, "one").await == before { tokio::time::sleep(Duration::from_millis(5)).await; }
        let now = program_of(&state, "one").await;
        assert!(!runs(before) && runs(now));
        dialling.abort();
        stop(&state).unwrap();
        assert!(!runs(now));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn of_two_at_once_only_the_newest_stays() {
        let state = Arc::new(TailcatState::default());
        let it = state.clone();
        let first = tokio::spawn(async move { it.change("one", |wish| opening(&it, wish, "one")).await });
        let old = program_of(&state, "one").await;
        let it = state.clone();
        let second = tokio::spawn(async move { it.change("two", |wish| opening(&it, wish, "two")).await });
        let new = program_of(&state, "two").await;
        assert!(!runs(old) && runs(new));
        assert_eq!(first.await.unwrap().unwrap_err(), REPLACED);
        second.await.unwrap().unwrap();
        assert!(status(&state).connected && status(&state).tunnel_key.as_deref() == Some("two"));
        // What was looking after the first one starts nothing any more.
        assert!(start_program(&state, "one", Command::new("sleep"), None, 1).await.is_err());
        stop(&state).unwrap();
        assert!(!runs(new));
    }

    #[test]
    fn every_key_is_new_and_fits_into_an_address() {
        let (one, other) = (new_key().unwrap(), new_key().unwrap());
        assert_ne!(one, other);
        assert!(one.len() == 64 && one.bytes().all(|byte| byte.is_ascii_hexdigit()));
    }

    #[test]
    fn native_requests_give_the_key_to_the_open_door_only() {
        let state = TailcatState::default();
        let at = |address: &str| state.key_header(&address.parse().unwrap());
        assert!(at("http://127.0.0.1:41000/").is_none(), "no tunnel");
        state.begin(0, tunnel("abc", 41000)).unwrap();
        let (name, key) = at("http://127.0.0.1:41000/some/path").unwrap();
        assert_eq!((name, key.to_str().unwrap()), (KEY_HEADER, "abc"));
        assert!(!format!("{key:?}").contains("abc"));
        for other in ["http://127.0.0.1:41001/", "http://127.0.0.1/", "https://127.0.0.1:41000/", "http://chat.example:41000/", "http://127.0.0.1.example:41000/"] {
            assert!(at(other).is_none(), "{other}");
        }
        stop(&state).unwrap();
        assert!(at("http://127.0.0.1:41000/").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn other_accounts_cannot_look_into_a_private_folder() {
        use std::os::unix::fs::PermissionsExt;
        let folder = std::env::temp_dir().join(format!("wabi-private-folder-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
        private_folder(&folder).unwrap();
        assert_eq!(std::fs::metadata(&folder).unwrap().permissions().mode() & 0o777, 0o700);
        std::fs::remove_dir_all(&folder).unwrap();
        assert!(private_folder(&folder).is_err());
    }

    #[test]
    fn only_an_address_and_a_key_reach_the_program() {
        assert!(valid_line(" tcAb_-9 ", 1, None).is_ok_and(|line| line.address == "tcAb_-9"));
        for address in ["", "ab", "tc a", "tc;a", "--key=x"] {
            assert!(valid_line(address, 1, None).is_err(), "{address:?}");
        }
        assert!(valid_line("tcA", 1, Some("a".repeat(64))).is_ok());
        for key in ["", "a", &"g".repeat(64), &"a".repeat(65)] {
            assert!(valid_line("tcA", 1, Some(key.into())).is_err(), "{key}");
        }
    }

    /// What the server does with every new device: it hangs up, and only a new
    /// line gets through afterwards.
    #[tokio::test(start_paused = true)]
    async fn a_dead_line_is_dialled_anew_and_a_living_one_left_alone() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        let pulse = Arc::new(Pulse::default());
        let (dialled, needs) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (d, n, d2) = (dialled.clone(), needs.clone(), dialled.clone());
        tokio::spawn(keep(
            pulse.clone(),
            move |_| std::future::ready(d.load(SeqCst) >= n.load(SeqCst)),
            move || { d2.fetch_add(1, SeqCst); std::future::ready(()) },
        ));
        let after = |seconds| tokio::time::sleep(Duration::from_secs(seconds));
        pulse.broke_off.notify_one();
        after(1).await;
        assert_eq!(dialled.load(SeqCst), 0, "somebody closed a page");
        needs.store(1, SeqCst);
        pulse.broke_off.notify_one();
        after(1).await;
        assert_eq!(dialled.load(SeqCst), 1);
        // The other computer is off for a while: it goes on trying.
        needs.store(4, SeqCst);
        pulse.broke_off.notify_one();
        after(60).await;
        assert_eq!(dialled.load(SeqCst), 4);
    }

    /// The owner closes the app and opens it again: nobody waits long for that.
    #[tokio::test(start_paused = true)]
    async fn after_a_short_break_the_friend_is_back_soon() {
        let (pulse, start) = (Arc::new(Pulse::default()), tokio::time::Instant::now());
        // When the line in use was dialled; the server is there again after 8 seconds.
        let dialled = Arc::new(Mutex::new(Duration::ZERO));
        let (back, mut is_back) = tokio::sync::watch::channel(None);
        let d = dialled.clone();
        tokio::spawn(keep(
            pulse.clone(),
            move |patience| {
                let (alive, back) = (*d.lock().unwrap() >= Duration::from_secs(8), back.clone());
                async move {
                    tokio::time::sleep(if alive { Duration::from_secs(3) } else { patience }).await;
                    if alive { back.send_replace(Some(start.elapsed())); }
                    alive
                }
            },
            move || { *dialled.lock().unwrap() = start.elapsed(); std::future::ready(()) },
        ));
        pulse.broke_off.notify_one();
        let took = is_back.wait_for(Option::is_some).await.unwrap().unwrap();
        assert!(took <= Duration::from_secs(20), "{took:?}");
    }

    #[tokio::test]
    async fn a_port_in_use_is_left_alone() {
        let port_of = |listener: &tokio::net::TcpListener| listener.local_addr().unwrap().port();
        let mut known = KnownPorts::default();
        let (first, same) = bind(&Filed::AsBefore, &known).await.unwrap();
        assert!(!same);
        let port = port_of(&first);
        known.last = Some(port);
        let (second, same) = bind(&Filed::AsBefore, &known).await.unwrap();
        assert!(!same && port_of(&second) != port);
        drop(first);
        let (again, same) = bind(&Filed::AsBefore, &known).await.unwrap();
        assert!(same && port_of(&again) == port);
    }

    #[tokio::test]
    async fn a_new_place_gets_nobody_elses_port() {
        // Nine of ten belong to places that are not connected.
        let known = KnownPorts { last: None, taken: (21_000..30_000).collect() };
        for _ in 0..20 {
            if let Ok(listener) = place_listener(&known).await { assert!(listener.local_addr().unwrap().port() < 21_000); }
        }
    }

    /// Joining once more where this computer is already: the forwarder before this one lets go a moment later.
    #[tokio::test]
    async fn a_place_waits_for_its_own_port() {
        let held = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = held.local_addr().unwrap().port();
        tokio::spawn(async move { tokio::time::sleep(Duration::from_millis(600)).await; drop(held); });
        let (listener, same) = bind(&Filed::Place(None), &KnownPorts { last: Some(port), ..KnownPorts::default() }).await.unwrap();
        assert!(same && listener.local_addr().unwrap().port() == port);
    }
}
