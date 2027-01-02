//! Desktop-owned Authority: one persistent community, the ordinary server/data
//! format, and a private stdin lifetime lease. No arbitrary executable/URL IPC.
mod archive;
mod bounded;
#[cfg(not(mobile))]
mod lan;
mod process;
mod profile;

use process::OwnedServer;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

type Result<T> = std::result::Result<T, String>;
#[derive(Default)]
pub struct HostState(pub tokio::sync::Mutex<Host>);
/// Who reaches the place besides this computer. Every start by hand begins with nobody.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
enum Open {
    #[default]
    Nobody,
    /// Friends in other houses, over private access. The home network stays shut.
    Away,
    /// The home network, and friends in other houses.
    Home,
}
impl Open {
    fn name(self) -> &'static str {
        match self {
            Self::Nobody => "local",
            Self::Away => "away",
            Self::Home => "lan",
        }
    }
    fn listener(self) -> &'static str {
        if self == Self::Home {
            "0.0.0.0"
        } else {
            "127.0.0.1"
        }
    }
}
#[derive(Default)]
pub struct Host {
    child: Option<OwnedServer>,
    address: Option<SocketAddr>,
    open: Open,
    /// This run of the app has done what was ticked for its start, or there was nothing to do.
    began: bool,
    error: Option<String>,
    clean: bool,
    lease: Option<profile::ProfileLease>,
    bootstrap_token: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    running: bool,
    ready: bool,
    setup_required: Option<bool>,
    local_url: Option<String>,
    sharing: &'static str,
    /// Open for other houses, but private access is switched off: nobody gets in.
    away_off: bool,
    /// Somebody switched private access off in Admin. An invitation switches it on again, and the page says so before.
    access_off: bool,
    by_itself: bool,
    error: Option<String>,
    data_directory: String,
    backup_ids: Vec<String>,
    binary_available: bool,
    build_revision: &'static str,
    test_build: bool,
    has_community: bool,
    server_id: Option<String>,
    community_name: Option<String>,
    log_directory: String,
}

pub(crate) fn authorize(window: &tauri::WebviewWindow) -> Result<()> {
    if cfg!(mobile) {
        return Err("Hosting runs on desktop, not this mobile client".into());
    }
    let url = window.url().map_err(|e| e.to_string())?;
    if !local_main_origin(window.label(), &url, cfg!(debug_assertions)) {
        return Err("Hosting controls are available only in Wabi's local main window".into());
    }
    Ok(())
}

pub(crate) fn local_main_origin(label: &str, url: &url::Url, development: bool) -> bool {
    label == "main" && crate::own_page::is_own_page(url, development)
}

