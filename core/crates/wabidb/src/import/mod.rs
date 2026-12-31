//! Brings the data of older versions into the database.
//!
//! Until the end of 2026 Wabi kept every change in an encrypted log (`log`).
//! Messages, channels and channel members were in a SQLite file (`read_model`)
//! beside it, and all other tables in a file that was written now and then and
//! at an ordinary end (`snapshot`). The first start on such a folder makes one
//! database of them.
//!
//! **Two ways.** After an ordinary end both files hold every change. They are
//! copied as they are, and then compared with what arrived, byte by byte. In any
//! other case, such as a power cut, the changes that the files do not have come
//! from the log.
//!
//! **The old files are not changed** until the new one is finished, checked and
//! on the disk. A start that is cut off, a full disk or something that cannot be
//! read leaves them as they were, and the version before starts on them again.
//! Then they go into `before-sqlite/`, and the server deletes them a week later
//! ([`forget`]).
//!
//! **And back.** Until then the version before can start on the old files again,
//! without what was written since. With it: [`back`].
//!
//! Tests: `tests`, with folders that real older versions wrote.

pub(crate) mod back;
mod folder;
mod log;
mod read_model;
mod snapshot;
#[cfg(test)]
mod tests;

use crate::domain_modules::{self, DomainModule};
use crate::error::{DatabaseFault, Result, WabiError};
use crate::fingerprint::root_key_name;
use crate::inspect;
use crate::projections::handler::{DispatchTable, DurableEvent, Projection};
use crate::projections::{albums, channel_members, channels, forum, messages, user_deletion, voice_restrictions};
use crate::storage::fsync::fsync_dir_sync;
use crate::store::{self, schema, sql_error, Opened, ProjectionState, MAX_COMMIT_SEQ};
use log::{KeyFits, Log};
use read_model::Found;
use snapshot::Header;
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

/// Where the files of the older version go.
pub(crate) const KEPT: &str = "before-sqlite";
/// The last version that writes a log, as a Git tag. Every message that asks for
/// the older version names it.
pub(crate) const VERSION_BEFORE: &str = "before-sqlite";
/// The database while it is being filled.
const UNFINISHED: &str = "wabi.sqlite3.new";
/// Rows of `about`: when the data came over (microseconds since 1970), the last
/// change in the log it came from, how many rows could not be read then, and that
/// the older files are out of the way.
const IMPORTED_AT: &str = "imported_at";
const IMPORTED_LOG: &str = "imported_log";
const UNREADABLE: &str = "imported_unreadable_rows";
/// How many numbers had been given to changes that are in no file.
const PERHAPS_LOST: &str = "imported_perhaps_lost";
const PUT_AWAY: &str = "older_files_put_away";

/// What the start knows.
pub(crate) struct Start<'a> {
    pub data_dir: &'a Path,
    pub root_key: &'a [u8; 32],
    pub accept_unmatched_root_key: bool,
    pub modules: &'a [DomainModule],
    pub handlers: &'a DispatchTable,
}

