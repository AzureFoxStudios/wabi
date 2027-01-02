//! Explicitly granted local workspaces. Detection is automatic; file writes stay manual.
//! Tokens are used for one request only and are never written to the workspace index.
use std::{collections::HashMap, fs, io::{Read, Write}, path::{Path, PathBuf}, sync::{Arc, Mutex, atomic::{AtomicU64, Ordering}}, time::Duration};
use anyhow::{anyhow, bail, Context, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{State, WebviewWindow};
#[cfg(not(mobile))]
use tauri_plugin_dialog::DialogExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

#[path = "lore_local_detection.rs"]
pub mod detection;

const META: &str = ".wabi-workspace";
const MAX_TRANSFER: u64 = 1024 * 1024 * 1024;
const MAX_INDEX: u64 = 8 * 1024 * 1024;
static NEXT: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
struct Grant {
    root: PathBuf,
    window: String,
    server: Url,
    channel: i64,
    identity: String,
    /// The folder is still linked to this other address. Nothing may be done with it here until the
    /// person says that both are the same server (`lore_local_adopt`).
    linked_at: Option<String>,
    gate: Arc<tokio::sync::Mutex<()>>,
}
#[derive(Default)]
pub struct LocalWorkspaceState(Mutex<HashMap<String, Grant>>);
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    handle: String, folder: String, identity: String, state: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    linked_at: Option<String>,
}
#[derive(Serialize)]
pub struct LocalFile { path: String, hash: String, size: u64 }
#[derive(Serialize)]
pub struct Scan { files: Vec<LocalFile>, ignore: String }

fn unique() -> String {
    format!("{}-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos(), NEXT.fetch_add(1, Ordering::Relaxed))
}
fn valid_path(path: &str) -> bool {
    !path.is_empty() && path.len() <= 4096 && !path.chars().any(|c| c.is_control() || c == '\\' || c == ':')
        && path.split('/').all(|p| {
            let stem = p.split('.').next().unwrap_or("").to_ascii_uppercase();
            !p.is_empty() && p != "." && p != ".." && !p.ends_with('.') && !p.ends_with(' ')
                && !["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"].contains(&stem.as_str())
        })
}
fn internal(path: &str) -> bool {
    path.split('/').any(|p| [".git", ".lore", ".wabi-sync", META, ".wabi-sync.json", ".wabiignore", ".loreignore", ".wabi-repo.json", ".ssh", ".gnupg", "node_modules", "target", ".svelte-kit", ".godot", "build", "dist", "data", "logs", ".DS_Store"].contains(&p)
        || p.starts_with(".env") || p.contains(".wabi-conflict-"))
}
fn grant(state: &LocalWorkspaceState, window: &WebviewWindow, handle: &str) -> Result<Grant> { open_for(state, window.label(), handle) }
fn open_for(state: &LocalWorkspaceState, window: &str, handle: &str) -> Result<Grant> {
    let grants = state.0.lock().map_err(|_| anyhow!("Workspace registry unavailable"))?;
    let g = grants.get(handle).context("Reconnect this local folder")?;
    if g.window != window { bail!("This window has no access to that local folder"); }
    if let Some(address) = &g.linked_at { bail!("This folder is still linked to {address}"); }
    Ok(g.clone())
}
/// Check every existing component, not just a prefix string. Never traverse symlinks.
fn checked(root: &Path, relative: &str, private: bool) -> Result<PathBuf> {
    if !valid_path(relative) || (!private && internal(relative)) { bail!("Unsafe or excluded path: {relative}"); }
    if fs::symlink_metadata(root)?.file_type().is_symlink() || root.canonicalize()?.as_path() != root { bail!("Linked root or an ancestor became a symlink"); }
    let mut path = root.to_path_buf();
    for part in relative.split('/') {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(m) if m.file_type().is_symlink() => bail!("Symlink paths are not supported: {relative}"),
            Ok(_) => {},
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {},
            Err(e) => return Err(e.into()),
        }
    }
    Ok(path)
}
fn meta_dir(root: &Path) -> Result<PathBuf> {
    let path = checked(root, META, true)?;
    fs::create_dir_all(&path)?;
    #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?; }
    Ok(path)
}
fn current_hash(path: &Path) -> Result<Option<String>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() => bail!("Expected a non-symlink regular file: {}", path.display()),
        Ok(_) => {},
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let mut file = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if !file.metadata()?.is_file() { bail!("Expected a regular file: {}", path.display()); }
    let mut hash = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop { let n = file.read(&mut buf)?; if n == 0 { break; } hash.update(&buf[..n]); }
    Ok(Some(format!("{:x}", hash.finalize())))
}
fn assert_local(g: &Grant, path: &str, expected: &Option<String>) -> Result<PathBuf> {
    let target = checked(&g.root, path, false)?;
    if current_hash(&target)? != *expected { bail!("{path} changed locally. Rescan and review it before retrying."); }
    Ok(target)
}
/// The address in an identity that differs from another one in nothing but the address: the same
/// account and the same project there. `None` for everything else.
fn other_address(stored: &str, wanted: &str) -> Option<String> {
    let parts = |identity: &str| serde_json::from_str::<(String, String, i64)>(identity).ok();
    let ((stored, account, project), (wanted, this_account, this_project)) = (parts(stored)?, parts(wanted)?);
    (stored != wanted && account == this_account && project == this_project).then_some(stored)
}
/// The index as it lies in the folder, whoever it belongs to. `None` only when there is no file:
/// a broken one is never taken for an empty one, or the next save would write over it.
fn stored_index(root: &Path) -> Result<Option<Value>> {
    let mut path = checked(root, &format!("{META}/state.json"), true)?;
    if !path.exists() {
        let previous = checked(root, &format!("{META}/state.previous.json"), true)?;
        if previous.exists() { path = previous; } else { return Ok(None); }
    }
    let metadata = fs::metadata(&path)?;
    if !metadata.is_file() || metadata.len() > MAX_INDEX { bail!("Workspace index must be a regular file under 8 MiB"); }
    Ok(Some(serde_json::from_slice(&fs::read(path)?)?))
}
/// The folder's index, and the other address when it is linked to this account and project there.
fn read_index(root: &Path, identity: &str) -> Result<(Value, Option<String>)> {
    let Some(value) = stored_index(root)? else { return Ok((Value::Null, None)); };
    let stored = value["identity"].as_str().unwrap_or_default();
    if value["version"] == 1 {
        if stored == identity { return Ok((value, None)); }
        if let Some(address) = other_address(stored, identity) { return Ok((value, Some(address))); }
    }
    let place = serde_json::from_str::<(String, String, i64)>(stored).map(|(address, _, _)| format!(" at {address}")).unwrap_or_default();
    bail!("This folder is linked to another project or account{place}. Wabi left it as it is, with everything you changed in it. Open that project to go on with it, or choose another folder for this one.");
}
fn write_index(g: &Grant, index: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(index)?;
    if bytes.len() as u64 > MAX_INDEX { bail!("Workspace index too large"); }
    let (temp, mut file) = temp_file(g)?; file.write_all(&bytes)?; file.sync_all()?; drop(file);
    let target = checked(&g.root, &format!("{META}/state.json"), true)?;
    // Keep one prior index, not a growing full-index backup on every checkbox click.
    let previous = checked(&g.root, &format!("{META}/state.previous.json"), true)?;
    if target.exists() {
        if previous.exists() { fs::remove_file(&previous)?; }
        fs::rename(&target, &previous)?;
    } // If recovering from a previous-only index, retain it until replacement succeeds.
    if let Err(e) = fs::rename(&temp.0, &target) {
        if previous.exists() { fs::rename(&previous, &target)?; }
        return Err(e.into());
    }
    Ok(())
}
/// Links the folder to this grant's address. What was known and ticked stays, and the index as it
/// was goes to the backups.
fn adopt(g: &Grant) -> Result<Value> {
    let (mut index, other) = read_index(&g.root, &g.identity)?;
    if other.is_none() { bail!("This folder is not linked to another address any more. Choose it again."); }
    let backups = checked(&g.root, &format!("{META}/backups"), true)?;
    fs::create_dir_all(&backups)?;
    let name = unique();
    fs::write(backups.join(format!("{name}.json")), serde_json::to_vec(&json!({"originalPath": format!("{META}/state.json"), "backup": name}))?)?;
    fs::write(backups.join(&name), serde_json::to_vec(&index)?)?;
    index["identity"] = json!(g.identity);
    write_index(g, &index)?;
    Ok(index)
}
/// Use a durable backup before replacing a file (including metadata). Never discard local bytes.
fn replace_with_backup(g: &Grant, target: &Path, temp: Option<&Path>, expected: &Option<String>) -> Result<()> {
    let backup_root = checked(&g.root, &format!("{META}/backups"), true)?;
    fs::create_dir_all(&backup_root)?;
    let backup = backup_root.join(unique());
    let existed = target.exists();
    if existed {
        let record = backup_root.join(format!("{}.json", backup.file_name().unwrap().to_string_lossy()));
        fs::write(&record, serde_json::to_vec(&json!({"originalPath": target.strip_prefix(&g.root)?.to_string_lossy(), "backup": backup.file_name().unwrap().to_string_lossy()}))?)?;
        fs::rename(target, &backup)?;
        if current_hash(&backup)? != *expected {
            // Do not overwrite a file recreated by an editor after the rename.
            if !target.exists() { fs::hard_link(&backup, target)?; }
            bail!("Local file changed during replacement; it is preserved in .wabi-workspace/backups");
        }
    } else if expected.is_some() { bail!("Local file disappeared during replacement; retry the scan"); }
    if let Some(source) = temp {
        if let Err(error) = fs::hard_link(source, target) {
            if existed && !target.exists() { fs::hard_link(&backup, target).context("Replacement failed; original remains in .wabi-workspace/backups")?; }
            return Err(error.into());
        }
    }
    Ok(())
}
struct Temp(PathBuf);
impl Drop for Temp { fn drop(&mut self) { let _ = fs::remove_file(&self.0); } }
fn temp_file(g: &Grant) -> Result<(Temp, fs::File)> {
    let path = meta_dir(&g.root)?.join(format!("transfer-{}", unique()));
    let mut options = fs::OpenOptions::new(); options.write(true).create_new(true);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let file = options.open(&path)?;
    Ok((Temp(path), file))
}
fn endpoint(g: &Grant, path: &str) -> Result<Url> {
    let mut url = g.server.clone();
    url.path_segments_mut().map_err(|_| anyhow!("Invalid server URL"))?.pop_if_empty()
        .extend(["api", "addons", "lore", "repos", &g.channel.to_string(), "files", path]);
    Ok(url)
}
/// A question to the server, its answer included.
const ANSWER_LIMIT: Duration = Duration::from_secs(300);
/// A download may take as long as it needs, but not stand still for longer than this.
const QUIET_LIMIT: Duration = Duration::from_secs(60);
/// The slowest line the server accepts brings 256 KB in 30 seconds; it may then
/// take up to five minutes to store the file. This is a little more than both.
fn upload_timeout(bytes: u64) -> Duration { Duration::from_secs(360 + bytes.div_ceil(8_000)) }

