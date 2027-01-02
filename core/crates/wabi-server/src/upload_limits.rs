//! What an upload may ask of the server: how long its name is, how many one account has open,
//! how much of the disk always stays free, and how long an unfinished one is kept.
//!
//! The numbers are far above what people do. An upload that goes on after hours still goes on.

use std::{
    io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    time::Duration,
};

use axum::http::StatusCode;

use crate::{api::upload::UploadSession, error::{AppError, Result}, state::AppState};

/// As long as a file name can be on the usual systems.
pub const MAX_NAME_CHARS: usize = 255;
/// Two names of 127 characters with a slash between them (RFC 6838).
const MAX_MIME_CHARS: usize = 255;
/// Part of the name on the disk, where a whole name has 255 bytes.
const MAX_EXTENSION_BYTES: usize = 64;
/// Stopped and broken ones count until they are cleared.
pub const MAX_OPEN_UPLOADS: usize = 1_000;
/// What the AIs of one member may have waiting, sent or only announced: as much as one message
/// can hold. An AI's account works for several members, and `MAX_OPEN_UPLOADS` is for all of them.
const MAX_WAITING_FILES: usize = 50;
const MAX_WAITING_BYTES: u64 = 10 * 1024 * 1024 * 1024;
/// An unfinished upload is cleared when nothing came for so long.
pub const KEPT_UNFINISHED: Duration = Duration::from_secs(24 * 60 * 60);
/// Files leave a tenth of the disk free, but never more than this. The database needs the room:
/// without it nobody can write any more.
const MOST_RESERVED: u64 = 2 * 1024 * 1024 * 1024;

const LONG_NAME: AppError = AppError::TooMuch { status: StatusCode::BAD_REQUEST, code: "file_name_too_long",
    message: "A file name can have at most 255 characters. Give the file a shorter one, then send it again" };
const MANY_OPEN: AppError = AppError::TooMuch { status: StatusCode::BAD_REQUEST, code: "too_many_uploads",
    message: "You have 1,000 unfinished uploads. Finish some of them, or wait: each is cleared a day after its last bytes" };
const MANY_WAITING: AppError = AppError::TooMuch { status: StatusCode::BAD_REQUEST, code: "too_many_waiting_files",
    message: "Too many files of yours are waiting to be used: 50 files or 10 GB at most. Use them first, or wait: each is cleared a day after its last bytes" };
pub(crate) const NO_ROOM: AppError = AppError::TooMuch { status: StatusCode::INSUFFICIENT_STORAGE, code: "server_full",
    message: "This server has no room left for this. Tell whoever runs it" };

/// Asked where a file comes in, and never when a stored record is read: what is there stays readable.
pub fn check_name(file_name: &str) -> Result<()> {
    if file_name.chars().count() > MAX_NAME_CHARS { Err(LONG_NAME) } else { Ok(()) }
}

pub fn check_labels(file_name: &str, mime_type: &str) -> Result<()> {
    check_name(file_name)?;
    if mime_type.chars().count() > MAX_MIME_CHARS {
        return Err(AppError::BadRequest("The type of a file can have at most 255 characters".into()));
    }
    Ok(())
}

/// ".jpg" for "photo.jpg". A name whose last part is no extension gets ".bin".
pub(crate) fn extension_of(file_name: &str) -> String {
    Path::new(file_name)
        .extension()
        .and_then(|extension| extension.to_str())
        .filter(|extension| extension.len() <= MAX_EXTENSION_BYTES)
        .map_or_else(|| ".bin".into(), |extension| format!(".{extension}"))
}

pub(crate) fn check_open(already: usize) -> Result<()> {
    if already >= MAX_OPEN_UPLOADS { Err(MANY_OPEN) } else { Ok(()) }
}

/// `waiting` are the sizes of what one member's AI prepared and has not used.
pub(crate) fn check_waiting(waiting: impl Iterator<Item = u64>, coming: u64) -> Result<()> {
    let (files, bytes) = waiting.fold((1, coming), |(files, bytes), one| (files + 1, bytes.saturating_add(one)));
    if files > MAX_WAITING_FILES || bytes > MAX_WAITING_BYTES { Err(MANY_WAITING) } else { Ok(()) }
}