/// Before the database is opened: make it from the files of an older version,
/// when there are any. The caller holds the folder's lock. Returns what an operator
/// should know about them.
pub(crate) fn run(start: &Start) -> Result<Option<String>> {
    let data_dir = start.data_dir;
    let (database, unfinished) = (store::path_in(data_dir), data_dir.join(UNFINISHED));
    // From a start that was cut off.
    remove_database(&unfinished)?;
    let old = folder::old_files(data_dir);
    if has_content(&database)? {
        if folder::holds_data(&old) {
            finish(start, &database)?;
        } else if !old.is_empty() && store::look_at_rest(&database, |_| Ok(())).is_ok() {
            // Beside a database without tables it would be the only sign that there
            // was data ([`had_one`]).
            folder::forget_manifest(data_dir)?;
        }
        return Ok(None);
    }
    if let Some(gone) = database_gone(data_dir) {
        return Err(gone);
    }
    if old.is_empty() {
        return Ok(None);
    }
    let kept = folder::in_the_way(data_dir);
    if !kept.is_empty() {
        return Err(refuse(
            data_dir,
            format!("{KEPT} still holds files from an earlier move ({}); move them somewhere else", kept.join(", ")),
        ));
    }
    if data_dir.join(KEPT).symlink_metadata().is_ok_and(|found| !found.is_dir()) {
        return Err(refuse(data_dir, format!("{KEPT} is not a folder, and the older files go there; move it away")));
    }
    if let Some(name) = folder::cannot_move(data_dir) {
        return Err(refuse(
            data_dir,
            format!(
                "something is mounted on {name}, so it cannot go into {KEPT} afterwards. Copy what is in it into an \
                 ordinary folder of the same name, without the mount"
            ),
        ));
    }
    // A disk on which SQLite cannot work, such as a network share, has to show
    // now, while the older files are where they were.
    let tried = store::open_file(&unfinished).map(drop);
    remove_database(&unfinished)?;
    tried.map_err(|error| if is_full(&error) { explain(start, error) } else { error })?;

    let began = std::time::Instant::now();
    tracing::warn!(
        "this data was written by an older version of Wabi. It moves into one database now, once. The server \
         answers when that is done; do not stop it"
    );
    let made = make(start, &unfinished).and_then(|made| {
        std::fs::File::options().write(true).open(&unfinished)?.sync_all()?;
        folder::put_log_away(data_dir)?;
        std::fs::rename(&unfinished, &database)?;
        Ok(made)
    });
    let made = match made {
        Ok(made) => made,
        Err(error) => {
            if let Err(error) = remove_database(&unfinished) {
                tracing::warn!("{UNFINISHED} could not be deleted: {error}");
            }
            return Err(explain(start, error));
        }
    };
    // From here on the database is the data of this server, whatever goes wrong.
    fsync_dir_sync(data_dir)?;
    folder::put_away(data_dir)?;
    tracing::warn!(
        "the data is in wabi.sqlite3 now: {}, in {:.1} s. The older files are in {KEPT}",
        made.holds,
        began.elapsed().as_secs_f64()
    );
    Ok(made.perhaps_lost)
}

