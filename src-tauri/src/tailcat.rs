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
use std::sync::Mutex;

use crate::tailcat_access::{keep_port, last_port, read_open, save_open, ACCESS_FILE, PORTS_FILE};
use crate::tailcat_proxy::{Door, KEY_HEADER};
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

pub struct TailcatState {
    child: Mutex<Option<Child>>,
    socks_port: Mutex<Option<u16>>,
    proxy_port: Mutex<Option<u16>>,
    shutdown: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
    forwarder: Mutex<Option<tokio::task::JoinHandle<()>>>,
    key: Mutex<Option<String>>,
    /// Held while the parts above change together: a question for the status
    /// must not take a tunnel that is half there for a dead one and end it.
    whole: Mutex<()>,
    /// The switch as the running forwarder sees it.
    open: tokio::sync::watch::Sender<bool>,
}

impl Default for TailcatState {
    fn default() -> Self {
        Self {
            child: Mutex::new(None),
            socks_port: Mutex::new(None),
            proxy_port: Mutex::new(None),
            shutdown: Mutex::new(None),
            forwarder: Mutex::new(None),
            key: Mutex::new(None),
            whole: Mutex::new(()),
            open: tokio::sync::watch::channel(false).0,
        }
    }
}

impl TailcatState {
    /// The key as a header, when this address is the door that is open now. For
    /// the app's own native requests; no other address ever gets it.
    pub(crate) fn key_header(&self, server: &url::Url) -> Option<(&'static str, http::HeaderValue)> {
        let port = (*self.proxy_port.lock().ok()?)?;
        if server.scheme() != "http" || server.host_str() != Some("127.0.0.1") || server.port() != Some(port) {
            return None;
        }
        let mut key = http::HeaderValue::from_str(self.key.lock().ok()?.as_deref()?).ok()?;
        key.set_sensitive(true);
        Some((KEY_HEADER, key))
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
    let bin = resolve_binary(&app);
    // Generate idempotently: genkey keeps an existing key rather than
    // rotating; printpub then prints the client-default public key.
    let gen = Command::new(&bin)
        .args(["genkey", "--client", "--key=client-default"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .map_err(|e| format!("tailcat binary not available ({bin}): {e}"))?;
    if !gen.status.success() {
        return Err("tailcat genkey failed".into());
    }
    let pubout = Command::new(&bin)
        .args(["printpub"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .map_err(|e| format!("tailcat printpub failed: {e}"))?;
    if !pubout.status.success() {
        return Err("tailcat printpub failed".into());
    }
    Ok(String::from_utf8_lossy(&pubout.stdout).trim().to_string())
}

/// Pick a free local TCP port by binding to :0.
fn free_port() -> Result<u16, String> {
    std::net::TcpListener::bind("127.0.0.1:0")
        .map(|l| l.local_addr().map(|a| a.port()).unwrap_or(0))
        .map_err(|e| format!("no free local port: {e}"))
}

/// The port this server had last, if nothing else uses it now, or any free one.
/// Bound at once: another program must not be able to claim the address we return.
async fn listener_for(port: Option<u16>) -> Result<(tokio::net::TcpListener, bool), String> {
    if let Some(port) = port {
        if let Ok(listener) = tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            return Ok((listener, true));
        }
    }
    tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map(|listener| (listener, false))
        .map_err(|e| format!("could not bind the private tunnel forwarder: {e}"))
}

/// Dial the server's tailcat address (SOCKS tunnel) and start the local
/// HTTP forwarder. Returns both ports; the app points its server URL at
/// `http://127.0.0.1:<proxy_port>`.
#[tauri::command]
pub async fn tailcat_connect(
    address: String,
    pipe_port: u16,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, TailcatState>,
) -> Result<TailcatConnectResult, String> {
    only_main(&window)?;
    let addr = address.trim().to_string();
    if !addr.starts_with("tc") {
        return Err("not a tailcat address (must start with 'tc')".into());
    }
    // Before anything is stopped: without a key the present connection stays.
    let key = new_key()?;
    #[cfg(unix)]
    if let Err(error) = keep_folders_private(&app) {
        // Not worth locking anybody out: the key is of use on this computer only, until the tunnel ends.
        log::warn!("[tailcat] the app's data folder could not be made private: {error}");
    }
    // Replace any existing tunnel: one connection profile at a time.
    let _ = stop(&state);

    let socks_port = free_port()?;
    let ports = settings_file(&app, PORTS_FILE);
    let last = ports.as_deref().and_then(|file| last_port(file, &addr));
    let (proxy_listener, same_address) = listener_for(last).await?;
    let proxy_port = proxy_listener
        .local_addr()
        .map_err(|e| format!("could not read the private tunnel port: {e}"))?
        .port();
    let bin = resolve_binary(&app);
    let mut child = Command::new(&bin)
        .args([
            "socks",
            format!("--listen=127.0.0.1:{socks_port}").as_str(),
            addr.as_str(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("failed to start tailcat socks ({bin}): {e}"))?;

    // Give the tunnel a moment to come up before the forwarder starts
    // serving (otherwise first requests race the tunnel bootstrap).
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    if let Ok(Some(_)) = child.try_wait() {
        return Err("tailcat socks exited immediately (bad address or no network)".into());
    }

    let (tx, rx) = tokio::sync::watch::channel(false);
    let target = format!("server.tailcat:{pipe_port}");
    let open_to_local_programs = settings_file(&app, ACCESS_FILE).is_some_and(|file| read_open(&file));
    state.open.send_replace(open_to_local_programs);
    let door = Door::new(proxy_port, key.clone(), state.open.subscribe());
    let forwarder = tokio::spawn(async move {
        if let Err(e) = crate::tailcat_proxy::run(
            proxy_listener,
            target,
            socks_port,
            door,
            rx,
        )
        .await
        {
            log::warn!("[tailcat] local forwarder stopped: {e}");
        }
    });

    let whole = state.whole.lock().map_err(|e| e.to_string())?;
    *state.child.lock().map_err(|e| e.to_string())? = Some(child);
    *state.socks_port.lock().map_err(|e| e.to_string())? = Some(socks_port);
    *state.proxy_port.lock().map_err(|e| e.to_string())? = Some(proxy_port);
    *state.shutdown.lock().map_err(|e| e.to_string())? = Some(tx);
    *state.forwarder.lock().map_err(|e| e.to_string())? = Some(forwarder);
    *state.key.lock().map_err(|e| e.to_string())? = Some(key.clone());
    drop(whole);
    if let Some(Err(error)) = ports.map(|file| keep_port(&file, &addr, proxy_port)) {
        // The next connection gets another address and asks for a new sign-in.
        log::warn!("[tailcat] could not remember the port of this server: {error}");
    }
    Ok(TailcatConnectResult {
        socks_port,
        proxy_port,
        tunnel_key: key,
        same_address,
        open_to_local_programs,
    })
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

pub(crate) fn stop(state: &TailcatState) -> Result<(), String> {
    *state.key.lock().map_err(|e| e.to_string())? = None;
    if let Some(tx) = state.shutdown.lock().map_err(|e| e.to_string())?.take() {
        let _ = tx.send(true);
    }
    if let Some(forwarder) = state.forwarder.lock().map_err(|e| e.to_string())?.take() {
        forwarder.abort();
    }
    let mut guard = state.child.lock().map_err(|e| e.to_string())?;
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    *state.socks_port.lock().map_err(|e| e.to_string())? = None;
    *state.proxy_port.lock().map_err(|e| e.to_string())? = None;
    Ok(())
}

#[tauri::command]
pub fn tailcat_status(window: tauri::WebviewWindow, state: tauri::State<TailcatState>) -> Result<TailcatTunnelStatus, String> {
    only_main(&window)?;
    let _whole = state.whole.lock();
    let forwarder_alive = state.forwarder.lock().ok()
        .and_then(|task| task.as_ref().map(|task| !task.is_finished()))
        .unwrap_or(false);
    let mut connected = false;
    if let Ok(mut guard) = state.child.lock() {
        match guard.as_mut() {
            Some(child) => {
                // try_wait needs &mut; a dead child clears the tunnel state.
                match child.try_wait() {
                    Ok(Some(_)) => {
                        *guard = None;
                    }
                    Ok(None) if forwarder_alive => connected = true,
                    Err(_) => {}
                    _ => {}
                }
            }
            None => {}
        }
        if !connected {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
    if !connected {
        if let Ok(mut shutdown) = state.shutdown.lock() {
            if let Some(tx) = shutdown.take() { let _ = tx.send(true); }
        }
        if let Ok(mut forwarder) = state.forwarder.lock() {
            if let Some(task) = forwarder.take() { task.abort(); }
        }
        if let Ok(mut port) = state.socks_port.lock() { *port = None; }
        if let Ok(mut port) = state.proxy_port.lock() { *port = None; }
        if let Ok(mut key) = state.key.lock() { *key = None; }
    }
    Ok(TailcatTunnelStatus {
        connected,
        socks_port: state.socks_port.lock().ok().and_then(|p| *p),
        proxy_port: state.proxy_port.lock().ok().and_then(|p| *p),
        tunnel_key: state.key.lock().ok().and_then(|key| key.clone()),
        open_to_local_programs: *state.open.borrow(),
    })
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
        *state.proxy_port.lock().unwrap() = Some(41000);
        *state.key.lock().unwrap() = Some("abc".into());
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

    #[tokio::test]
    async fn a_port_in_use_is_left_alone() {
        let (first, same) = listener_for(None).await.unwrap();
        assert!(!same);
        let port = first.local_addr().unwrap().port();
        let (second, same) = listener_for(Some(port)).await.unwrap();
        assert!(!same && second.local_addr().unwrap().port() != port);
        drop(first);
        let (again, same) = listener_for(Some(port)).await.unwrap();
        assert!(same && again.local_addr().unwrap().port() == port);
    }
}
