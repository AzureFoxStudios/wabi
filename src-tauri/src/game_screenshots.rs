//! Game screenshots for an album (`$lib/gameScreenshotPipe.ts`).
//!
//! The page says which album they go to; this side holds the one folder they come from. The
//! person picks it in the system's own dialog, or takes one of the known games' folders. The
//! page never names a path to read, only a file name inside that folder.
use std::{fs, path::{Path, PathBuf}, time::{Duration, SystemTime, UNIX_EPOCH}};

use anyhow::{bail, Context, Result};
use serde::Serialize;

const REMEMBERED: &str = "game-screenshots-folder.json";
/// A 4K screenshot without compression has 33 MB.
const LARGEST: u64 = 64 * 1024 * 1024;
/// A game may still be writing a file that changed this recently.
const SETTLED: Duration = Duration::from_secs(2);
/// More at once are sent the next time.
const AT_ONCE: usize = 50;

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Found { game: &'static str, path: String }

#[derive(Serialize)]
pub struct Folders { chosen: Option<String>, found: Vec<Found> }

#[derive(Serialize, PartialEq, Debug)]
pub struct Screenshot { name: String, size: u64, modified: u64 }

fn picture(name: &str) -> bool {
    let end = name.rsplit_once('.').map(|(_, end)| end.to_ascii_lowercase());
    !name.starts_with('.') && matches!(end.as_deref(), Some("png" | "jpg" | "jpeg" | "webp" | "bmp"))
}

/// Where known games keep theirs, as far as the folder is there.
fn known(home: &Path, documents: &Path, data: &Path) -> Vec<Found> {
    let ffxiv = "FINAL FANTASY XIV";
    [
        (ffxiv, documents.join("My Games/FINAL FANTASY XIV - A Realm Reborn/screenshots")),
        (ffxiv, home.join(".xlcore/ffxivConfig/screenshots")),
        (ffxiv, home.join("Library/Application Support/XIV on Mac/ffxivConfig/screenshots")),
        ("Minecraft", home.join(".minecraft/screenshots")),
        ("Minecraft", data.join(".minecraft/screenshots")),
        ("Minecraft", data.join("minecraft/screenshots")),
        ("Guild Wars 2", documents.join("Guild Wars 2/Screens")),
    ].into_iter().filter(|(_, path)| path.is_dir())
        .filter_map(|(game, path)| Some(Found { game, path: path.to_str()?.to_owned() })).collect()
}

fn modified(meta: &fs::Metadata) -> Option<Duration> {
    meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()
}

/// The pictures of a folder that are newer than `since`, oldest first. Not its folders.
fn newer(folder: &Path, since: u64, now: SystemTime) -> Result<Vec<Screenshot>> {
    let settled = now.duration_since(UNIX_EPOCH)?.saturating_sub(SETTLED);
    let mut found = Vec::new();
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().filter(|name| picture(name)).map(str::to_owned) else { continue };
        // Not followed when it is a link.
        let Ok(meta) = entry.metadata() else { continue };
        let Some(at) = modified(&meta) else { continue };
        if meta.is_file() && meta.len() > 0 && meta.len() <= LARGEST && at <= settled && at.as_millis() as u64 > since {
            found.push(Screenshot { name, size: meta.len(), modified: at.as_millis() as u64 });
        }
    }
    found.sort_by(|a, b| (a.modified, &a.name).cmp(&(b.modified, &b.name)));
    found.truncate(AT_ONCE);
    Ok(found)
}

