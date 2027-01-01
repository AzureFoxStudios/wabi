//! Call recordings in the desktop app: the page hands over piece after piece while the call goes
//! on, and each one is written to Documents/WabiRecordings at once. A crash loses the last second,
//! and what is there can be played.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use tauri::{AppHandle, Manager, State, Webview};

use crate::workspace_export::disk::safe_name;

/// The files that are being written, each with the page (its webview) that began it.
#[derive(Default)]
pub struct Recordings(Mutex<(u32, HashMap<u32, Open>)>);

struct Open {
    page: String,
    file: File,
    path: PathBuf,
}

impl Recordings {
    /// `work` on a file this page began. Another page can't reach it.
    fn with<T>(&self, page: &str, id: u32, work: impl FnOnce(&mut HashMap<u32, Open>) -> T) -> Result<T, String> {
        let mut open = self.0.lock().map_err(|_| "Recordings are not available")?;
        if open.1.get(&id).is_none_or(|one| one.page != page) { return Err("This recording is not open".into()); }
        Ok(work(&mut open.1))
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedRecording {
    id: u32,
    path: String,
}

/// A new file in `folder`. Never one that is there already: `name (2).mp4` then.
fn new_file(folder: &Path, suggested: &str) -> io::Result<(File, PathBuf)> {
    let name = safe_name(suggested);
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, format!(".{extension}")),
        _ => (name.as_str(), String::new()),
    };
    for n in 1..1000 {
        let path = folder.join(if n == 1 { name.clone() } else { format!("{stem} ({n}){extension}") });
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((file, path)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(io::ErrorKind::AlreadyExists, "too many recordings with this name"))
}

#[tauri::command(async)]
pub fn call_recording_start(app: AppHandle, page: Webview, recordings: State<'_, Recordings>, suggested_name: String) -> Result<StartedRecording, String> {
    let documents = app
        .path()
        .document_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(|error| format!("Could not find a folder for recordings: {error}"))?;
    let folder = documents.join("WabiRecordings");
    std::fs::create_dir_all(&folder).map_err(|error| format!("Could not make the folder for recordings: {error}"))?;
    let (file, path) = new_file(&folder, &suggested_name).map_err(|error| format!("Could not make the recording: {error}"))?;
    let mut open = recordings.0.lock().map_err(|_| "Recordings are not available")?;
    open.0 += 1;
    let id = open.0;
    let shown = path.to_string_lossy().into_owned();
    open.1.insert(id, Open { page: page.label().to_owned(), file, path });
    Ok(StartedRecording { id, path: shown })
}

#[tauri::command(async)]
pub fn call_recording_append(page: Webview, recordings: State<'_, Recordings>, id: u32, piece: String) -> Result<(), String> {
    let bytes = BASE64_STANDARD.decode(piece.as_bytes()).map_err(|error| format!("Broken piece of a recording: {error}"))?;
    recordings.with(page.label(), id, |open| open.get_mut(&id).map_or(Ok(()), |one| one.file.write_all(&bytes)))?
        .map_err(|error| format!("Could not write the recording: {error}"))
}

/// Bytes near the start of the file that are only known at the end: how long it is.
#[derive(serde::Deserialize)]
pub struct Fill {
    at: u64,
    bytes: Vec<u8>,
}

/// Over what is there, and never past the end.
fn fill_in(file: &mut File, fill: &Fill) -> io::Result<()> {
    if fill.at.saturating_add(fill.bytes.len() as u64) > file.metadata()?.len() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "outside the recording"));
    }
    file.seek(SeekFrom::Start(fill.at))?;
    file.write_all(&fill.bytes)
}

/// `keep: false` takes a recording away again that nothing was recorded into.
#[tauri::command(async)]
pub fn call_recording_end(page: Webview, recordings: State<'_, Recordings>, id: u32, keep: bool, fill: Option<Fill>) -> Result<(), String> {
    let Open { mut file, path, .. } = recordings.with(page.label(), id, |open| open.remove(&id))?.ok_or("This recording is not open")?;
    let done = fill.filter(|_| keep).map_or(Ok(()), |fill| fill_in(&mut file, &fill)).and_then(|()| file.sync_all());
    drop(file);
    if keep { done } else { std::fs::remove_file(path) }.map_err(|error| format!("Could not finish the recording: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_page_that_began_a_recording_reaches_it() {
        let folder = std::env::temp_dir().join(format!("wabi-recordings-page-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let (file, path) = new_file(&folder, "one.webm").unwrap();
        let recordings = Recordings::default();
        recordings.0.lock().unwrap().1.insert(1, Open { page: "main".into(), file, path });
        assert!(recordings.with("other", 1, |open| open.remove(&1)).is_err());
        assert!(recordings.with("main", 2, |open| open.len()).is_err());
        assert!(recordings.with("main", 1, |open| open.remove(&1)).unwrap().is_some());
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn a_recording_stays_in_its_folder_and_never_replaces_one() {
        let folder = std::env::temp_dir().join(format!("wabi-recordings-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let (mut first, path) = new_file(&folder, "Wabi call with Bob.mp4").unwrap();
        first.write_all(b"one").unwrap();
        fill_in(&mut first, &Fill { at: 1, bytes: b"xy".to_vec() }).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"oxy");
        assert!(fill_in(&mut first, &Fill { at: 2, bytes: b"zz".to_vec() }).is_err());
        let (_, second) = new_file(&folder, "Wabi call with Bob.mp4").unwrap();
        assert_eq!(second.file_name().unwrap(), "Wabi call with Bob (2).mp4");
        assert_eq!(std::fs::read(&path).unwrap(), b"oxy");
        for name in ["../out.mp4", "D:out.mp4", "/etc/out.mp4", "a\\..\\out.mp4", "a:stream.mp4", "..", "", "CON.mp4"] {
            let (_, path) = new_file(&folder, name).unwrap();
            assert_eq!(path.parent().unwrap(), folder, "{name}");
            assert!(!path.file_name().unwrap().to_string_lossy().contains([':', '/', '\\']), "{name}");
        }
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