/// Whether there is a database, or something else that is in its place. A file of
/// 0 bytes is none: a start that was cut off leaves one, and so does the program
/// `sqlite3` when somebody looks for a database that is not there.
fn has_content(database: &Path) -> std::io::Result<bool> {
    match database.symlink_metadata() {
        Ok(found) => Ok(!found.is_file() || found.len() > 0),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

/// The folder had a database, and it is not there any more. A new server must not
/// take its place: it would be empty, and the first person to sign up would own it.
pub(crate) fn database_gone(data_dir: &Path) -> Option<WabiError> {
    let database = store::path_in(data_dir);
    if has_content(&database).unwrap_or(true) || folder::holds_data(&folder::old_files(data_dir)) {
        return None;
    }
    had_one(data_dir, store::log_of(&database).symlink_metadata().is_ok())
}

/// Before a database without any tables gets them.
pub(crate) fn may_begin(data_dir: &Path) -> Result<()> {
    had_one(data_dir, false).map_or(Ok(()), Err)
}

/// `None`: nothing says that there was data in this folder.
fn had_one(data_dir: &Path, its_log_is_there: bool) -> Option<WabiError> {
    let hint = if !folder::in_the_way(data_dir).is_empty() {
        format!(
            ". To begin again from the older files it was made from, and lose what was written since, delete the file \
             projections and move everything that is in {KEPT} to where it was"
        )
    } else if folder::is_signed(data_dir) || its_log_is_there {
        String::new()
    } else {
        let manifest = Manifest::read(data_dir);
        let says = if manifest.is_damaged { "cannot be read" } else { "says that there were changes" };
        return (manifest.is_damaged || manifest.highest > 0).then(|| {
            refuse(
                data_dir,
                format!(
                    "a part of the folder is missing: {} is from an older version and {says}, but its folders global, \
                     streams and projections are not there. Put the complete folder back from a backup",
                    folder::MANIFEST
                ),
            )
        });
    };
    Some(refuse(
        data_dir,
        format!(
            "the database wabi.sqlite3 is missing or empty, and this folder had one. Put the complete folder back \
             from a backup{hint}"
        ),
    ))
}

/// Delete the files of the older version when the move was longer ago than
/// `after`. Returns whether they were there and are gone now. They may be the only
/// other copy of the data, so first the database is looked at, every page and every
/// row of it. When something may have been missing in the move, they stay until
/// somebody deletes them who knows.
pub(crate) fn forget(data_dir: &Path, state: &ProjectionState, after: Duration) -> Result<bool> {
    let kept = data_dir.join(KEPT);
    let Some(moved_at) = state.read(|sql| schema::read_about::<i64>(sql, IMPORTED_AT))? else { return Ok(false) };
    let age = now_micros().saturating_sub(moved_at);
    if age < i64::try_from(after.as_micros()).unwrap_or(i64::MAX) || !kept.is_dir() {
        return Ok(false);
    }
    let stays = |why: String| Err(WabiError::Corrupt { location: KEPT.into(), detail: why });
    if let Some(changes) = state.read(|sql| schema::read_about::<i64>(sql, PERHAPS_LOST))? {
        return stays(format!(
            "up to {changes} changes may have been missing when the data moved. If nothing is missing, delete the folder"
        ));
    }
    state.read(store::is_sound)?;
    let (now, before) =
        state.read(|sql| Ok((inspect::unreadable_rows(sql)?, schema::read_about::<String>(sql, UNREADABLE)?)))?;
    let before = before.unwrap_or_default();
    let new = now.iter().filter(|row| !before.split(' ').any(|known| known == *row)).count();
    if new > 0 {
        return stays(format!("{new} rows cannot be read any more that came from the older version"));
    }
    std::fs::remove_dir_all(&kept)?;
    fsync_dir_sync(data_dir)?;
    Ok(true)
}

/// The database is there, and so are files of an older version. When it was made
/// from them, a start was cut off while it put them away.
fn finish(start: &Start, database: &Path) -> Result<()> {
    let newest = Log::open(start.data_dir, start.root_key)?.newest();
    let (made_from, put_away) = store::look_at_rest(database, |sql| {
        Ok((schema::read_about::<i64>(sql, IMPORTED_LOG)?, schema::read_about::<i64>(sql, PUT_AWAY)?))
    })?;
    let not_these = match made_from {
        None => format!("The database was not made from older files. These end with change {newest}"),
        Some(made_from) if made_from != newest as i64 => {
            format!("The database was made from files that ended with change {made_from}, these end with change {newest}")
        }
        Some(_) if put_away.is_some() => "They were put here after the database was made".to_owned(),
        Some(_) => return folder::put_away(start.data_dir),
    };
    Err(refuse(
        start.data_dir,
        format!(
            "there is a database, wabi.sqlite3, and there are files of an older version (streams, global, \
             projections). Only one of them can be the data of this server: move the other away. {not_these}"
        ),
    ))
}

/// The start got to the end: the folder has a database, and from now on older
/// files in it are not the ones that the database was made from.
pub(crate) fn note_the_end(data_dir: &Path, opened: &Opened) -> Result<()> {
    folder::sign(data_dir)?;
    let state = &opened.writer;
    let about = |name| state.read(|sql| schema::read_about::<i64>(sql, name));
    if about(IMPORTED_AT)?.is_none() || about(PUT_AWAY)?.is_some() {
        return Ok(());
    }
    opened.change(opened.readers.applied_commit_seq(), |state| {
        state.write(|sql| schema::write_about(sql, PUT_AWAY, 1).map_err(sql_error))
    })
}

// ---- Looking at a folder of an older version, without moving it -----------

/// Whether the folder has data of an older version.
pub(crate) fn has_older_files(data_dir: &Path) -> bool {
    folder::holds_data(&folder::old_files(data_dir))
}

/// The number of the last change.
pub(crate) fn newest_change(data_dir: &Path) -> Result<u64> {
    // The key is only needed for what is in the changes.
    let in_the_log = Log::open(data_dir, &[0; 32])?.newest();
    let saved = snapshot::read_header(&data_dir.join("projections").join("snapshot.json"))?;
    Ok(in_the_log.max(saved.map_or(0, |saved| saved.watermark)))
}

/// See `inspect::latest_change_time`.
pub(crate) fn latest_time(data_dir: &Path) -> Result<Option<i64>> {
    Ok(Log::open(data_dir, &[0; 32])?.latest_time())
}

/// `None`: there is nothing to try the key on.
pub(crate) fn key_fits(data_dir: &Path, root_key: &[u8; 32]) -> Result<Option<bool>> {
    Ok(match Log::open(data_dir, root_key)?.key_fits()? {
        KeyFits::Yes => Some(true),
        KeyFits::No => Some(false),
        KeyFits::Unknown => None,
    })
}

/// Make a database from the older files in a new file, with every check of the
/// move, and leave the folder as it is.
pub(crate) fn into(data_dir: &Path, root_key: &[u8; 32], target: &Path) -> Result<()> {
    let handlers = crate::engine::handlers::all(&[])?;
    let start = Start { data_dir, root_key, accept_unmatched_root_key: false, modules: &[], handlers: &handlers };
    make(&start, target).map(drop)
}

fn refuse(data_dir: &Path, detail: String) -> WabiError {
    WabiError::Corrupt { location: data_dir.display().to_string(), detail: format!("{detail}. Nothing was changed") }
}

fn is_full(error: &WabiError) -> bool {
    match error {
        WabiError::Database { fault, .. } => *fault == DatabaseFault::Full,
        WabiError::Io(error) => {
            matches!(error.kind(), std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded)
        }
        _ => false,
    }
}

/// What an operator can do about it.
fn explain(start: &Start, error: WabiError) -> WabiError {
    if is_full(&error) {
        // An event takes at least three times its size in the log.
        let size = |folder: &str| size_of(&start.data_dir.join(folder));
        let needed = size("projections").max(size("streams") / 3) / 1_000_000 + 10;
        return WabiError::Database {
            fault: DatabaseFault::Full,
            detail: format!(
                "there is not enough room on the disk to move the data into one database: about {needed} MB \
                 more are needed. Nothing was changed; make room and start again"
            ),
        };
    }
    let why = match error {
        WabiError::WrongRootKey { .. } => return error,
        WabiError::Corrupt { location, detail } => format!("{location}: {detail}"),
        other => other.to_string(),
    };
    refuse(
        start.data_dir,
        format!(
            "the data of an older version could not be moved into the database: {why}. Start the older version \
             once more (Git tag {VERSION_BEFORE}), stop it without force, and then start this one again. If that \
             version does not start either, the data has to come back from a backup"
        ),
    )
}

/// Of everything in a folder.
fn size_of(folder: &Path) -> u64 {
    let entries = std::fs::read_dir(folder).into_iter().flatten().flatten();
    entries
        .map(|entry| match entry.metadata() {
            Ok(found) if found.is_dir() => size_of(&entry.path()),
            Ok(found) => found.len(),
            Err(_) => 0,
        })
        .sum()
}

/// Delete an unfinished database, with what SQLite kept beside it.
fn remove_database(file: &Path) -> std::io::Result<()> {
    for file in std::iter::once(file.to_path_buf()).chain(store::files_beside(file)) {
        match std::fs::remove_file(file) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
    }
    Ok(())
}

fn now_micros() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |now| i64::try_from(now.as_micros()).unwrap_or(i64::MAX))
}

