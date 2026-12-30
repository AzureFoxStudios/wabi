//! Sharing with other apps, links that open in another app and the phone's own
//! photo picker, for the Android app (`PhoneSharePlugin.kt`). The page moves files in pieces through here;
//! the native part only ever sees two folders in the app's cache:
//!
//! - `shared-in/<id>/<number>`: copied from another app or picked, deleted once
//!   the page has it;
//! - `shared-out/<id>/<number>/<name>`: written by the page for the share sheet.
//!   The other app reads it after the sheet closed, so it stays a day, and goes
//!   with the next share or start of Wabi after that.
//!
//! No path from the page is used: an id and a number are checked, a name is cleaned.
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{plugin::TauriPlugin, AppHandle, Runtime};

const UNAVAILABLE: &str = "Sharing with other apps is available in the Android app only";
const MAX_FILES: u32 = 20;
const MAX_PIECE: u64 = 4 * 1024 * 1024;
const MAX_FILE: u64 = 1024 * 1024 * 1024;
const KEEP_OUTGOING: Duration = Duration::from_secs(24 * 60 * 60);

#[cfg(target_os = "android")]
struct Phone<R: Runtime>(tauri::plugin::PluginHandle<R>);

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("phone-share")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                let handle = _api.register_android_plugin("chat.wabi.app", "PhoneSharePlugin")?;
                _app.manage(Phone(handle));
                // Here too, for whoever never shares again.
                if let Ok(root) = folder(_app, "shared-out") {
                    forget_old(&root);
                }
            }
            Ok(())
        })
        .build()
}

/// Ask the native part.
async fn phone<R: Runtime>(
    app: &AppHandle<R>,
    command: &str,
    payload: impl Serialize,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        return app
            .state::<Phone<R>>()
            .0
            .run_mobile_plugin_async(command, payload)
            .await
            .map_err(|error| error.to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, command, payload);
        Err(UNAVAILABLE.into())
    }
}

fn folder<R: Runtime>(app: &AppHandle<R>, name: &str) -> Result<PathBuf, String> {
    if !cfg!(target_os = "android") {
        return Err(UNAVAILABLE.into());
    }
    use tauri::Manager;
    app.path().app_cache_dir().map(|cache| cache.join(name)).map_err(|error| error.to_string())
}

fn entry(root: &Path, id: &str) -> Result<PathBuf, String> {
    let known = !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    if known { Ok(root.join(id)) } else { Err("Unknown shared item".into()) }
}

fn numbered(root: &Path, id: &str, index: u32) -> Result<PathBuf, String> {
    if index >= MAX_FILES {
        return Err("Too many files".into());
    }
    Ok(entry(root, id)?.join(index.to_string()))
}

/// A name another app can store: no path, no control characters, not hidden.
fn clean_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '_' } else { c })
        .collect();
    let clean = clean.trim().trim_start_matches('.').trim();
    // The end of a long name says what kind of file it is.
    let length = clean.chars().count();
    let mut short: String = clean.chars().skip(length.saturating_sub(120)).collect();
    while short.len() > 200 {
        short.remove(0);
    }
    if short.is_empty() { "file".into() } else { short }
}

fn read_piece(root: &Path, id: &str, index: u32, offset: u64, length: u64) -> Result<Vec<u8>, String> {
    let read = || -> std::io::Result<Vec<u8>> {
        let mut file = fs::File::open(numbered(root, id, index).map_err(std::io::Error::other)?)?;
        file.seek(SeekFrom::Start(offset))?;
        let mut piece = Vec::new();
        file.take(length.min(MAX_PIECE)).read_to_end(&mut piece)?;
        Ok(piece)
    };
    read().map_err(|error| format!("The shared file could not be read: {error}"))
}

fn add_piece(root: &Path, id: &str, index: u32, piece: &[u8]) -> Result<(), String> {
    let add = || -> std::io::Result<()> {
        let folder = entry(root, id).map_err(std::io::Error::other)?;
        // Only into a share that was begun.
        if !folder.is_dir() {
            return Err(std::io::ErrorKind::NotFound.into());
        }
        let place = numbered(root, id, index).map_err(std::io::Error::other)?;
        fs::create_dir_all(&place)?;
        let mut file = fs::OpenOptions::new().create(true).append(true).open(place.join("data"))?;
        if file.metadata()?.len() + piece.len() as u64 > MAX_FILE {
            return Err(std::io::ErrorKind::FileTooLarge.into());
        }
        file.write_all(piece)
    };
    add().map_err(|error| format!("The file could not be prepared: {error}"))
}