/// Tests only. 0: the usual reserve.
static RESERVE_FOR_TESTS: AtomicU64 = AtomicU64::new(0);

#[doc(hidden)]
pub fn reserve_for_tests(bytes: u64) {
    RESERVE_FOR_TESTS.store(bytes, Ordering::Release);
}

fn reserve(total: u64) -> u64 {
    match RESERVE_FOR_TESTS.load(Ordering::Acquire) {
        0 => (total / 10).min(MOST_RESERVED),
        bytes => bytes,
    }
}

fn fits(free: u64, total: u64, coming: u64) -> bool {
    free.checked_sub(reserve(total)).is_some_and(|rest| rest >= coming)
}

/// Free and total bytes of the disk this folder is on. `None` when it does not say.
async fn measure(folder: &Path) -> io::Result<Option<(u64, u64)>> {
    let folder = folder.to_path_buf();
    let measured = tokio::task::spawn_blocking(move || {
        // A folder that is made with its first file is on the disk of the one around it.
        let there = folder.ancestors().find(|part| part.exists()).unwrap_or(Path::new("."));
        Ok::<_, io::Error>((fs4::available_space(there)?, fs4::total_space(there)?))
    })
        .await
        .map_err(io::Error::other)?;
    Ok(measured.ok().filter(|(_, total)| *total > 0))
}

static ROOM_FOR_TESTS: AtomicU64 = AtomicU64::new(u64::MAX);

/// Tests only, for the whole process: so much is free for files. `u64::MAX` measures again.
#[doc(hidden)]
pub fn room_for_tests(bytes: u64) {
    ROOM_FOR_TESTS.store(bytes, Ordering::Release);
}

/// What files can still fill here: the free bytes above the reserve. `None` when the disk does not say.
pub(crate) async fn free_room(folder: &Path) -> io::Result<Option<u64>> {
    match ROOM_FOR_TESTS.load(Ordering::Acquire) {
        u64::MAX => Ok(measure(folder).await?.map(|(free, total)| free.saturating_sub(reserve(total)))),
        bytes => Ok(Some(bytes)),
    }
}

/// Whether so many more bytes fit into this folder and leave the reserve free. The error has the
/// kind of a full disk, so both are told in the same words. A disk that does not say how much
/// room it has is written to as before.
pub async fn require_room(folder: &Path, coming: u64) -> io::Result<()> {
    static SAID: AtomicBool = AtomicBool::new(false);
    if coming > ROOM_FOR_TESTS.load(Ordering::Acquire) {
        return Err(io::Error::new(io::ErrorKind::StorageFull, "the disk is nearly full"));
    }
    let Some((free, total)) = measure(folder).await? else { return Ok(()) };
    if fits(free, total, coming) {
        SAID.store(false, Ordering::Release);
        return Ok(());
    }
    if !SAID.swap(true, Ordering::AcqRel) {
        tracing::warn!(free, reserve = reserve(total), "a file was refused: the disk is nearly full, and the database needs the rest");
    }
    Err(io::Error::new(io::ErrorKind::StorageFull, "the disk is nearly full"))
}

/// Forget this unfinished upload and remove its bytes, unless it is busy, or no longer `as_it_was`.
/// `None` when it was kept. `Some` when it is forgotten: whether its staging bytes were still there.
pub(crate) async fn give_up(state: &AppState, session: &UploadSession, as_it_was: impl Fn(&UploadSession) -> bool) -> Option<bool> {
    // Bytes are arriving, or it is being finished.
    let Ok(_gate) = session.write_gate.try_lock() else { return None };
    // Its publication may be saved although its bytes did not get to their place. The next start
    // needs them then. Where they did, only this list still knows of the upload.
    if state.upload_registry.get(&session.final_name()).await.is_some()
        && tokio::fs::try_exists(&session.temp_path).await.unwrap_or(true)
    {
        return None;
    }
    let mut sessions = state.upload_state.sessions.write().await;
    if !sessions.get(&session.upload_id).is_some_and(as_it_was) {
        return None;
    }
    sessions.remove(&session.upload_id);
    drop(sessions);
    Some(remove(&session.temp_path).await)
}