fn cannot(why: impl Into<String>) -> WabiError {
    WabiError::Corrupt { location: "the older files".into(), detail: why.into() }
}

// ---- Filling the new database -------------------------------------------

/// What the older version wrote down about its log.
#[derive(Default)]
struct Manifest {
    /// The highest number any change has had.
    highest: u64,
    /// The first change of the log, when it was last known to be whole.
    first: Option<u64>,
    /// The log has lost what is below this change.
    incomplete_below: Option<u64>,
    /// It is there, but it says nothing.
    is_damaged: bool,
}

impl Manifest {
    /// Nothing in it is needed as long as the changes themselves are there.
    fn read(data_dir: &Path) -> Self {
        let file = std::fs::read(data_dir.join(folder::MANIFEST));
        let is_there = !matches!(&file, Err(error) if error.kind() == std::io::ErrorKind::NotFound);
        let value: serde_json::Value = serde_json::from_slice(&file.unwrap_or_default()).unwrap_or_default();
        let number = |name: &str| value.get(name).and_then(serde_json::Value::as_u64);
        Self {
            highest: number("highest_commit_seq").unwrap_or(0),
            first: number("log_head_commit"),
            incomplete_below: number("incomplete_log_below"),
            is_damaged: is_there && !value.is_object(),
        }
    }
}