pub(crate) fn host_cors_origins(development: bool) -> String {
    let packaged = "tauri://localhost,http://tauri.localhost,https://tauri.localhost";
    if development {
        format!("{packaged},http://localhost:5173")
    } else {
        packaged.to_string()
    }
}
/// The only CORS origin list a desktop-hosted Authority is started with.
pub(crate) fn authority_cors_origins() -> String {
    host_cors_origins(cfg!(debug_assertions))
}
fn root(app: &tauri::AppHandle) -> Result<PathBuf> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("hosting");
    archive::private_dir(&root)?;
    Ok(root)
}
pub(crate) fn binary(app: &tauri::AppHandle) -> Result<PathBuf> {
    // Tauri externalBin is installed beside the executable, never searched
    // in the working directory or an untrusted PATH supplied by the frontend.
    let filename = if cfg!(windows) {
        "wabi-server.exe"
    } else {
        "wabi-server"
    };
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    let parent = executable
        .parent()
        .ok_or("Cannot locate application directory")?;
    let mut candidates = vec![parent.join(filename)];
    if let Ok(resources) = app.path().resource_dir() {
        candidates.push(resources.join(filename));
    }
    candidates.into_iter().find(|p| p.is_file())
        .ok_or_else(|| "This installation does not include the Authority. Install a Wabi hosting package; Docker and Node are not required.".into())
}
fn client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| e.to_string())
}
async fn local_request(
    host: &Host,
    path: &str,
    body: Option<Value>,
    token: Option<&str>,
) -> Result<Value> {
    local_request_from(host, path, body, token, None).await
}
/// `device_proof` tells the Authority that this window signed in before, so it
/// counts this window's wrong passwords apart from everybody else's.
async fn local_request_from(
    host: &Host,
    path: &str,
    body: Option<Value>,
    token: Option<&str>,
    device_proof: Option<&str>,
) -> Result<Value> {
    let address = host.address.ok_or("Start the community first")?;
    let url = format!("http://127.0.0.1:{}{path}", address.port());
    let client = client()?;
    let mut request = if let Some(body) = body {
        client.post(url).json(&body)
    } else {
        client.get(url)
    };
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(proof) = device_proof {
        request = request.header("X-Wabi-Device-Proof", proof);
    }
    if path.starts_with("/api/auth/") {
        // A password check may have to wait its turn.
        request = request.timeout(Duration::from_secs(15));
    }
    if path == "/api/invites" || path.starts_with("/api/addons/tailcat/") {
        // The server asks the relays for a way in first.
        request = request.timeout(Duration::from_secs(40));
    }
    if path == "/api/auth/register" {
        request = request.header(
            "X-Wabi-Bootstrap-Token",
            host.bootstrap_token
                .as_deref()
                .ok_or("Owner setup lease is unavailable; restart the community")?,
        );
    }
    let mut response = request
        .send()
        .await
        .map_err(|e| format!("Local Authority did not respond: {e}"))?;
    let status = response.status();
    if response.content_length().unwrap_or(0) > 1024 * 1024 {
        return Err("Unexpectedly large Authority response".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Cannot read Authority response".to_string())?
    {
        bounded::append(&mut bytes, &chunk, 1024 * 1024).map_err(|e| e.to_string())?;
    }
    let body: Value =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid Authority response".to_string())?;
    if !status.is_success() {
        // Report server errors, never include request headers/passwords/tokens.
        let message = body
            .get("error")
            .and_then(Value::as_str)
            .or_else(|| body.get("message").and_then(Value::as_str))
            .unwrap_or("Request refused");
        return Err(format!("{message} ({status})"));
    }
    Ok(body)
}
fn check_exit(host: &mut Host) -> Result<()> {
    if let Some(child) = host.child.as_mut() {
        if let Some(status) = child.exited().map_err(|e| e.to_string())? {
            host.clean = status.success();
            host.error = Some(format!("The community stopped unexpectedly ({status}). Data was kept. Restart it or check the logs."));
            host.child = None;
            host.address = None;
            host.bootstrap_token = None;
        }
    }
    Ok(())
}
async fn stop(host: &mut Host) -> Result<bool> {
    host.address = None;
    host.bootstrap_token = None;
    if let Some(mut child) = host.child.take() {
        // Blocking shutdown runs off the async executor and never uses a saved PID.
        host.clean = tokio::task::spawn_blocking(move || child.stop(Duration::from_secs(10)))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        if !host.clean {
            host.error = Some("The server needed a forced stop. Restart and check recovery before taking a backup.".into());
        }
    }
    Ok(host.clean)
}
/// The Authority child process before any opt-in extras: a cleared
/// environment and the fixed settings every desktop-hosted Authority receives.
fn authority_command(
    executable: &Path,
    root: &Path,
    port: u16,
    open: Open,
    bootstrap_token: &str,
) -> Command {
    let mut command = Command::new(executable);
    command.env_clear();
    // OS runtime variables only. Never inherit WABI_ADMIN_USER_IDS, root keys,
    // maintenance modes, helper settings, uploads paths or deployment secrets.
    for key in [
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "LANG",
        "LC_ALL",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    command.args(["--host", open.listener(), "--port", &port.to_string(), "--data-dir"])
        .arg(root.join("data"))
        .args(["--print-bound-address", "--shutdown-on-stdin-close", "--desktop-managed"])
        .current_dir(root)
        .env("WABI_SERVER_ROLE", "authority").env("WABI_MESH_ENABLED", "false")
        .env("WABI_DESKTOP_BOOTSTRAP_TOKEN", bootstrap_token)
        .env("WABI_LOG_DIR", root.join("logs"))
        .env("WABI_UPLOADS_DIR", root.join("data/uploads"))
        .env("WABI_CORS_ORIGINS", authority_cors_origins());
    // "Only me" holds for private access too, whatever is switched on in Admin.
    if open == Open::Nobody {
        command.env("WABI_TAILCAT_HOLD", "1");
    }
    command
}
async fn start_inner(app: &tauri::AppHandle, host: &mut Host, open: Open) -> Result<()> {
    check_exit(host)?;
    if host.child.is_some() {
        return Ok(());
    }
    let root = root(app)?;
    let executable = binary(app)?;
    if host.lease.is_none() {
        host.lease = Some(profile::ProfileLease::acquire(&root)?);
    }
    let settings = profile::load(&root)?;
    if let Some(settings) = &settings {
        profile::validate_identity(&root, settings)?;
    }
    let port = settings.as_ref().map_or(0, |settings| settings.port);
    let bootstrap_token = profile::bootstrap_token()?;
    archive::private_dir(&root.join("data"))?;
    archive::private_dir(&root.join("logs"))?;
    // First desktop communities are invite-only. Never overwrite an operator's
    // existing policy, and never reopen registration because parsing failed.
    let policy = root.join("data/admin_policies.json");
    match fs::read(&policy) {
        Ok(bytes) => {
            let value: Value = serde_json::from_slice(&bytes).map_err(|_| {
                "Damaged admission policy; repair or restore it before starting".to_string()
            })?;
            if !value.is_object() {
                return Err("Invalid admission policy".into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            archive::write_private(&policy, br#"{"auth_policy":{"mode":"invite","allowRegister":true,"allowGuest":false,"emailVerifyRequired":false}}"#)?;
        }
        Err(error) => return Err(error.to_string()),
    }
    let mut command = authority_command(&executable, &root, port, open, &bootstrap_token);
    // The field pilot is a deliberate local opt-in. Forward only its exact
    // enabled value; keep the desktop Authority's general env isolation.
    if std::env::var("WABI_FIELD_PILOT").as_deref() == Ok("1") {
        command.env("WABI_FIELD_PILOT", "1");
    }
    // Optional bundled private transport remains a helper, never the Authority.
    let tailcat = executable.with_file_name(if cfg!(windows) {
        "tailcat.exe"
    } else {
        "tailcat"
    });
    if tailcat.is_file() {
        command.env("WABI_TAILCAT_BINARY", tailcat);
    }
    let mut child = OwnedServer::spawn(&mut command)
        .map_err(|e| format!("Cannot launch the bundled Authority: {e}"))?;
    let pid = child.pid();
    if let Some(errors) = child.errors() {
        let log = root.join("logs").join(format!(
            "startup-{pid}-{}.log",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_nanos()
        ));
        archive::write_private(&log, b"")?;
        std::thread::Builder::new()
            .name("wabi-host-errors".into())
            .spawn(move || {
                use std::io::Write;
                if let Ok(mut file) = fs::OpenOptions::new().append(true).open(log) {
                    // Always drain stderr so a full pipe cannot stall the Authority.
                    // Bound retained startup diagnostics to one MiB per launch.
                    let mut remaining = 1024 * 1024;
                    let _ = bounded::for_each_line(std::io::BufReader::new(errors), 8192, |line| {
                        if line.len() + 1 <= remaining {
                            let _ = writeln!(file, "{line}");
                            remaining -= line.len() + 1;
                        }
                    });
                }
            })
            .map_err(|e| e.to_string())?;
    }
    let output = child.output().ok_or("Authority output pipe unavailable")?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("wabi-host-address".into())
        .spawn(move || {
            let mut sender = Some(tx);
            let _ = bounded::for_each_line(std::io::BufReader::new(output), 8192, |line| {
                if let Ok(value) = serde_json::from_str::<Value>(line) {
                    if value["event"] == "wabi-listener-bound"
                        && value["protocolVersion"] == 1
                        && value["pid"] == pid
                    {
                        if let Some(tx) = sender.take() {
                            let _ = tx.send(value["address"].as_str().unwrap_or("").to_string());
                        }
                    }
                }
            });
        })
        .map_err(|e| e.to_string())?;
    host.child = Some(child);
    host.error = None;
    host.clean = false;
    host.open = open;
    host.bootstrap_token = Some(bootstrap_token);
    let result: Result<()> = async {
        let value = tokio::time::timeout(Duration::from_secs(60), rx).await
            .map_err(|_| "Authority startup timed out; inspect hosting/logs".to_string())?
            .map_err(|_| "Authority stopped during startup. The port may be occupied, data locked, or recovery may have failed; inspect hosting/logs.".to_string())?;
        let address: SocketAddr = value.parse().map_err(|_| "Invalid Authority listener record".to_string())?;
        if address.ip().to_string() != open.listener() || address.port() == 0 || (port != 0 && port != address.port()) { return Err("Authority did not honor its requested listener".into()); }
        host.address = Some(address);
        // A bound socket is not application readiness.
        let mut ready = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        while tokio::time::Instant::now() < deadline {
            check_exit(host)?;
            if host.child.is_none() { return Err("Authority exited before becoming ready".into()); }
            if local_request(host, "/readyz", None, None).await.is_ok()
                && local_request(host, "/api/setup/status", None, None).await.is_ok_and(|value| value["setupRequired"].is_boolean())
            { ready = true; break; }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        if !ready { return Err("Authority did not become ready".into()); }
        if port == 0 {
            profile::save_new(&root, address.port())?;
        }
        Ok(())
    }.await;
    if let Err(error) = result {
        let _ = stop(host).await;
        host.error = Some(error.clone());
        return Err(error);
    }
    Ok(())
}
/// What was ticked on the page "Your friends can't get in yet": after a start of the app the place
/// opens without a press, for friends in other houses only. Whoever asks first after the start
/// waits for it, so no page says "closed" meanwhile. Stopping it by hand holds until the next start.
async fn begin(app: &tauri::AppHandle, host: &mut Host) {
    if std::mem::replace(&mut host.began, true) || host.child.is_some() {
        return;
    }
    if root(app).is_ok_and(|root| profile::by_itself(&root)) {
        if let Err(error) = start(app, host, Open::Away).await {
            log::warn!("[hosting] the place did not open by itself: {error}");
        }
    }
}
/// At the start of the app, whatever page it opens with.
pub fn open_by_itself(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        begin(&app, &mut *app.state::<HostState>().0.lock().await).await;
    });
}
async fn start(app: &tauri::AppHandle, host: &mut Host, open: Open) -> Result<()> {
    let result = start_inner(app, host, open).await;
    if let Err(error) = &result {
        host.error = Some(error.clone());
    }
    result
}
/// The choice the server keeps (`core/addons/tailcat/backend/src/store.rs`). Opening the place for other
/// houses does not change it: an owner may have switched it off in Admin.
///
/// Nothing when it was never switched on or off here.
fn private_access(root: &Path) -> Option<bool> {
    let settings: Value = serde_json::from_slice(&fs::read(root.join("data/tailcat/settings.json")).ok()?).ok()?;
    settings["enabled"].as_bool()
}
async fn status(app: &tauri::AppHandle, host: &mut Host) -> Result<HostStatus> {
    check_exit(host)?;
    let root = root(app)?;
    let settings = match profile::load(&root) {
        Ok(settings) => settings,
        Err(error) => {
            host.error = Some(error);
            None
        }
    };
    let healthy = host.child.is_some() && local_request(host, "/readyz", None, None).await.is_ok();
    let setup = if healthy {
        local_request(host, "/api/setup/status", None, None)
            .await
            .ok()
            .and_then(|v| v["setupRequired"].as_bool())
    } else {
        None
    };
    let error = if host.child.is_some() && setup.is_none() {
        Some("The server process is running but is not ready. Restart it, or open the hosting folder to inspect logs; data is kept.".to_string())
    } else {
        host.error.clone()
    };
    let community_name = fs::read(root.join("data/admin_policies.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| {
            value["frontend_app_metadata"]["displayName"]
                .as_str()
                .map(str::to_string)
        });
    let mut ids = Vec::new();
    if let Ok(entries) = fs::read_dir(root.join("backups")) {
        for entry in entries.flatten() {
            let id = entry.file_name().to_string_lossy().into_owned();
            if archive::checked_snapshot(&root.join("backups"), &id).is_ok()
                && entry.path().join("manifest.json").is_file()
            {
                ids.push(id);
            }
        }
    }
    ids.sort();
    ids.reverse();
    let access = private_access(&root);
    Ok(HostStatus {
        running: host.child.is_some(),
        ready: setup.is_some(),
        setup_required: setup,
        local_url: host
            .address
            .map(|a| a.port())
            .or_else(|| settings.as_ref().map(|s| s.port))
            .map(|port| format!("http://127.0.0.1:{port}")),
        sharing: host.open.name(),
        away_off: host.child.is_some() && host.open == Open::Away && access != Some(true),
        access_off: access == Some(false),
        by_itself: profile::by_itself(&root),
        error,
        data_directory: root.join("data").display().to_string(),
        backup_ids: ids,
        binary_available: binary(app).is_ok(),
        build_revision: option_env!("WABI_SOURCE_REVISION").unwrap_or("unrecorded-local-build"),
        test_build: app.config().identifier == "chat.wabi.hosttest",
        has_community: root.join("host.json").exists() || root.join("data/wabidb").exists(),
        server_id: settings.map(|s| s.server_id),
        community_name,
        log_directory: root.join("logs").display().to_string(),
    })
}

#[tauri::command]
pub async fn host_status(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
) -> Result<HostStatus> {
    authorize(&window)?;
    let mut host = state.0.lock().await;
    begin(&app, &mut host).await;
    status(&app, &mut host).await
}
#[tauri::command]
pub async fn host_start(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
) -> Result<HostStatus> {
    authorize(&window)?;
    let mut host = state.0.lock().await;
    host.began = true;
    start(&app, &mut host, Open::Nobody).await?;
    status(&app, &mut host).await
}
#[tauri::command]
pub async fn host_stop(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
) -> Result<HostStatus> {
    authorize(&window)?;
    let mut host = state.0.lock().await;
    stop(&mut host).await?;
    status(&app, &mut host).await
}
#[tauri::command]
pub async fn host_restart(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
) -> Result<HostStatus> {
    authorize(&window)?;
    let mut host = state.0.lock().await;
    let open = host.open;
    stop(&mut host).await?;
    start(&app, &mut host, open).await?;
    status(&app, &mut host).await
}
#[tauri::command]
pub async fn host_sharing(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
    lan: bool,
    away: Option<bool>,
    confirm: bool,
) -> Result<HostStatus> {
    authorize(&window)?;
    if !confirm {
        return Err(
            "Confirm the connection interruption and network exposure before changing sharing"
                .into(),
        );
    }
    let open = match (lan, away) {
        (true, _) => Open::Home,
        (false, Some(true)) => Open::Away,
        (false, _) => Open::Nobody,
    };
    let mut host = state.0.lock().await;
    if open != Open::Nobody
        && local_request(&host, "/api/setup/status", None, None).await?["setupRequired"] != false
    {
        return Err("Create the owner account locally before enabling network access".into());
    }
    if !stop(&mut host).await? {
        return Err("Server did not stop cleanly; restart locally before changing sharing".into());
    }
    start(&app, &mut host, open).await?;
    status(&app, &mut host).await
}
/// The tick for the next starts. It opens and shuts nothing now.
#[tauri::command]
pub async fn host_by_itself(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
    on: bool,
) -> Result<HostStatus> {
    authorize(&window)?;
    let mut host = state.0.lock().await;
    profile::set_by_itself(&root(&app)?, on)?;
    status(&app, &mut host).await
}
/// Read local interface metadata on demand; this never changes the listener or
/// treats an address as proof of reachability from another device.
#[tauri::command]
pub async fn host_lan_addresses(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, HostState>,
) -> Result<Vec<String>> {
    authorize(&window)?;
    #[cfg(mobile)]
    {
        let _ = state;
        Err("Hosting runs on desktop, not this mobile client".into())
    }
    #[cfg(not(mobile))]
    {
        let mut host = state.0.lock().await;
        check_exit(&mut host)?;
        let port = host
            .address
            .filter(|_| host.child.is_some())
            .ok_or("Start the community before finding its network address")?
            .port();
        let addresses = tokio::task::spawn_blocking(move || lan::addresses(port))
            .await
            .map_err(|_| "Network address discovery was interrupted. Try again.".to_string())??;
        check_exit(&mut host)?;
        if host.child.is_none() {
            return Err("The community stopped while checking its network addresses. Restart it and try again.".into());
        }
        Ok(addresses)
    }
}
#[tauri::command]
pub async fn host_account(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, HostState>,
    username: String,
    password: String,
    register: bool,
    handle: Option<String>,
    community_name: Option<String>,
    starter_channels: Option<Vec<Value>>,
    device_proof: Option<String>,
) -> Result<Value> {
    authorize(&window)?;
    let host = state.0.lock().await;
    if register
        && (host.open != Open::Nobody
            || local_request(&host, "/api/setup/status", None, None).await?["setupRequired"]
                != true)
    {
        return Err("Owner setup is allowed only for an unclaimed local community".into());
    }
    local_request_from(
        &host,
        if register {
            "/api/auth/register"
        } else {
            "/api/auth/login"
        },
        Some(json!({"username":username,"password":password,"handle":handle,"communityName":community_name,"starterChannels":starter_channels})),
        None,
        device_proof.as_deref().filter(|_| !register),
    )
    .await
}
/// What the owner picked: for whom, how many, how long and a role. The server
/// decides what is allowed (`api/invites.rs`); this only names the fields that go there.
#[derive(Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Invitation {
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_in_hours: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    forever: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    uses: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    no_limit: Option<bool>,
    #[serde(rename = "for", skip_serializing_if = "Option::is_none")]
    for_whom: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    role_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    once: Option<String>,
}
/// The invitation works over the home network and, with `anywhere`, with a key of
/// its own from other homes too (`docs/plans/2026-09-01-tailcat-private-access.md`). Without a way out
/// of this home it still works at home: then `door` is missing and `doorProblem`
/// says why.
#[tauri::command]
pub async fn host_invite(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
    token: String,
    invitation: Invitation,
    anywhere: Option<bool>,
) -> Result<Value> {
    authorize(&window)?;
    invite(&state.0, || crate::tailcat::mint(&app), &token, &invitation, anywhere == Some(true)).await
}
const CHANGED: &str = "The place was closed or opened differently meanwhile. Invite again";
/// The way out of this home can take 20 seconds. Nobody waits for the host's state
/// meanwhile: the page asks for it all the time, and "Stop" needs it. So before every
/// step this looks whether the place is still open to the same people: what somebody
/// has just shut, an invitation must not open again.
async fn invite(
    state: &tokio::sync::Mutex<Host>,
    mint: impl FnOnce() -> Result<(String, String)>,
    token: &str,
    invitation: &Invitation,
    anywhere: bool,
) -> Result<Value> {
    let wanted = serde_json::to_value(invitation).map_err(|error| error.to_string())?;
    let host = {
        let now = state.lock().await;
        Host { address: now.address, open: now.open, ..Host::default() }
    };
    let ask = async |path: &str, body: Value| {
        let now = state.lock().await;
        let same = now.address == host.address && now.open == host.open;
        drop(now);
        if same { local_request(&host, path, Some(body), Some(token)).await } else { Err(CHANGED.to_string()) }
    };
    if local_request(&host, "/api/setup/status", None, None).await?["setupRequired"] != false {
        return Err("Finish creating the owner before inviting anyone".into());
    }
    let far = async {
        if host.open == Open::Nobody {
            return Err("The place is open to nobody yet".to_string());
        }
        let (private, public) = mint()?;
        ask("/api/addons/tailcat/enable", json!({"confirm": true})).await?;
        let mut body = wanted.clone();
        body["doorKey"] = json!(public);
        let mut made = ask("/api/invites", body).await?;
        if !made["door"].is_object() {
            return Err("The server gave no address".to_string());
        }
        // From here it goes into the message, and the owner's own app keeps it to write the message again
        // (`frontend/src/lib/invitationWay.ts`). The server never gets it.
        made["door"]["key"] = json!(private);
        Ok(made)
    };
    let problem = if anywhere {
        match far.await {
            Ok(made) => return Ok(made),
            Err(problem) if problem == CHANGED => return Err(problem),
            // The home network is shut, so an invitation for it would lead nowhere.
            Err(problem) if host.open == Open::Away => {
                return Err(format!("No way out of this house right now: {problem}"))
            }
            Err(problem) => Some(problem),
        }
    } else {
        None
    };
    let mut made = ask("/api/invites", wanted.clone()).await?;
    if let Some(problem) = problem {
        log::warn!("[hosting] this invitation works at home only: {problem}");
        made["doorProblem"] = json!(problem);
    }
    Ok(made)
}
#[tauri::command]
pub async fn host_backup(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
    confirm: bool,
) -> Result<HostStatus> {
    authorize(&window)?;
    if !confirm {
        return Err("A backup pauses this community; confirmation required".into());
    }
    let mut host = state.0.lock().await;
    let resume = host.child.is_some();
    let open = host.open;
    let root = root(&app)?;
    if host.lease.is_none() {
        host.lease = Some(profile::ProfileLease::acquire(&root)?);
    }
    if !stop(&mut host).await? {
        return Err(
            "No snapshot taken: a clean stop is required. Start the server and retry.".into(),
        );
    }
    archive::private_dir(&root.join("backups"))?;
    let id = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos()
        .to_string();
    let data = root.join("data");
    let dest = root.join("backups").join(id);
    let result = tokio::task::spawn_blocking(move || archive::snapshot(&data, &dest))
        .await
        .map_err(|e| e.to_string())?;
    let restart = if resume {
        start(&app, &mut host, open).await
    } else {
        Ok(())
    };
    result?;
    restart?;
    status(&app, &mut host).await
}
#[tauri::command]
pub async fn host_restore(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
    id: String,
    confirm: bool,
) -> Result<HostStatus> {
    authorize(&window)?;
    if !confirm {
        return Err("Restore replaces current content; explicit confirmation required".into());
    }
    let mut host = state.0.lock().await;
    let root = root(&app)?;
    if host.lease.is_none() {
        host.lease = Some(profile::ProfileLease::acquire(&root)?);
    }
    let backup = archive::checked_snapshot(&root.join("backups"), &id)?;
    if let Some(settings) = profile::load(&root)? {
        if profile::identity(&backup.join("data"))? != settings.server_id {
            return Err("This backup belongs to a different community; the current community was not changed".into());
        }
    }
    archive::validate(&backup)?; // Validate before stopping anything.
    if host.child.is_some() && !stop(&mut host).await? {
        return Err("Restore cancelled because the server did not stop cleanly".into());
    }
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let staging = root.join(format!("restore-{suffix}"));
    let original = root.join(format!("before-restore-{suffix}"));
    let data = root.join("data");
    let (copy_backup, copy_data, copy_staging, copy_original) = (
        backup.clone(),
        data.clone(),
        staging.clone(),
        original.clone(),
    );
    let had_data = tokio::task::spawn_blocking(move || {
        archive::install_restore(&copy_backup, &copy_data, &copy_staging, &copy_original)
    })
    .await
    .map_err(|e| e.to_string())??;
    if let Err(error) = start(&app, &mut host, Open::Nobody).await {
        let failed = root.join(format!("failed-restore-{suffix}"));
        if let Err(rollback) = archive::rollback_restore(&data, &original, &failed, had_data) {
            return Err(format!("Restore could not start ({error}). The original is preserved at {}. Recovery stopped without deleting any data: {rollback}", original.display()));
        }
        return Err(format!(
            "Restored data did not start; the original data was put back. {error}"
        ));
    }
    // Keep the pre-restore tree for manual recovery; do not delete user data.
    status(&app, &mut host).await
}
#[tauri::command]
pub fn host_open_folder(window: tauri::WebviewWindow, app: tauri::AppHandle) -> Result<()> {
    authorize(&window)?;
    open::that(root(&app)?).map_err(|e| e.to_string())
}
#[tauri::command]
pub fn host_quit(window: tauri::WebviewWindow, app: tauri::AppHandle) -> Result<()> {
    authorize(&window)?;
    // The shared ExitRequested handler drains the owned Authority first.
    app.exit(0);
    Ok(())
}
pub async fn shutdown(app: tauri::AppHandle) {
    if let Some(state) = app.try_state::<HostState>() {
        let mut host = state.0.lock().await;
        host.began = true; // nothing opens by itself any more
        let _ = stop(&mut host).await;
    }
}

#[cfg(test)]
mod tests {
    use super::{authority_command, authority_cors_origins, host_cors_origins, invite, local_main_origin, private_access, Host, Invitation, Open, CHANGED};
    use std::{ffi::OsStr, path::Path};

    /// "Open to friends in other houses" stands there only while that is so, and "switched off" only when somebody did it.
    #[test]
    fn private_access_is_on_or_off_only_when_the_server_keeps_it_so() {
        let root = std::env::temp_dir().join(format!("wabi-host-private-access-{}", std::process::id()));
        let file = root.join("data/tailcat/settings.json");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        assert_eq!(private_access(&root), None, "never switched on");
        for (kept, on) in [(r#"{"enabled": true, "pipe_port": null}"#, Some(true)), (r#"{"enabled": false}"#, Some(false)), ("{}", None), ("", None), (r#"{"enabled": "true"}"#, None)] {
            std::fs::write(&file, kept).unwrap();
            assert_eq!(private_access(&root), on, "{kept}");
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// The way out of this home can take 20 seconds. The page looks every few, and "Stop" has to work.
    #[tokio::test]
    async fn nobody_waits_for_an_invitation_that_is_being_made() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let state = tokio::sync::Mutex::new(Host { address: server.local_addr().ok(), open: Open::Away, ..Host::default() });
        let answers = async |shut_at: usize| {
            let mut asked = Vec::new();
            for said in [r#"{"setupRequired":false}"#, "{}", r#"{"token":"t","door":{"address":"tcA","port":3003}}"#] {
                let (mut line, _) = server.accept().await.unwrap();
                let mut read = vec![0; 4096];
                let length = line.read(&mut read).await.unwrap();
                asked.push(String::from_utf8_lossy(&read[..length]).split(' ').nth(1).unwrap().to_string());
                let mut host = state.try_lock().unwrap_or_else(|_| panic!("held during {asked:?}"));
                if asked.len() == shut_at { host.open = Open::Nobody; }
                drop(host);
                let answer = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{said}", said.len());
                line.write_all(answer.as_bytes()).await.unwrap();
                if asked.len() == shut_at { break; }
            }
            asked
        };
        let invitation = Invitation { expires_in_hours: Some(24), uses: Some(1), ..Invitation::default() };
        let mint = || Ok(("private".to_string(), "nodekey:public".to_string()));
        let (made, asked) = tokio::join!(invite(&state, mint, "token", &invitation, true), answers(9));
        assert_eq!(made.unwrap()["door"]["key"], "private");
        assert_eq!(asked, ["/api/setup/status", "/api/addons/tailcat/enable", "/api/invites"]);
        // "Only me" comes in between: nothing of the invitation reaches the place any more.
        for shut_at in [1, 2] {
            state.lock().await.open = Open::Home;
            let (made, asked) = tokio::join!(invite(&state, mint, "token", &invitation, true), answers(shut_at));
            assert_eq!((made.unwrap_err().as_str(), asked.len()), (CHANGED, shut_at));
        }
    }

    /// The server gets the page's words as they are, and no field that was not picked.
    #[test]
    fn an_invitation_goes_to_the_server_as_it_was_picked() {
        for picked in [
            serde_json::json!({"expiresInHours": 168, "uses": 1}),
            serde_json::json!({"forever": true, "noLimit": true, "for": "Mia", "roleId": "community-a"}),
        ] {
            let read: Invitation = serde_json::from_value(picked.clone()).unwrap();
            assert_eq!(serde_json::to_value(&read).unwrap(), picked);
        }
        // The key for other homes comes from this app, never from the page.
        assert!(serde_json::from_value::<Invitation>(serde_json::json!({"doorKey": "nodekey:x"})).is_err());
    }

    #[test]
    fn native_controls_require_the_local_main_origin() {
        for origin in [
            "tauri://localhost/host",
            "http://tauri.localhost/host",
            "https://tauri.localhost/host",
        ] {
            let url = url::Url::parse(origin).unwrap();
            assert!(local_main_origin("main", &url, false));
            assert!(!local_main_origin("model-viewer", &url, true));
        }
        for origin in [
            "https://example.com/host",
            "http://127.0.0.1:5173/host",
            "http://tauri.localhost:9999/host",
            "tauri://localhost:9999/host",
            "http://user@tauri.localhost/host",
            "https://tauri.localhost.evil.invalid/host",
        ] {
            assert!(!local_main_origin(
                "main",
                &url::Url::parse(origin).unwrap(),
                true
            ));
        }
        let dev = url::Url::parse("http://localhost:5173/host").unwrap();
        assert!(local_main_origin("main", &dev, true));
        assert!(!local_main_origin("main", &dev, false));
    }

    #[test]
    fn release_host_cors_excludes_the_dev_origin() {
        let release = host_cors_origins(false);
        assert!(!release.contains("localhost:5173"), "{release}");
        assert!(release.split(',').any(|origin| origin == "tauri://localhost"));
        assert!(host_cors_origins(true)
            .split(',')
            .any(|origin| origin == "http://localhost:5173"));
    }

    #[test]
    fn only_home_listens_to_the_network_and_only_nobody_holds_private_access_shut() {
        for (open, listener, held) in [
            (Open::Nobody, "127.0.0.1", true),
            (Open::Away, "127.0.0.1", false),
            (Open::Home, "0.0.0.0", false),
        ] {
            let command = authority_command(Path::new("wabi-server"), Path::new("root"), 0, open, "token");
            let args: Vec<_> = command.get_args().collect();
            assert_eq!(args[..2], [OsStr::new("--host"), OsStr::new(listener)], "{open:?}");
            let holds = command.get_envs().any(|(key, value)| key == OsStr::new("WABI_TAILCAT_HOLD") && value.is_some());
            assert_eq!(holds, held, "{open:?}");
        }
        assert_eq!(Open::default(), Open::Nobody);
    }

    #[test]
    fn authority_receives_build_appropriate_cors_origins() {
        // Read the value off the Command start_inner spawns, not the helper.
        let command = authority_command(
            Path::new("wabi-server"),
            Path::new("hosting-root"),
            0,
            Open::Nobody,
            "token",
        );
        let sent = command
            .get_envs()
            .find(|(key, _)| *key == OsStr::new("WABI_CORS_ORIGINS"))
            .and_then(|(_, value)| value)
            .and_then(OsStr::to_str)
            .expect("WABI_CORS_ORIGINS is set")
            .to_string();
        assert_eq!(sent, authority_cors_origins());
        let origins: Vec<&str> = sent.split(',').collect();
        assert!(origins.contains(&"tauri://localhost"), "{sent}");
        if cfg!(debug_assertions) {
            assert!(origins.contains(&"http://localhost:5173"), "{sent}");
        } else {
            // Release (cargo test --release): the dev origin must be absent.
            assert!(!sent.contains("localhost:5173"), "{sent}");
            assert_eq!(sent, host_cors_origins(false));
        }
    }
}