/// For requests to this one server. Over private access they pass the app's own door and carry its key.
fn client(window: &WebviewWindow, server: &Url) -> Result<reqwest::Client> { Ok(client_builder(window, server).timeout(ANSWER_LIMIT).build()?) }
/// Without a limit for the whole: `receive` watches that something arrives.
fn download_client(window: &WebviewWindow, server: &Url) -> Result<reqwest::Client> { Ok(client_builder(window, server).build()?) }
fn client_builder(window: &WebviewWindow, server: &Url) -> reqwest::ClientBuilder {
    use tauri::Manager;
    let door = window.state::<crate::tailcat::TailcatState>();
    let headers = door.key_header(server).map(|(name, key)| (reqwest::header::HeaderName::from_static(name), key)).into_iter().collect();
    reqwest::Client::builder().default_headers(headers).redirect(reqwest::redirect::Policy::none())
}
/// Write a download to `file` and give its size-checked SHA-256. Anything but a whole answer is an error.
async fn receive(resp: reqwest::Response, file: &mut tokio::fs::File, quiet: Duration) -> Result<String> {
    let mut stream = resp.bytes_stream(); let mut total = 0u64; let mut hash = Sha256::new();
    while let Some(chunk) = tokio::time::timeout(quiet, stream.next()).await.map_err(|_| anyhow!("The download stopped arriving. Nothing was replaced; check the connection and pull again."))? {
        let chunk = chunk?; total += chunk.len() as u64;
        if total > MAX_TRANSFER { bail!("Download exceeded the 1 GiB safety limit"); }
        file.write_all(&chunk).await?; hash.update(&chunk);
    }
    file.sync_all().await?;
    Ok(format!("{:x}", hash.finalize()))
}
/// The server meters each route per address, and a project download asks for
/// hundreds of files back to back. Wait out "slow down" instead of stopping.
async fn send_patiently(request: reqwest::RequestBuilder) -> Result<reqwest::Response> {
    for attempt in 1..=8u64 {
        let this = request.try_clone().context("Request cannot be repeated")?;
        let response = this.send().await?;
        if response.status() != reqwest::StatusCode::TOO_MANY_REQUESTS { return Ok(response); }
        tokio::time::sleep(std::time::Duration::from_millis(250 * attempt)).await;
    }
    Ok(request.send().await?)
}