/// `global/incomplete-log.json`: the log has lost what is below this change.
fn incomplete_below(data_dir: &Path) -> Result<Option<u64>> {
    #[derive(serde::Deserialize)]
    struct Record {
        incomplete_below: u64,
    }
    let path = data_dir.join("global").join("incomplete-log.json");
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(|Record { incomplete_below }| Some(incomplete_below))
            .map_err(|error| cannot(format!("{} cannot be read: {error}", path.display()))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// A database that was filled and checked. Both are for the operator.
struct Made {
    /// What is in it.
    holds: String,
    /// Numbers were given to changes that are in no file.
    perhaps_lost: Option<String>,
}

fn make(start: &Start, unfinished: &Path) -> Result<Made> {
    let data_dir = start.data_dir;
    let snapshot = data_dir.join("projections").join("snapshot.json");
    let header = snapshot::read_header(&snapshot)?;
    let has_snapshot = header.is_some();
    let header = header.unwrap_or_default();
    let mut log = Log::open(data_dir, start.root_key)?;
    check_root_key(start, &mut log)?;
    if let Some(unknown) = header.domains.keys().find(|id| start.modules.iter().all(|module| module.id != **id)) {
        return Err(cannot(format!("it holds records of the module {unknown:?}, which this build does not have")));
    }
    let manifest = Manifest::read(data_dir);
    let model = read_model::look(data_dir)?;
    let model_newest = match &model {
        Found::Nothing => 0,
        Found::Usable { newest } | Found::Unusable { newest, .. } => *newest,
    };
    let found = log.newest().max(header.watermark).max(model_newest);
    let begun = log::begun(data_dir).unwrap_or_else(|error| {
        tracing::warn!("not all of the older files can be read: {error}");
        0
    });
    let newest = found.max(manifest.highest).max(begun);
    if newest > MAX_COMMIT_SEQ {
        return Err(cannot(format!("a file says that the last change has the number {newest}, which cannot be")));
    }
    if found == 0 && (newest > 0 || manifest.is_damaged || size_of(&data_dir.join("streams")) > 0) {
        return Err(cannot(
            "a part of the folder is missing. There were changes, but neither the index of the log (global) nor the \
             saved tables (projections) are there",
        ));
    }
    // The older version gave a change its number before it confirmed the change.
    let perhaps_lost = (found < newest).then(|| {
        format!(
            "the files of the older version end with change {found}, but it had begun changes up to {newest}. Either \
             they were never finished, or a part of the files is missing. The older files stay in {KEPT} until you \
             delete them"
        )
    });
    if let Some(perhaps_lost) = &perhaps_lost {
        tracing::warn!("{perhaps_lost}");
    }

    let new = store::make(unfinished)?;
    let as_they_are =
        model == Found::Usable { newest: header.watermark } && log.newest() <= header.watermark;
    if as_they_are && start.modules.is_empty() {
        new.writer.read(|sql| read_model::copy(sql, data_dir))?;
        if has_snapshot {
            new.change(newest, |state| copy_tables(state, &snapshot))?;
            check(tables_differ(&new.writer, &snapshot)?)?;
        }
        check(new.writer.read(|sql| read_model::difference(sql, data_dir))?)?;
    } else {
        log_is_whole(&log, &header, model_newest, &manifest, incomplete_below(data_dir)?)?;
        if let Found::Unusable { why, .. } = &model {
            tracing::warn!("the older file with the messages cannot be used ({why}); they come from the log");
        }
        if has_snapshot {
            new.change(newest, |state| copy_tables(state, &snapshot))?;
            check(tables_differ(&new.writer, &snapshot)?)?;
        }
        new.change(newest, |state| from_the_log(start, state, &mut log, header.watermark))?;
        if model == (Found::Usable { newest: log.newest() }) {
            check(new.writer.read(|sql| read_model::difference(sql, data_dir))?)?;
        }
    }

    new.change(newest, |state| {
        albums::AlbumProjection::rebuild_id_index(state)?;
        if has_snapshot && header.forum_version != Some(FORUM_VERSION) {
            count_votes_again(state, &mut log)?;
        }
        state.write(|sql| {
            if let Some(time) = log.latest_time() {
                schema::write_about(sql, schema::LATEST_TIME, time).map_err(sql_error)?;
            }
            // A computer without a clock battery may begin years ago.
            let now = now_micros().max(log.latest_time().unwrap_or(0));
            let unreadable = inspect::unreadable_rows(sql)?.into_iter().collect::<Vec<_>>().join(" ");
            if perhaps_lost.is_some() {
                schema::write_about(sql, PERHAPS_LOST, (newest - found) as i64).map_err(sql_error)?;
            }
            // With the key here, no start can open this with another one, also when
            // this one is cut off.
            schema::write_about(sql, schema::ROOT_KEY_NAME, root_key_name(start.root_key))
                .and_then(|()| schema::write_about(sql, IMPORTED_AT, now))
                .and_then(|()| schema::write_about(sql, IMPORTED_LOG, log.newest() as i64))
                .and_then(|()| schema::write_about(sql, UNREADABLE, unreadable))
                .map_err(sql_error)
        })
    })?;
    new.writer.read(store::is_sound)?;
    let rows = |table: &str| -> Result<i64> {
        let count = format!("SELECT count(*) FROM {table}");
        new.writer.read(|sql| sql.query_row(&count, [], |row| row.get(0)).map_err(sql_error))
    };
    let accounts = new.writer.index_len("users")?;
    let holds = format!("{} messages, {} rooms, {accounts} accounts", rows("messages")?, rows("channels")?);
    Ok(Made { holds, perhaps_lost })
}

fn check(difference: Option<String>) -> Result<()> {
    match difference {
        Some(difference) => Err(cannot(format!("what arrived is not what was there: {difference}"))),
        None => Ok(()),
    }
}

/// With another root key the server would run, but it could not open what the
/// old one sealed. Asked before anything is written.
fn check_root_key(start: &Start, log: &mut Log) -> Result<()> {
    match log.key_fits()? {
        KeyFits::Yes | KeyFits::Unknown => Ok(()),
        KeyFits::No if start.accept_unmatched_root_key => {
            tracing::warn!("the root key is not the key of this data. This start was allowed all the same");
            Ok(())
        }
        KeyFits::No => Err(WabiError::WrongRootKey {
            explanation: "the root key is not the key of this data; nothing was changed".into(),
        }),
    }
}

/// Tables of an older version that do not come over. The first ones come from
/// `read_model` or from the log; the others were ways to find a message, and the
/// last event of every type that a version did not know.
const LEFT_BEHIND: [&str; 10] = [
    "messages",
    "message_versions",
    "channels",
    "channel_members",
    "channel_membership_versions",
    "messages_by_channel",
    "messages_by_author",
    "messages_by_channel_time",
    "message_by_id_v1",
    "events",
];

fn comes_over(table: &str) -> bool {
    // Rows of domain modules are made again from their events.
    !LEFT_BEHIND.contains(&table) && !table.starts_with(domain_modules::INDEX_PREFIX)
}

fn copy_tables(state: &ProjectionState, snapshot: &Path) -> Result<()> {
    snapshot::each_row(snapshot, |table, key, value| {
        // Versions before September 2026 did not know these events and kept only
        // the last one. What they did is not in any table.
        if table == "events" && voice_restrictions::EVENTS.iter().any(|event| event.as_bytes() == key) {
            return Err(cannot("it holds mutes from a version that did not know them yet"));
        }
        if comes_over(table) { state.insert(table, key, value) } else { Ok(()) }
    })
}

/// How the tables differ from the ones in the snapshot. `None`: every row is
/// there, is the same to the last byte, and there is no other.
fn tables_differ(state: &ProjectionState, snapshot: &Path) -> Result<Option<String>> {
    let (mut rows, mut other) = (HashMap::<String, usize>::new(), None);
    snapshot::each_row(snapshot, |table, key, value| {
        if comes_over(table) {
            *rows.entry(table.to_owned()).or_default() += 1;
            if other.is_none() && state.get(table, key)?.as_deref() != Some(value) {
                other = Some(format!("a row of {table} is not the same"));
            }
        }
        Ok(())
    })?;
    if other.is_some() {
        return Ok(other);
    }
    for table in state.table_names() {
        let (before, now) = (rows.remove(&*table).unwrap_or(0), state.index_len(&table)?);
        if before != now {
            return Ok(Some(format!("{table} had {before} rows and has {now}")));
        }
    }
    Ok(rows.into_keys().next().map(|table| format!("the table {table} is missing")))
}

/// The log is needed: it must hold every change, from the first one to the last
/// one that any file knows.
fn log_is_whole(
    log: &Log,
    header: &Header,
    model_newest: u64,
    manifest: &Manifest,
    recorded: Option<u64>,
) -> Result<()> {
    let lost = [recorded, manifest.incomplete_below, header.incomplete_log_below].into_iter().flatten().max();
    if let Some(below) = lost {
        return Err(cannot(format!(
            "the server was not stopped in the ordinary way, and the changes up to {below} are missing in its log"
        )));
    }
    if let Some(what) = &log.incomplete {
        return Err(cannot(format!(
            "a part of the index of its log is missing ({what}), and without it messages would be missing. Put the \
             complete folder global/commit-index here"
        )));
    }
    if let (Some(known), Some(first)) = (manifest.first, log.first()) {
        if first > known {
            return Err(cannot(format!("its log began with change {known}, and now begins with change {first}")));
        }
    }
    let known = header.watermark.max(model_newest);
    if log.newest() < known {
        return Err(cannot(format!("its log ends with change {}, but there were {known}", log.newest())));
    }
    Ok(())
}

/// Bring the tables from the snapshot's change to the newest one. Messages,
/// channels and channel members come from the log alone, from its beginning.
fn from_the_log(start: &Start, state: &ProjectionState, log: &mut Log, snapshot_at: u64) -> Result<()> {
    let own: [&dyn Projection; 3] =
        [&messages::MessagesProjection, &channels::ChannelProjection, &channel_members::ChannelMembersProjection];
    domain_modules::prepare(state, start.modules)?;
    let mut unknown = HashMap::<String, u64>::new();
    let (mut told, mut changes) = (std::time::Instant::now(), 0u64);
    let newest = log.newest();
    log.each_commit(|seq, events| {
        for event in &events {
            let applied = apply(start, state, &own, event, seq <= snapshot_at);
            if !applied.map_err(|error| describe(error, event))? {
                *unknown.entry(event.event_type.clone()).or_default() += 1;
            }
        }
        changes += 1;
        if told.elapsed() > Duration::from_secs(10) {
            told = std::time::Instant::now();
            tracing::info!("change {seq} of {newest}");
        }
        Ok(())
    })?;
    tracing::info!("{changes} changes came from the log");
    if !unknown.is_empty() {
        tracing::warn!("events that no part of this version knows were left out: {unknown:?}");
    }
    Ok(())
}

/// `false`: nothing takes events of this type.
fn apply(
    start: &Start,
    state: &ProjectionState,
    own: &[&dyn Projection],
    event: &DurableEvent,
    in_snapshot: bool,
) -> Result<bool> {
    // The rows of a module are made from its events at every new version of it.
    if let Some(module) = start.modules.iter().find(|module| module.event_types.contains(&&*event.event_type)) {
        return domain_modules::keep_event(state, module.id, event).map(|()| true);
    }
    let Some(handler) = start.handlers.get(&event.event_type) else { return Ok(false) };
    if !in_snapshot {
        return handler.apply(event, state).map(|()| true);
    }
    if event.event_type == user_deletion::UserDeletionProjection.event_type() {
        let user_id = user_deletion::decode_payload(&event.payload)?.user_id;
        channel_members::remove_user(state, user_id, event.commit_seq)?;
    } else if own.iter().any(|projection| projection.event_types().contains(&&*event.event_type)) {
        handler.apply(event, state)?;
    }
    Ok(true)
}

/// Names the change, but not what is in it.
fn describe(error: WabiError, event: &DurableEvent) -> WabiError {
    match error {
        // A full or failing disk says nothing about the change.
        WabiError::Database { .. } | WabiError::Io(_) => error,
        other => WabiError::Corrupt {
            location: format!("change {} ({})", event.commit_seq, event.event_type),
            detail: other.to_string(),
        },
    }
}

/// Since version 2 an account has one vote on a post. Before, every press of the
/// button counted.
const FORUM_VERSION: u32 = 2;

/// Count the votes of the forum again, from the log, one for each account. When
/// that is not possible, or anything but the votes would change, the posts stay
/// as they are, with a warning: votes are no reason not to start.
fn count_votes_again(state: &ProjectionState, log: &mut Log) -> Result<()> {
    const TABLES: [&str; 2] = ["forum_posts", "forum_votes"];
    if state.index_len(TABLES[0])? == 0 {
        return Ok(());
    }
    let incomplete = log.incomplete.clone();
    let counted = ProjectionState::new();
    let kinds = forum::ForumProjection.event_types();
    let read = log.each_commit(|_, events| {
        events
            .iter()
            .filter(|event| kinds.contains(&&*event.event_type))
            .try_for_each(|event| forum::ForumProjection.apply(event, &counted))
    });
    let why_not = match (incomplete, read) {
        (Some(missing), _) => Some(missing),
        (None, Ok(())) => votes_alone_differ(state, &counted)?.err(),
        (None, Err(error)) => Some(error.to_string()),
    };
    if let Some(why) = why_not {
        tracing::warn!(
            "votes in the forum stay as an older version counted them, every press of the button as one: {why}"
        );
        return Ok(());
    }
    for table in TABLES {
        state.clear_table(table)?;
        let mut error = None;
        counted.for_each(table, |key, value| {
            if error.is_none() {
                error = state.insert(table, key, value).err();
            }
        })?;
        error.map_or(Ok(()), Err)?;
    }
    tracing::info!("the votes in the forum were counted again, one for each account");
    Ok(())
}

/// `Ok(Err(why))`: the posts from the log are not the saved ones. A saved post
/// with votes that has none in the log is a difference too: then votes are
/// missing there.
fn votes_alone_differ(saved: &ProjectionState, counted: &ProjectionState) -> Result<std::result::Result<(), String>> {
    let (mut found, mut why) = (0, None);
    let mut failed = None;
    saved.for_each("forum_posts", |key, value| {
        if why.is_some() || failed.is_some() {
            return;
        }
        let there = match counted.get("forum_posts", key) {
            Ok(there) => there.map(|value| forum::decode_record(&value)),
            Err(error) => return failed = Some(error),
        };
        let (Ok(before), Some(Ok(now))) = (forum::decode_record(value), there) else {
            return why = Some("a post is not in the log, or cannot be read".to_owned());
        };
        found += 1;
        let voted = |post: &forum::ForumPostRecord| post.votes_up + post.votes_down > 0;
        if voted(&before) && !voted(&now) {
            why = Some(format!("the votes on {} are not in the log", before.post_id));
        } else if (forum::ForumPostRecord { votes_up: before.votes_up, votes_down: before.votes_down, ..now }) != before {
            why = Some(format!("{} is another one in the log", before.post_id));
        }
    })?;
    if let Some(error) = failed {
        return Err(error);
    }
    if why.is_none() && found != counted.index_len("forum_posts")? {
        why = Some("the log holds posts that were not saved".into());
    }
    Ok(why.map_or(Ok(()), Err))
}