fn read(folder: &Path, name: &str) -> Result<Vec<u8>> {
    use std::io::Read;
    let plain = Path::new(name).components().count() == 1 && Path::new(name).file_name().and_then(|own| own.to_str()) == Some(name);
    if !plain || !picture(name) { bail!("Not a screenshot"); }
    let path = folder.join(name);
    let meta = fs::symlink_metadata(&path)?;
    if !meta.is_file() || meta.len() > LARGEST { bail!("Not a screenshot"); }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    fs::File::open(&path)?.take(LARGEST + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != meta.len() { bail!("The game is still writing this file"); }
    Ok(bytes)
}

fn remembered(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path().app_config_dir().ok().map(|dir| dir.join(REMEMBERED))
}

fn chosen(app: &tauri::AppHandle) -> Option<PathBuf> {
    serde_json::from_slice(&fs::read(remembered(app)?).ok()?).ok()
}

fn remember(app: &tauri::AppHandle, folder: &Path) -> Result<String> {
    let shown = folder.to_str().context("This folder's name cannot be shown")?.to_owned();
    if !folder.is_dir() { bail!("Choose a folder"); }
    let file = remembered(app).context("No config directory")?;
    fs::create_dir_all(file.parent().context("No config directory")?)?;
    fs::write(&file, serde_json::to_vec(folder)?)?;
    Ok(shown)
}

fn found(app: &tauri::AppHandle) -> Vec<Found> {
    use tauri::Manager;
    let paths = app.path();
    let (Ok(home), Ok(data)) = (paths.home_dir(), paths.data_dir()) else { return vec![] };
    known(&home, &paths.document_dir().unwrap_or_else(|_| home.join("Documents")), &data)
}

#[tauri::command]
pub async fn game_screenshots_folders(app: tauri::AppHandle) -> Folders {
    Folders { chosen: chosen(&app).and_then(|path| path.to_str().map(str::to_owned)), found: found(&app) }
}

/// One of the known games' folders, as `game_screenshots_folders` gave it.
#[tauri::command]
pub async fn game_screenshots_use(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let known = found(&app).into_iter().find(|known| known.path == path).ok_or("Choose the folder yourself")?;
    remember(&app, Path::new(&known.path)).map_err(|error| error.to_string())
}

#[cfg(not(mobile))]
#[tauri::command]
pub async fn game_screenshots_choose(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |folder| { let _ = tx.send(folder); });
    let Some(folder) = rx.await.ok().flatten() else { return Ok(None) };
    let folder = folder.into_path().map_err(|_| "A folder on this computer is needed")?;
    remember(&app, &folder).map(Some).map_err(|error| error.to_string())
}

/// Phones have no folder dialog, and no games that keep screenshots in a folder.
#[cfg(mobile)]
#[tauri::command]
pub async fn game_screenshots_choose(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let _ = app;
    Err("Game screenshots need the desktop app".into())
}

#[tauri::command]
pub async fn game_screenshots_new(app: tauri::AppHandle, since: u64) -> Result<Vec<Screenshot>, String> {
    let folder = chosen(&app).ok_or("No folder is chosen")?;
    tauri::async_runtime::spawn_blocking(move || newer(&folder, since, SystemTime::now())).await
        .map_err(|error| error.to_string())?.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn game_screenshots_read(app: tauri::AppHandle, name: String) -> Result<tauri::ipc::Response, String> {
    let folder = chosen(&app).ok_or("No folder is chosen")?;
    tauri::async_runtime::spawn_blocking(move || read(&folder, &name)).await
        .map_err(|error| error.to_string())?.map(tauri::ipc::Response::new).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("wabi-screenshots-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn only_new_finished_pictures_of_the_folder_are_listed() {
        let folder = folder("list");
        let now = SystemTime::now();
        let put = |name: &str, bytes: &[u8], ago: u64| {
            fs::write(folder.join(name), bytes).unwrap();
            fs::File::options().write(true).open(folder.join(name)).unwrap().set_modified(now - Duration::from_secs(ago)).unwrap();
        };
        put("old.png", b"x", 500);
        put("b.PNG", b"x", 50);
        put("a.jpg", b"xy", 60);
        put("being-written.png", b"x", 0);
        put("empty.png", b"", 50);
        put(".hidden.png", b"x", 50);
        put("notes.txt", b"x", 50);
        fs::create_dir(folder.join("folder.png")).unwrap();
        let since = (now - Duration::from_secs(100)).duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        let names: Vec<_> = newer(&folder, since, now).unwrap().into_iter().map(|one| (one.name, one.size)).collect();
        assert_eq!(names, [("a.jpg".to_owned(), 2), ("b.PNG".to_owned(), 1)]);
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn nothing_outside_the_folder_is_read() {
        let folder = folder("read");
        let inside = folder.join("shots");
        fs::create_dir(&inside).unwrap();
        fs::write(folder.join("secret.png"), b"secret").unwrap();
        fs::write(inside.join("shot.png"), b"shot").unwrap();
        assert_eq!(read(&inside, "shot.png").unwrap(), b"shot");
        let absolute = folder.join("secret.png");
        for name in ["../secret.png", "./shot.png", "", "..", absolute.to_str().unwrap(), "shot.png/"] {
            assert!(read(&inside, name).is_err(), "{name}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(folder.join("secret.png"), inside.join("link.png")).unwrap();
            assert!(read(&inside, "link.png").is_err());
            assert_eq!(newer(&inside, 0, SystemTime::now() + SETTLED * 2).unwrap().len(), 1);
        }
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_known_games_folder_is_offered_when_it_is_there() {
        let home = folder("known");
        let shots = home.join(".xlcore/ffxivConfig/screenshots");
        assert_eq!(known(&home, &home.join("Documents"), &home), []);
        fs::create_dir_all(&shots).unwrap();
        assert_eq!(known(&home, &home.join("Documents"), &home), [Found { game: "FINAL FANTASY XIV", path: shots.to_str().unwrap().into() }]);
        fs::remove_dir_all(home).unwrap();
    }
}