async fn response_ok(resp: reqwest::Response) -> Result<reqwest::Response> {
    match resp.status().as_u16() {
        200..=299 => Ok(resp),
        401 => bail!("Session expired. Sign in again; no local files were overwritten."),
        403 => bail!("The server denied this operation. Check project membership and permissions."),
        409 | 412 => bail!("The server file changed. Refresh and resolve the conflict before retrying."),
        code => bail!("Lore request failed (HTTP {code}); the selection was retained. Check server status before retrying."),
    }
}

/// Mobile boundary for manual local-folder staging.
/// `FileDialogBuilder::pick_folder` in tauri-plugin-dialog v2 is
/// `#[cfg(desktop)]`-only, so there is no folder picker to compile against on
/// Android/iOS. The `lore_local_choose` signature is preserved on mobile and
/// reports this boundary instead of compiling the desktop picker.
/// Desktop behavior is unchanged: the native folder dialog still stages a
/// manually chosen folder with all path/grant checks intact.
#[cfg_attr(not(mobile), allow(dead_code))]
pub(crate) const LOCAL_FOLDER_MOBILE_UNSUPPORTED: &str =
    "Manual local-folder staging needs the desktop app: mobile builds have no local folder picker. Use the Repository review workflow instead.";

/// The server, account and project a folder is linked for, checked the same way for every entry point.
fn link_identity(server_url: &str, channel_id: i64, account_id: &str) -> Result<(Url, String), String> {
    let mut server = Url::parse(server_url).map_err(|_| "Invalid server URL")?;
    if !["http", "https"].contains(&server.scheme()) || server.host_str().is_none() || !server.username().is_empty() || server.password().is_some() || server.query().is_some() || server.fragment().is_some() || channel_id <= 0 || account_id.is_empty() {
        return Err("A signed-in account and an HTTP(S) Wabi server are required".into());
    }
    let base_path = server.path().trim_end_matches('/').to_string();
    server.set_path(&base_path);
    let identity = serde_json::to_string(&(server.as_str(), account_id, channel_id)).map_err(|e| e.to_string())?;
    Ok((server, identity))
}

/// Register a grant for a folder that has already passed its checks.
fn open_grant(state: &LocalWorkspaceState, window: &str, server: Url, channel_id: i64, identity: String, root: PathBuf) -> Result<Connection, String> {
    let mut grants = state.0.lock().map_err(|_| "Workspace registry unavailable")?;
    // A question nobody answered is asked anew.
    grants.retain(|_, g| g.linked_at.is_none() || g.root != root || g.window != window);
    let (saved, linked_at) = read_index(&root, &identity).map_err(|e| e.to_string())?;
    let mut gate = Arc::new(tokio::sync::Mutex::new(()));
    if let Some((handle, existing)) = grants.iter().find(|(_, g)| g.root == root) {
        // This window still holds it for the other address; the answer ends that (`lore_local_adopt`).
        let asks = linked_at.is_some() && (existing.identity == identity || other_address(&existing.identity, &identity).is_some());
        if existing.window != window || (existing.identity != identity && !asks) { return Err("This folder is already connected in another project or window".into()); }
        if !asks { return Ok(Connection { handle: handle.clone(), folder: root.to_string_lossy().into(), identity, state: saved, linked_at: None }); }
        gate = existing.gate.clone();
    }
    if grants.len() >= 128 { return Err("Too many local folder grants. Restart Wabi to release them.".into()); }
    let handle = unique();
    grants.insert(handle.clone(), Grant { root: root.clone(), window: window.into(), server, channel: channel_id, identity: identity.clone(), linked_at: linked_at.clone(), gate });
    Ok(Connection { handle, folder: root.to_string_lossy().into(), identity, state: saved, linked_at })
}

/// Folders the person chose, remembered by the desktop app (never by the web page) so that a
/// project reconnects its folder after a restart. Only the native chooser adds an entry.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct Remembered { identity: String, root: PathBuf }