fn forget_old(root: &Path) {
    for old in fs::read_dir(root).into_iter().flatten().flatten() {
        let age = old.metadata().and_then(|about| about.modified()).ok().and_then(|at| at.elapsed().ok());
        if age.is_some_and(|age| age > KEEP_OUTGOING) {
            let _ = fs::remove_dir_all(old.path());
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutgoingFile {
    name: String,
    mime: String,
}

#[derive(Serialize)]
struct ReadyFile {
    path: PathBuf,
    mime: String,
}

/// Gives every written file its own name; the address the other app gets ends with it.
fn name_files(root: &Path, id: &str, files: Vec<OutgoingFile>) -> Result<Vec<ReadyFile>, String> {
    let mut ready = Vec::new();
    for (index, file) in files.into_iter().enumerate() {
        let place = numbered(root, id, index as u32)?;
        let path = place.join(clean_name(&file.name));
        fs::rename(place.join("data"), &path).map_err(|error| format!("The file could not be prepared: {error}"))?;
        ready.push(ReadyFile { path, mime: file.mime });
    }
    Ok(ready)
}

/// Shares from other apps that the page has not taken yet.
#[tauri::command]
pub async fn phone_share_waiting(app: AppHandle) -> Result<serde_json::Value, String> {
    phone(&app, "waiting", ()).await
}

/// The phone's photo picker; null when the person closed it.
#[tauri::command]
pub async fn phone_media_pick(app: AppHandle, max: u32) -> Result<serde_json::Value, String> {
    phone(&app, "pick", serde_json::json!({ "max": max })).await
}

#[tauri::command]
pub async fn phone_staged_read(
    app: AppHandle,
    id: String,
    index: u32,
    offset: u64,
    length: u64,
) -> Result<tauri::ipc::Response, String> {
    read_piece(&folder(&app, "shared-in")?, &id, index, offset, length).map(tauri::ipc::Response::new)
}

#[tauri::command]
pub async fn phone_staged_drop(app: AppHandle, id: String) -> Result<(), String> {
    let place = entry(&folder(&app, "shared-in")?, &id)?;
    match fs::remove_dir_all(place) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.to_string()),
        _ => Ok(()),
    }
}

#[tauri::command]
pub async fn phone_share_begin(app: AppHandle) -> Result<String, String> {
    let root = folder(&app, "shared-out")?;
    forget_old(&root);
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|error| error.to_string())?;
    let id: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    fs::create_dir_all(root.join(&id)).map_err(|error| error.to_string())?;
    Ok(id)
}

#[tauri::command]
pub async fn phone_share_add(app: AppHandle, id: String, index: u32, data: String) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let piece = STANDARD.decode(data).map_err(|_| "Invalid piece of a file".to_owned())?;
    add_piece(&folder(&app, "shared-out")?, &id, index, &piece)
}

#[tauri::command]
pub async fn phone_share_open(app: AppHandle, id: String, text: String, files: Vec<OutgoingFile>) -> Result<(), String> {
    let files = name_files(&folder(&app, "shared-out")?, &id, files)?;
    phone(&app, "open", serde_json::json!({ "text": text, "files": files })).await.map(|_| ())
}

/// Hand an address to another app. `open_external_url` has looked at its kind.
#[cfg(mobile)]
pub(crate) async fn visit<R: Runtime>(app: &AppHandle<R>, url: &str) -> Result<(), String> {
    phone(app, "visit", serde_json::json!({ "url": url })).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("wabi-phone-share-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn an_id_from_the_page_never_leads_out_of_the_folder() {
        let root = root("ids");
        for id in ["", ".", "..", "../x", "a/b", "/etc", "A", "a.b", "a\0"] {
            assert!(entry(&root, id).is_err(), "{id:?}");
            assert!(read_piece(&root, id, 0, 0, 10).is_err(), "{id:?}");
            assert!(add_piece(&root, id, 0, b"x").is_err(), "{id:?}");
        }
        assert!(entry(&root, "picked-0123-ab").is_ok());
        assert!(numbered(&root, "a", MAX_FILES).is_err());
    }

    #[test]
    fn a_file_comes_in_pieces_and_ends() {
        let root = root("in");
        fs::create_dir_all(root.join("a")).unwrap();
        fs::write(root.join("a/0"), b"0123456789").unwrap();
        assert_eq!(read_piece(&root, "a", 0, 0, 4).unwrap(), b"0123");
        assert_eq!(read_piece(&root, "a", 0, 8, 4).unwrap(), b"89");
        assert!(read_piece(&root, "a", 0, 10, 4).unwrap().is_empty());
        assert!(read_piece(&root, "a", 1, 0, 4).is_err());
    }

    #[test]
    fn a_file_goes_out_whole_under_its_own_clean_name() {
        let root = root("out");
        assert!(add_piece(&root, "a", 0, b"x").is_err(), "a share that was not begun");
        fs::create_dir_all(root.join("a")).unwrap();
        add_piece(&root, "a", 0, b"01").unwrap();
        add_piece(&root, "a", 0, b"23").unwrap();
        let file = OutgoingFile { name: "../../cat.png".into(), mime: "image/png".into() };
        let ready = name_files(&root, "a", vec![file]).unwrap();
        assert_eq!(ready[0].path, root.join("a/0/_.._cat.png"));
        assert_eq!(fs::read(&ready[0].path).unwrap(), b"0123");
    }

    #[test]
    fn names_are_cleaned() {
        for (name, clean) in [("cat.png", "cat.png"), ("", "file"), ("...", "file"), (".env", "env"), ("a/b\\c\n.txt", "a_b_c_.txt"), ("แมว.png", "แมว.png")] {
            assert_eq!(clean_name(name), clean);
        }
        let long = clean_name(&format!("{}.png", "ก".repeat(300)));
        assert!(long.len() <= 200 && long.ends_with(".png"));
    }
}