/// Remove unfinished uploads for which nothing came in `after`, and the files an earlier run of the
/// server left in the staging folder. Nobody can go on with those: the list of open uploads is in
/// memory.
///
/// Only call it after `reconcile_published_assets`, which finishes what was already published, and
/// notes as lost what it could not finish. That stays: it can be the only copy.
/// `serving` is false once, at the start, when nobody writes there yet.
pub async fn clear_unfinished(state: &AppState, after: Duration, serving: bool) -> usize {
    let mut cleared = 0;
    let idle: Vec<_> = state.upload_state.sessions.read().await.values()
        .filter(|session| session.last_used.elapsed() >= after)
        .cloned()
        .collect();
    for session in idle {
        cleared += usize::from(give_up(state, &session, |now| now.last_used.elapsed() >= after).await == Some(true));
    }

    let folder = PathBuf::from(&state.config.uploads_dir).join(".tmp");
    let of_lost_files = state.upload_registry.staged_of_lost(&folder).await;
    let mut staged = match tokio::fs::read_dir(&folder).await {
        Ok(entries) => entries,
        Err(error) => {
            if error.kind() != io::ErrorKind::NotFound {
                tracing::warn!(%error, "the folder of unfinished uploads could not be read");
            }
            return cleared;
        }
    };
    while let Ok(Some(entry)) = staged.next_entry().await {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let upload = uuid::Uuid::parse_str(name).is_ok_and(|id| id.to_string() == name);
        if !upload && (serving || !name.starts_with("registry-")) {
            continue;
        }
        let Ok(found) = tokio::fs::symlink_metadata(entry.path()).await else { continue };
        let old = found.modified().ok().and_then(|at| at.elapsed().ok()).is_some_and(|age| age >= after);
        if !found.is_file() || !old || state.upload_state.sessions.read().await.contains_key(name) {
            continue;
        }
        if of_lost_files.contains(&entry.path()) {
            continue;
        }
        cleared += usize::from(remove(&entry.path()).await);
    }
    if cleared > 0 {
        tracing::info!(cleared, "unfinished uploads were cleared");
    }
    cleared
}

async fn remove(path: &Path) -> bool {
    match tokio::fs::remove_file(path).await {
        Ok(()) => true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        // Tried again as a leftover of the folder.
        Err(error) => {
            tracing::warn!(%error, "an unfinished upload could not be removed");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIB: u64 = 1024 * 1024 * 1024;

    #[test]
    fn a_tenth_of_the_disk_stays_free_and_two_gibibytes_at_most() {
        assert!(fits(2 * GIB, 10 * GIB, GIB));
        assert!(!fits(2 * GIB, 10 * GIB, GIB + 1));
        assert!(fits(3 * GIB, 1000 * GIB, GIB));
        assert!(!fits(3 * GIB, 1000 * GIB, GIB + 1));
        assert!(!fits(GIB, 1000 * GIB, 0));
        assert!(!fits(3 * GIB, 1000 * GIB, u64::MAX));
    }

    #[test]
    fn an_ai_has_as_much_waiting_as_one_message_holds() {
        assert!(check_waiting([GIB; 9].into_iter(), GIB).is_ok());
        assert!(check_waiting([GIB; 9].into_iter(), GIB + 1).is_err());
        assert!(check_waiting([1; 49].into_iter(), 1).is_ok());
        assert!(check_waiting([1; 50].into_iter(), 1).is_err());
        assert!(check_waiting([u64::MAX; 2].into_iter(), u64::MAX).is_err());
    }

    #[test]
    fn a_name_is_counted_in_characters_and_keeps_its_extension() {
        assert!(check_labels(&"ภ".repeat(MAX_NAME_CHARS), "image/png").is_ok());
        assert!(check_labels(&"a".repeat(MAX_NAME_CHARS + 1), "image/png").is_err());
        assert!(check_labels("a.png", &"a".repeat(MAX_MIME_CHARS + 1)).is_err());
        assert_eq!(extension_of("report.final.pdf"), ".pdf");
        assert_eq!(extension_of("notes"), ".bin");
        assert_eq!(extension_of(&format!("a.{}", "b".repeat(65))), ".bin");
    }
}