fn remembered_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path().app_config_dir().ok().map(|dir| dir.join("local-folders.json"))
}
fn load_remembered(file: &Path) -> Vec<Remembered> {
    fs::read(file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}
fn store_remembered(file: &Path, list: &[Remembered]) -> Result<()> {
    let dir = file.parent().context("No config directory")?;
    fs::create_dir_all(dir)?;
    let temp = dir.join(format!("local-folders.{}.tmp", unique()));
    let mut options = fs::OpenOptions::new(); options.write(true).create_new(true);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut out = options.open(&temp)?;
    out.write_all(&serde_json::to_vec_pretty(list)?)?; out.sync_all()?; drop(out);
    fs::rename(&temp, file).inspect_err(|_| { let _ = fs::remove_file(&temp); })?;
    Ok(())
}
/// One folder per project link; the newest choice wins. Bounded so the file cannot grow forever.
fn remember_entry(list: &mut Vec<Remembered>, identity: &str, root: &Path) {
    list.retain(|entry| entry.identity != identity);
    list.push(Remembered { identity: identity.to_string(), root: root.to_path_buf() });
    if list.len() > 512 { let excess = list.len() - 512; list.drain(..excess); }
}
/// This project's folder, or else the last one of the same account and project at another address.
fn remembered_for(list: &[Remembered], identity: &str) -> Option<Remembered> {
    list.iter().find(|entry| entry.identity == identity)
        .or_else(|| list.iter().rev().find(|entry| other_address(&entry.identity, identity).is_some())).cloned()
}
/// A remembered folder is reconnected only when it is still the same real directory and its
/// own index says it belongs to this server, account and project.
fn restorable(entry: &Remembered, identity: &str) -> Result<PathBuf> {
    if entry.identity != identity { bail!("Not this project's folder"); }
    let meta = fs::symlink_metadata(&entry.root)?;
    if meta.file_type().is_symlink() || !meta.is_dir() { bail!("The remembered folder is not a plain directory"); }
    if entry.root.canonicalize()? != entry.root { bail!("The remembered folder moved behind a link"); }
    if fs::symlink_metadata(entry.root.join(".wabi-sync.json")).is_ok() { bail!("The folder is now linked to wabi-sync"); }
    let index = entry.root.join(META).join("state.json");
    let previous = entry.root.join(META).join("state.previous.json");
    if !index.is_file() && !previous.is_file() { bail!("The folder has no Wabi index"); }
    Ok(entry.root.clone())
}

#[cfg(not(mobile))]
#[tauri::command]
pub async fn lore_local_choose(app: tauri::AppHandle, window: WebviewWindow, state: State<'_, LocalWorkspaceState>, server_url: String, channel_id: i64, account_id: String) -> Result<Option<Connection>, String> {
    let (server, identity) = link_identity(&server_url, channel_id, &account_id)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().set_title("Choose a folder for manual Wabi staging").pick_folder(move |folder| { let _ = tx.send(folder); });
    let Some(folder) = rx.await.map_err(|_| "Folder selection cancelled")? else { return Ok(None); };
    let root = folder.into_path().map_err(|_| "A local filesystem folder is required")?.canonicalize().map_err(|e| e.to_string())?;
    if !root.is_dir() { return Err("Choose a folder".into()); }
    if fs::symlink_metadata(root.join(".wabi-sync.json")).is_ok() { return Err("This folder is linked to automatic wabi-sync. Choose a separate folder for manual staging; do not run both workflows on the same folder.".into()); }
    let connection = open_grant(&state, window.label(), server, channel_id, identity.clone(), root.clone())?;
    if connection.linked_at.is_some() { return Ok(Some(connection)); }
    if let Some(file) = remembered_file(&app) {
        let mut list = load_remembered(&file);
        remember_entry(&mut list, &identity, &root);
        if let Err(error) = store_remembered(&file, &list) { eprintln!("[wabi] could not remember the local folder: {error:#}"); }
    }
    Ok(Some(connection))
}

/// Reconnect the folder this project used last time, without a dialog. `None` when there is
/// none, or when it no longer passes the checks in `restorable`: then the person chooses again.
/// A folder of the same account and project at another address comes back with that address, and
/// stays closed until the person says that both are one server.
#[tauri::command]
pub async fn lore_local_restore(app: tauri::AppHandle, window: WebviewWindow, state: State<'_, LocalWorkspaceState>, server_url: String, channel_id: i64, account_id: String) -> Result<Option<Connection>, String> {
    let (server, identity) = link_identity(&server_url, channel_id, &account_id)?;
    let Some(file) = remembered_file(&app) else { return Ok(None); };
    let Some(entry) = remembered_for(&load_remembered(&file), &identity) else { return Ok(None); };
    let Ok(root) = restorable(&entry, &entry.identity) else { return Ok(None); };
    // read_index inside open_grant refuses an index written for another project or account.
    match open_grant(&state, window.label(), server, channel_id, identity, root) {
        Ok(connection) if !connection.state.is_null() => Ok(Some(connection)),
        _ => Ok(None),
    }
}

/// The person says that the other address is the same server: the folder belongs to this one now.
#[tauri::command]
pub async fn lore_local_adopt(app: tauri::AppHandle, window: WebviewWindow, state: State<'_, LocalWorkspaceState>, handle: String) -> Result<Connection, String> {
    let connection = adopt_grant(&state, window.label(), &handle).await?;
    if let Some(file) = remembered_file(&app) {
        let mut list = load_remembered(&file);
        let root = Path::new(&connection.folder);
        list.retain(|entry| !(entry.root == root && other_address(&entry.identity, &connection.identity).is_some()));
        remember_entry(&mut list, &connection.identity, root);
        if let Err(error) = store_remembered(&file, &list) { eprintln!("[wabi] could not remember the local folder: {error:#}"); }
    }
    Ok(connection)
}
async fn adopt_grant(state: &LocalWorkspaceState, window: &str, handle: &str) -> Result<Connection, String> {
    let asked = state.0.lock().map_err(|_| "Workspace registry unavailable")?.get(handle)
        .filter(|g| g.window == window && g.linked_at.is_some()).cloned().ok_or("Choose the folder again")?;
    // Something may still be on its way to the other address: its last note comes first.
    let _guard = asked.gate.lock().await;
    let job = asked.clone();
    let index = tauri::async_runtime::spawn_blocking(move || adopt(&job)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    let mut grants = state.0.lock().map_err(|_| "Workspace registry unavailable")?;
    grants.retain(|key, g| key == handle || g.root != asked.root);
    let root = asked.root.to_string_lossy().into();
    let identity = asked.identity.clone();
    grants.insert(handle.into(), Grant { linked_at: None, ..asked.clone() });
    Ok(Connection { handle: handle.into(), folder: root, identity, state: index, linked_at: None })
}

/// Stop using this folder for the project: release the grant and forget it for next time.
/// The folder and its files are not touched.
#[tauri::command]
pub async fn lore_local_forget(app: tauri::AppHandle, window: WebviewWindow, state: State<'_, LocalWorkspaceState>, handle: String) -> Result<(), String> {
    let g = {
        let mut grants = state.0.lock().map_err(|_| "Workspace registry unavailable")?;
        if grants.get(&handle).is_none_or(|g| g.window != window.label()) { return Err("Reconnect this local folder".into()); }
        grants.remove(&handle).ok_or("Reconnect this local folder")?
    };
    // A question that was answered with no: the folder stays with the other address.
    if g.linked_at.is_some() { return Ok(()); }
    if let Some(file) = remembered_file(&app) {
        let mut list = load_remembered(&file);
        list.retain(|entry| !(entry.identity == g.identity && entry.root == g.root));
        store_remembered(&file, &list).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Mobile stub: same command signature so `invoke_handler` registration and the
/// frontend `lore_local_choose` call shape are unchanged. Mobile never compiles
/// the desktop `pick_folder` dialog (it does not exist under `cfg(mobile)`);
/// it reports the unsupported local-folder staging boundary instead. No path
/// or grant checks are weakened: nothing is granted, scanned, or published.
#[cfg(mobile)]
#[tauri::command]
pub async fn lore_local_choose(app: tauri::AppHandle, window: WebviewWindow, state: State<'_, LocalWorkspaceState>, server_url: String, channel_id: i64, account_id: String) -> Result<Option<Connection>, String> {
    // Argument names are the invoke wire contract, even on unsupported targets.
    let _ = (app, window, state, server_url, channel_id, account_id);
    Err(LOCAL_FOLDER_MOBILE_UNSUPPORTED.into())
}

#[tauri::command]
pub async fn lore_local_scan(window: WebviewWindow, state: State<'_, LocalWorkspaceState>, handle: String) -> Result<Scan, String> {
    let g = grant(&state, &window, &handle).map_err(|e| e.to_string())?;
    let _guard = g.gate.lock().await;
    let root = g.root.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<Scan> {
        fn walk(root: &Path, dir: &Path, files: &mut Vec<LocalFile>, depth: usize) -> Result<()> {
            if depth > 64 { bail!("Folder nesting is too deep; scan stopped without publishing"); }
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                let path = entry.path();
                let relative = path.strip_prefix(root)?.components()
                    .map(|part| part.as_os_str().to_str().context("Non-Unicode project filename"))
                    .collect::<Result<Vec<_>>>()?.join("/");
                if internal(&relative) { continue; }
                if !valid_path(&relative) { bail!("Unsupported project filename: {relative}"); }
                let ty = entry.file_type()?;
                if ty.is_symlink() { bail!("Symlink in project: {relative}. Scan stopped to avoid treating skipped files as deletions."); }
                if ty.is_dir() { walk(root, &path, files, depth + 1)?; }
                else if ty.is_file() {
                    if files.len() >= 100_000 { bail!("Project scan exceeds 100,000 files"); }
                    let hash = current_hash(&path)?.context("File disappeared during scan; retry")?;
                    files.push(LocalFile { path: relative, hash, size: entry.metadata()?.len() });
                } else { bail!("Unsupported filesystem entry: {relative}"); }
            }
            Ok(())
        }
        checked(&root, "scan-probe", true)?;
        let mut files = Vec::new(); walk(&root, &root, &mut files, 0)?;
        let ignore_path = checked(&root, ".wabiignore", true)?;
        let ignore = match fs::metadata(&ignore_path) {
            Ok(meta) => { if !meta.is_file() || meta.len() > 64 * 1024 { bail!(".wabiignore must be a regular file under 64 KiB"); } fs::read_to_string(ignore_path)? },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e.into()),
        };
        Ok(Scan { files, ignore })
    }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn lore_local_save_state(window: WebviewWindow, state: State<'_, LocalWorkspaceState>, handle: String, index: Value) -> Result<(), String> {
    let g = grant(&state, &window, &handle).map_err(|e| e.to_string())?;
    let _guard = g.gate.lock().await;
    let job = g.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        if index["version"] != 1 || index["identity"].as_str() != Some(job.identity.as_str()) { bail!("Workspace identity mismatch"); }
        write_index(&job, &index)
    }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lore_local_open(window: WebviewWindow, state: State<'_, LocalWorkspaceState>, handle: String) -> Result<(), String> {
    let g = grant(&state, &window, &handle).map_err(|e| e.to_string())?;
    open::that(g.root).map_err(|e| e.to_string())
}

/// Types whose default app views or edits them. Anything a desktop might *run*
/// is left out: these files can come from other people's publishes.
fn safe_to_open(path: &str) -> bool {
    const SAFE: &[&str] = &["gd", "gdshader", "gdshaderinc", "tscn", "tres", "godot", "cfg", "import", "cut", "json",
        "toml", "yaml", "yml", "md", "txt", "csv", "rs", "ts", "svelte", "css", "c", "h", "cpp", "cs",
        "png", "jpg", "jpeg", "webp", "gif", "wav", "ogg", "mp3"];
    Path::new(path).extension().and_then(|e| e.to_str()).is_some_and(|e| SAFE.contains(&e.to_ascii_lowercase().as_str()))
}

/// Opens one project file in its default app, or shows its folder when asked to
/// or when the type is not safe to hand to the desktop. Returns which it did.
#[tauri::command]
pub fn lore_local_open_file(window: WebviewWindow, state: State<'_, LocalWorkspaceState>, handle: String, path: String, reveal: bool) -> Result<String, String> {
    let g = grant(&state, &window, &handle).map_err(|e| e.to_string())?;
    let target = checked(&g.root, &path, false).map_err(|e| e.to_string())?;
    if !target.is_file() { return Err("That file is not on this computer.".into()); }
    if !reveal && safe_to_open(&path) {
        open::that(&target).map_err(|e| e.to_string())?;
        return Ok("file".into());
    }
    open::that(target.parent().ok_or("No containing folder")?).map_err(|e| e.to_string())?;
    Ok("folder".into())
}

#[tauri::command]
pub async fn lore_local_publish(window: WebviewWindow, state: State<'_, LocalWorkspaceState>, handle: String, path: String, local_hash: Option<String>, remote_etag: Option<String>, token: String, message: String, stage_only: Option<bool>) -> Result<Value, String> {
    let g = grant(&state, &window, &handle).map_err(|e| e.to_string())?;
    let _guard = g.gate.lock().await;
    async {
        if message.trim().is_empty() || message.len() > 8000 || token.is_empty() { bail!("A summary and active session are required"); }
        let target = assert_local(&g, &path, &local_hash)?;
        let http = client(&window, &g.server)?;
        let mut repo_url = g.server.clone();
        repo_url.path_segments_mut().map_err(|_| anyhow!("Invalid server URL"))?.pop_if_empty()
            .extend(["api", "addons", "lore", "repos", &g.channel.to_string()]);
        let repo: Value = response_ok(send_patiently(http.get(repo_url).bearer_auth(&token)).await?).await?.json().await?;
        if repo["auto_branch_on_upload"].as_bool().or_else(|| repo["autoBranchOnUpload"].as_bool()).unwrap_or(false) {
            bail!("This project requires review. Use the Repository review workflow; manual desktop publishing does not bypass it.");
        }
        let url = endpoint(&g, &path)?;
        if local_hash.is_none() {
            let expected = remote_etag.as_ref().context("Cannot delete an untracked remote file")?;
            response_ok(send_patiently(http.delete(url).bearer_auth(&token).header("If-Match", format!("\"{expected}\""))
                .json(&json!({"message": message}))).await?).await?;
            return Ok(json!({"localHash": null, "remoteEtag": null, "pendingReview": false}));
        }
        if fs::metadata(&target)?.len() > MAX_TRANSFER { bail!("This desktop transfer exceeds the 1 GiB safety limit"); }
        // Upload a private, fingerprint-verified snapshot, never a live editor file.
        let snapshot_grant = g.clone(); let expected = local_hash.clone();
        let temp = tauri::async_runtime::spawn_blocking(move || -> Result<Temp> {
            let (temp, file) = temp_file(&snapshot_grant)?; drop(file);
            fs::copy(&target, &temp.0)?;
            if current_hash(&temp.0)? != expected { bail!("File changed after staging. Review and stage it again."); }
            Ok(temp)
        }).await??;
        let length = fs::metadata(&temp.0)?.len();
        // A streamed body cannot be cloned, so each "slow down" reopens the snapshot.
        let mut attempt = 0u64;
        let sent = loop {
            let file = tokio::fs::File::open(&temp.0).await?;
            let stream = futures_util::stream::try_unfold(file, |mut file| async move {
                let mut buffer = vec![0u8; 64 * 1024];
                let n = file.read(&mut buffer).await?;
                if n == 0 { Ok::<_, std::io::Error>(None) } else { buffer.truncate(n); Ok(Some((bytes::Bytes::from(buffer), file))) }
            });
            let sent = http.put(url.clone()).query(&[("message", message.as_str()), ("stageOnly", if stage_only == Some(true) { "true" } else { "false" })]).bearer_auth(&token).timeout(upload_timeout(length))
                .header("Content-Type", "application/octet-stream").header("Content-Length", length.to_string())
                .header("If-Match", format!("\"{}\"", remote_etag.as_deref().unwrap_or("")))
                .body(reqwest::Body::wrap_stream(stream)).send().await?;
            attempt += 1;
            if sent.status() != reqwest::StatusCode::TOO_MANY_REQUESTS || attempt > 8 { break sent; }
            tokio::time::sleep(std::time::Duration::from_millis(250 * attempt)).await;
        };
        let resp = response_ok(sent).await?;
        let body: Value = resp.json().await?;
        // `file.etag` is the tag the server lists; the top-level one differs over 4 MiB.
        let etag = body["file"]["etag"].as_str().or_else(|| body["etag"].as_str()).filter(|s| !s.is_empty()).context("Upload accepted without an ETag. Refresh before retrying.")?;
        Ok(json!({"localHash": local_hash, "remoteEtag": etag,
            "pendingReview": body["pending_review"].as_bool().or_else(|| body["pendingReview"].as_bool()).unwrap_or(false),
            "warning": if body["wdbRecorded"] == false { Some("File accepted, but the server could not record its activity event.") } else { None }}))
    }.await.map_err(|e: anyhow::Error| e.to_string())
}

/// A proxy that re-compresses a download (Cloudflare does) marks the ETag weak,
/// `W/"..."`. It still names the same server version.
fn bare_etag(header: &str) -> String {
    header.strip_prefix("W/").unwrap_or(header).trim_matches('"').to_string()
}

/// Seals everything a batch publish staged into one commit.
#[tauri::command]
pub async fn lore_local_commit(window: WebviewWindow, state: State<'_, LocalWorkspaceState>, handle: String, token: String, message: String) -> Result<(), String> {
    let g = grant(&state, &window, &handle).map_err(|e| e.to_string())?;
    let _guard = g.gate.lock().await;
    async {
        if message.trim().is_empty() || message.len() > 8000 || token.is_empty() { bail!("A summary and active session are required"); }
        let mut url = g.server.clone();
        url.path_segments_mut().map_err(|_| anyhow!("Invalid server URL"))?.pop_if_empty()
            .extend(["api", "addons", "lore", "repos", &g.channel.to_string(), "snapshot"]);
        response_ok(send_patiently(client(&window, &g.server)?.post(url).bearer_auth(&token).json(&json!({"message": message}))).await?).await?;
        Ok(())
    }.await.map_err(|e: anyhow::Error| e.to_string())
}

#[tauri::command]
pub async fn lore_local_pull(window: WebviewWindow, state: State<'_, LocalWorkspaceState>, handle: String, path: String, local_hash: Option<String>, remote_etag: Option<String>, token: String) -> Result<Value, String> {
    let g = grant(&state, &window, &handle).map_err(|e| e.to_string())?;
    let _guard = g.gate.lock().await;
    async {
        let target = assert_local(&g, &path, &local_hash)?;
        let resp = tokio::time::timeout(ANSWER_LIMIT, send_patiently(download_client(&window, &g.server)?.get(endpoint(&g, &path)?).bearer_auth(&token))).await
            .map_err(|_| anyhow!("The server did not start sending the file. Nothing was replaced; try again."))??;
        if remote_etag.is_none() {
            if local_hash.is_none() { bail!("No tracked local file to remove"); }
            // A hidden/unreadable repo may also return 404. Prove the repo is readable
            // and the path really is absent before moving any local file.
            let mut manifest_url = g.server.clone();
            manifest_url.path_segments_mut().map_err(|_| anyhow!("Invalid server URL"))?.pop_if_empty()
                .extend(["api", "addons", "lore", "repos", &g.channel.to_string(), "manifest"]);
            let manifest: Value = response_ok(send_patiently(client(&window, &g.server)?.get(manifest_url).bearer_auth(&token)).await?).await?.json().await?;
            let files = manifest["files"].as_array().context("Invalid remote manifest")?;
            if files.iter().any(|file| file["path"].as_str() == Some(path.as_str())) { bail!("Remote file is no longer deleted; refresh"); }
            if resp.status() != reqwest::StatusCode::NOT_FOUND { bail!("Remote deletion changed; refresh before pulling"); }
            // Local deletion is reversible: move the old version to the workspace backup area.
            assert_local(&g, &path, &local_hash)?;
            replace_with_backup(&g, &target, None, &local_hash)?;
            return Ok(json!({"localHash":null,"remoteEtag":null}));
        }
        let resp = response_ok(resp).await?;
        let etag = resp.headers().get("ETag").and_then(|v| v.to_str().ok()).map(bare_etag);
        // Files over 4 MiB are listed under a sampled `q-` tag while the download
        // is tagged with the SHA-256 of its bytes, so those are checked afterwards.
        let sampled = remote_etag.as_deref().is_some_and(|tag| tag.starts_with("q-"));
        if !sampled && etag != remote_etag { bail!("Server version changed during download. Refresh and retry."); }
        if resp.content_length().is_some_and(|n| n > MAX_TRANSFER) { bail!("This desktop transfer exceeds the 1 GiB safety limit"); }
        let (temp, file) = temp_file(&g)?; drop(file);
        let mut file = tokio::fs::OpenOptions::new().write(true).open(&temp.0).await?;
        let downloaded_hash = receive(resp, &mut file, QUIET_LIMIT).await?;
        drop(file);
        if sampled {
            if etag.as_deref() != Some(downloaded_hash.as_str()) { bail!("Download did not arrive intact. Refresh and retry."); }
            let mut manifest_url = g.server.clone();
            manifest_url.path_segments_mut().map_err(|_| anyhow!("Invalid server URL"))?.pop_if_empty()
                .extend(["api", "addons", "lore", "repos", &g.channel.to_string(), "manifest"]);
            let manifest: Value = response_ok(send_patiently(client(&window, &g.server)?.get(manifest_url).bearer_auth(&token)).await?).await?.json().await?;
            let listed = manifest["files"].as_array().context("Invalid remote manifest")?.iter()
                .find(|file| file["path"].as_str() == Some(path.as_str())).and_then(|file| file["etag"].as_str());
            if listed != remote_etag.as_deref() { bail!("Server version changed during download. Refresh and retry."); }
        }
        // Editors may save while the network transfer runs. Check again immediately before replacing.
        assert_local(&g, &path, &local_hash)?;
        if let Some(parent) = target.parent() { fs::create_dir_all(parent)?; }
        checked(&g.root, &path, false)?;
        replace_with_backup(&g, &target, Some(&temp.0), &local_hash)?;
        Ok(json!({"localHash":downloaded_hash,"remoteEtag":remote_etag}))
    }.await.map_err(|e: anyhow::Error| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn mobile_folder_boundary_stays_actionable() {
        // Regression guard for the Android `pick_folder` (E0599) target split:
        // the mobile stub must keep reporting a clear desktop-only boundary
        // without pulling the desktop folder picker back in.
        assert!(LOCAL_FOLDER_MOBILE_UNSUPPORTED.contains("desktop"), "boundary must name the desktop app");
        assert!(LOCAL_FOLDER_MOBILE_UNSUPPORTED.contains("folder"), "boundary must name local-folder staging");
        assert!(LOCAL_FOLDER_MOBILE_UNSUPPORTED.contains("picker") || LOCAL_FOLDER_MOBILE_UNSUPPORTED.contains("staging"), "boundary must explain the missing picker");
    }
    #[test] fn rejects_unsafe_paths() {
        for p in ["../x", "/x", "a//b", "a/../b", "C:x", "a\\b", "CON.txt", "file.", "a\0b"] { assert!(!valid_path(p), "{p}"); }
        assert!(valid_path("characters/rynar.blend"));
    }
    #[test] fn protects_internal_and_secret_files() {
        for p in [".env", "nested/.env.local", ".git/config", ".wabi-workspace/state.json", ".ssh/id_rsa", "target/bin"] { assert!(internal(p), "{p}"); }
    }
    #[test] fn weak_etag_names_the_same_version() {
        assert_eq!(bare_etag("W/\"abc\""), "abc");
        assert_eq!(bare_etag("\"abc\""), "abc");
    }
    #[test] fn only_viewable_types_open_in_their_default_app() {
        assert!(safe_to_open("scripts/turf.gd"));
        assert!(safe_to_open("a/Shot.PNG"));
        for p in ["run.sh", "setup.exe", "x.desktop", "tool.py", "x.js", "x.bat", "x.html", "noextension"] { assert!(!safe_to_open(p), "{p}"); }
    }
    #[cfg(unix)]
    #[test] fn rejects_symlink_escape() {
        let root = std::env::temp_dir().join(format!("wabi-local-test-{}", unique()));
        fs::create_dir(&root).unwrap();
        std::os::unix::fs::symlink(std::env::temp_dir(), root.join("escape")).unwrap();
        assert!(checked(&root, "escape/secret", false).is_err());
        fs::remove_file(root.join("escape")).unwrap(); fs::remove_dir(root).unwrap();
    }
    fn linked_folder(identity: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("wabi-remember-test-{}", unique())).canonicalize_or_create();
        fs::create_dir_all(root.join(META)).unwrap();
        fs::write(root.join(META).join("state.json"), serde_json::to_vec(&json!({ "version": 1, "identity": identity, "baselines": {}, "staged": {} })).unwrap()).unwrap();
        root
    }
    trait CanonicalizeOrCreate { fn canonicalize_or_create(self) -> PathBuf; }
    impl CanonicalizeOrCreate for PathBuf { fn canonicalize_or_create(self) -> PathBuf { fs::create_dir_all(&self).unwrap(); self.canonicalize().unwrap() } }

    #[test] fn the_newest_choice_for_a_project_replaces_the_old_one_and_the_list_is_bounded() {
        let mut list = Vec::new();
        remember_entry(&mut list, "a", Path::new("/one"));
        remember_entry(&mut list, "b", Path::new("/two"));
        remember_entry(&mut list, "a", Path::new("/three"));
        assert_eq!(list, vec![Remembered { identity: "b".into(), root: "/two".into() }, Remembered { identity: "a".into(), root: "/three".into() }]);
        for i in 0..600 { remember_entry(&mut list, &format!("p{i}"), Path::new("/x")); }
        assert_eq!(list.len(), 512);
        assert_eq!(list.last().unwrap().identity, "p599");
    }
    #[test] fn remembered_folders_survive_a_restart_and_junk_reads_as_none() {
        let dir = std::env::temp_dir().join(format!("wabi-remember-file-{}", unique()));
        let file = dir.join("local-folders.json");
        assert!(load_remembered(&file).is_empty());
        let list = vec![Remembered { identity: "id".into(), root: "/games/nightbloom".into() }];
        store_remembered(&file, &list).unwrap();
        assert_eq!(load_remembered(&file), list);
        fs::write(&file, b"not json").unwrap();
        assert!(load_remembered(&file).is_empty());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test] fn a_remembered_folder_reconnects_only_when_it_is_still_this_projects_folder() {
        let root = linked_folder("mine");
        let entry = Remembered { identity: "mine".into(), root: root.clone() };
        assert_eq!(restorable(&entry, "mine").unwrap(), root);
        // Another project's link is never used for this one.
        assert!(restorable(&entry, "other").is_err());
        // Once wabi-sync owns the folder, it is not reconnected here.
        fs::write(root.join(".wabi-sync.json"), b"{}").unwrap();
        assert!(restorable(&entry, "mine").is_err());
        fs::remove_file(root.join(".wabi-sync.json")).unwrap();
        // A folder without its Wabi index (emptied, replaced) asks the person to choose again.
        fs::remove_dir_all(root.join(META)).unwrap();
        assert!(restorable(&entry, "mine").is_err());
        fs::remove_dir_all(&root).unwrap();
        // A folder that is gone asks again too.
        assert!(restorable(&entry, "mine").is_err());
    }
    #[cfg(unix)]
    #[test] fn a_remembered_path_that_became_a_symlink_is_refused() {
        let real = linked_folder("mine");
        let link = std::env::temp_dir().join(format!("wabi-remember-link-{}", unique()));
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(restorable(&Remembered { identity: "mine".into(), root: link.clone() }, "mine").is_err());
        fs::remove_file(link).unwrap(); fs::remove_dir_all(real).unwrap();
    }
    const BEFORE: &str = r#"["https://old.example.org/","2",77]"#;
    fn now() -> (Url, String) { link_identity("https://wabi.example.org", 77, "2").unwrap() }
    fn open(state: &LocalWorkspaceState, root: &Path) -> Result<Connection, String> {
        let (server, identity) = now();
        open_grant(state, "main", server, 77, identity, root.to_path_buf())
    }
    /// Every file in the folder with what is in it.
    fn everything(root: &Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
        let mut found = std::collections::BTreeMap::new();
        let mut folders = vec![root.to_path_buf()];
        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().path()) {
                if entry.is_dir() { folders.push(entry) } else { found.insert(entry.clone(), fs::read(&entry).unwrap()); }
            }
        }
        found
    }
    #[test] fn only_the_address_may_differ() {
        let (_, here) = now();
        assert_eq!(other_address(BEFORE, &here).as_deref(), Some("https://old.example.org/"));
        assert_eq!(other_address(&here, &here), None);
        for other in [r#"["https://old.example.org/","3",77]"#, r#"["https://old.example.org/","2",78]"#, r#"["https://old.example.org/",2,77]"#, r#"["https://old.example.org/","2"]"#, "mine", ""] {
            assert_eq!(other_address(other, &here), None, "{other}");
        }
    }
    #[tokio::test]
    async fn a_folder_from_another_address_stays_closed_until_the_person_says_yes() {
        let root = linked_folder(BEFORE);
        let index = root.join(META).join("state.json");
        let ticked = json!({"version": 1, "identity": BEFORE, "baselines": {"a.txt": {"localHash": "1", "remoteEtag": "1"}}, "staged": {"b.txt": {"path": "b.txt", "localHash": "2", "remoteEtag": null}}});
        fs::write(&index, serde_json::to_vec(&ticked).unwrap()).unwrap();
        fs::write(root.join("b.txt"), b"mine").unwrap();
        let before = everything(&root);
        let state = LocalWorkspaceState::default();
        // It was open for the old address in this window, as after a change of server.
        let (old_server, old) = link_identity("https://old.example.org", 77, "2").unwrap();
        let held = open_grant(&state, "main", old_server, 77, old, root.clone()).unwrap();
        assert!(held.linked_at.is_none());

        let asked = open(&state, &root).unwrap();
        assert_eq!(asked.linked_at.as_deref(), Some("https://old.example.org/"));
        assert_eq!(asked.state, ticked);
        // Every command that reads, writes or sends goes through this check.
        assert!(open_for(&state, "main", &asked.handle).err().unwrap().to_string().contains("still linked to https://old.example.org/"));
        assert_eq!(open_for(&state, "main", &held.handle).unwrap().server.as_str(), "https://old.example.org/");
        // Asking twice leaves one question, and nothing was written.
        let again = open(&state, &root).unwrap();
        assert_eq!(state.0.lock().unwrap().len(), 2);
        assert!(adopt_grant(&state, "main", &asked.handle).await.is_err());
        assert!(adopt_grant(&state, "detached-1", &again.handle).await.is_err());
        assert_eq!(everything(&root), before);

        let mine = adopt_grant(&state, "main", &again.handle).await.unwrap();
        let mut wanted = ticked.clone(); wanted["identity"] = json!(now().1);
        assert_eq!(mine.state, wanted);
        assert_eq!(open_for(&state, "main", &mine.handle).unwrap().server.as_str(), "https://wabi.example.org/");
        assert!(open_for(&state, "main", &held.handle).is_err());
        assert_eq!(serde_json::from_slice::<Value>(&fs::read(&index).unwrap()).unwrap(), wanted);
        assert_eq!(fs::read(root.join("b.txt")).unwrap(), b"mine");
        // The index from before lies in the backups, and the old address holds nothing any more.
        assert!(everything(&root.join(META).join("backups")).values().any(|bytes| serde_json::from_slice::<Value>(bytes).unwrap() == ticked));
        assert_eq!(state.0.lock().unwrap().keys().collect::<Vec<_>>(), vec![&mine.handle]);
        assert!(open(&state, &root).unwrap().linked_at.is_none());
        // One yes counts once.
        assert!(adopt_grant(&state, "main", &mine.handle).await.is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test] fn a_folder_of_another_project_or_account_is_refused_and_says_where_it_belongs() {
        for (stored, place) in [(r#"["https://old.example.org/","3",77]"#, " at https://old.example.org/"), (r#"["https://wabi.example.org/","2",78]"#, " at https://wabi.example.org/"), ("mine", "account. Wabi")] {
            let root = linked_folder(stored);
            let before = everything(&root);
            let error = open(&LocalWorkspaceState::default(), &root).err().unwrap();
            assert!(error.contains(place), "{error}");
            assert_eq!(everything(&root), before);
            fs::remove_dir_all(root).unwrap();
        }
    }
    #[test] fn a_broken_index_is_refused_and_not_taken_for_a_new_folder() {
        for broken in ["null", "", "[]", "{}", "7", r#"{"version":1}"#, r#"{"version":1,"identity":null}"#] {
            let root = linked_folder(BEFORE);
            fs::write(root.join(META).join("state.json"), broken).unwrap();
            fs::write(root.join(META).join("state.previous.json"), b"the one before").unwrap();
            let before = everything(&root);
            assert!(open(&LocalWorkspaceState::default(), &root).is_err(), "{broken}");
            assert_eq!(everything(&root), before);
            fs::remove_dir_all(root).unwrap();
        }
    }
    #[test] fn a_folder_is_remembered_across_addresses_and_this_address_comes_first() {
        let (_, here) = now();
        let entry = |identity: &str, root: &str| Remembered { identity: identity.into(), root: root.into() };
        let mut list = vec![entry(r#"["https://older.example.org/","2",77]"#, "/a"), entry(BEFORE, "/b"), entry(r#"["https://old.example.org/","2",78]"#, "/c")];
        assert_eq!(remembered_for(&list, &here), Some(entry(BEFORE, "/b")));
        list.insert(0, entry(&here, "/d"));
        assert_eq!(remembered_for(&list, &here), Some(entry(&here, "/d")));
        assert_eq!(remembered_for(&list[3..], &here), None);
    }
    #[test] fn restore_and_choose_share_one_identity_rule() {
        let (_, a) = link_identity("https://wabi.chat/", 12197, "1").unwrap();
        let (_, b) = link_identity("https://wabi.chat", 12197, "1").unwrap();
        assert_eq!(a, b);
        assert!(link_identity("https://wabi.chat", 12197, "").is_err());
        assert!(link_identity("file:///etc", 12197, "1").is_err());
    }

    #[test]
    fn an_upload_has_time_for_the_slowest_line_the_server_accepts() {
        for bytes in [0, 18 * 1024 * 1024, 1024 * 1024 * 1024u64] {
            let sending = bytes as f64 * 30.0 / (256.0 * 1024.0);
            let given = upload_timeout(bytes).as_secs_f64();
            assert!(given >= sending + 300.0, "{bytes}: {given}");
            assert!(given <= sending * 1.2 + 361.0, "{bytes}: {given} still ends one day");
        }
        assert_eq!(upload_timeout(0).as_secs(), 360);
    }

    /// Answers with ten parts, one every 100 ms, or only the first `parts` of them and then silence.
    async fn slow_server(parts: usize, hang_up: bool) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut asked = [0; 1024];
            stream.read(&mut asked).await.unwrap();
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n").await.unwrap();
            for _ in 0..parts {
                stream.write_all(b"part").await.unwrap();
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            if !hang_up { tokio::time::sleep(Duration::from_secs(30)).await; }
        });
        address
    }

    #[tokio::test]
    async fn a_download_may_be_slow_but_not_silent_and_never_half() {
        let path = std::env::temp_dir().join(format!("wabi-slow-download-{}", unique()));
        // Far shorter than the whole download takes.
        let quiet = Duration::from_millis(500);
        for (parts, hang_up, wanted) in [(10, true, Ok(())), (3, false, Err("stopped arriving")), (3, true, Err(""))] {
            let answer = reqwest::Client::builder().no_proxy().build().unwrap().get(slow_server(parts, hang_up).await).send().await.unwrap();
            let mut file = tokio::fs::File::create(&path).await.unwrap();
            let started = std::time::Instant::now();
            let got = receive(answer, &mut file, quiet).await;
            match wanted {
                Ok(()) => {
                    assert!(started.elapsed() > quiet, "longer than the limit in all");
                    assert_eq!(Some(got.unwrap()), current_hash(&path).unwrap());
                    assert_eq!(fs::read(&path).unwrap(), b"part".repeat(10));
                }
                Err(text) => {
                    let error = got.unwrap_err().to_string();
                    assert!(error.contains(text), "{error}");
                    assert!(started.elapsed() < Duration::from_secs(5));
                }
            }
        }
        fs::remove_file(&path).unwrap();
    }
}
