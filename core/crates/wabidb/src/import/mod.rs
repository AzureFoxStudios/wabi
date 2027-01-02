//! Brings the data of older versions into the database.
//!
//! Until January 2027 Wabi kept every change in an encrypted log (`log`).
//! Messages, channels and channel members were in a SQLite file (`read_model`)
//! beside it, and all other tables in a file that was written now and then and
//! at an ordinary end (`snapshot`). The first start on such a folder makes one
//! database of them.
//!
//! **When the log has every change, everything comes from it** ([`from_the_log_alone`]), and
//! every row of the two files has to be in the result ([`witness`]). They can lack something
//! without saying so: the older version read its log up to the first file that was missing. It
//! went on without the rest, and when somebody put that file back, only the log was whole again.
//!
//! When a part of the log is missing, or may be, what the two files hold is copied as it is, and
//! then compared with what arrived, byte by byte ([`fill`]). After an ordinary end that is
//! everything. After any other, such as a power cut, the changes that came later are read from
//! the log. Each file says which change is the last one in it. The log shows whether that is
//! true ([`look`]), and when it is not, everything comes from what there is of the log. When each
//! of the two sides has something that the other one lacks, an operator has to decide.
//!
//! **The database gets layout 1 first** ([`layout_one`]), which is as close to those files as it
//! ever was, and everything above is about that one. The last step makes it a database of today,
//! the same way as for every server that had layout 1 already ([`old_messages::bring_up`]).
//!
//! **The old files are not changed** until the new one is finished, checked and
//! on the disk. A start that is cut off, a full disk or something that cannot be
//! read leaves them as they were, and the version before starts on them again.
//! Then they go into `before-sqlite/`, and the server deletes them when it has run
//! on ten different days since ([`forget`]). It never does when something may have
//! been missing in them, or in the database.
//!
//! **Nothing goes missing without a word.** Changes that the two files do not have must be
//! in the log. When some of them are certainly not there, the move is refused, and only an
//! operator without any other copy can have it go on without them ([`ACCEPT_MISSING_CHANGES`]).
//! Then everybody has to sign in again: one of them can have been a new password. When some
//! may be missing, it goes on, and says it at every start as long as the older files are
//! there ([`Older::doubt`]).
//!
//! **And back.** Until then the version before can start on the old files again,
//! without what was written since. With it: [`back`].
//!
//! Tests: `tests`, with folders that real older versions wrote.

pub(crate) mod back;
mod folder;
pub(crate) use folder::has_a_meaning;
pub(crate) mod layout_one;
mod log;
mod look;
pub(crate) mod old_messages;
mod read_model;
mod snapshot;
#[cfg(test)]
mod tests;
mod witness;

use crate::domain_modules::{self, DomainModule};
use crate::engine::ACCEPT_MISSING_CHANGES;
use crate::error::{DatabaseFault, Result, WabiError};
use crate::fingerprint::root_key_name;
use crate::inspect;
use crate::projections::handler::{DispatchTable, DurableEvent, Projection};
use crate::projections::{
    albums, auth_revocations, channel_members, channels, forum, owner, recovery_codes, user_deletion, users,
    voice_restrictions,
};
use crate::storage::fsync::fsync_dir_sync;
use crate::store::{self, schema, sql_error, Opened, ProjectionState, MAX_COMMIT_SEQ};
use layout_one::messages;
use layout_one::rows::{self, Table};
use log::{Gap, KeyFits, Log, Streams};
use read_model::Found;
use rusqlite::Connection;
use std::collections::{BTreeSet, HashMap};
use std::ops::RangeInclusive;
use std::path::{Path, PathBuf};
use std::time::Duration;
use witness::Witness;

/// Where the files of the older version go.
pub(crate) const KEPT: &str = "before-sqlite";
/// The database while it is being filled.
const UNFINISHED: &str = "wabi.sqlite3.new";
/// Rows of `about`: when the data came over (microseconds since 1970), the last
/// change in the log it came from, why something may be missing, that the older
/// files are out of the way, and the days on which the server ran since.
const IMPORTED_AT: &str = "imported_at";
const IMPORTED_LOG: &str = "imported_log";
const DOUBT: &str = "imported_with_doubt";
const PUT_AWAY: &str = "older_files_put_away";
const DAYS: &str = "older_files_days";
/// What else is beside the database since an update, and the days on which the server ran
/// with it.
const BESIDE: &str = "small_files_days";
/// 1 as long as everybody still has to be signed out, because changes were lost.
const SIGN_OUT: &str = "sign_everybody_out";
/// On how many different days a server runs before it deletes the older files. They
/// are a week at least, also when one of them comes from a clock that was wrong: a
/// computer without a battery for its clock begins somewhere in the past.
pub(crate) const DAYS_KEPT: usize = 10;

/// What an operator can do about older files that did not come over.
const FROM_A_BACKUP: &str = "Put the complete folder back from a backup";
/// Without an owner, and without all changes that would show that there never was one.
const ONLY_GUESTS: &str = "If only guests have ever been on it, or the very first sign-up broke off, start the older \
    version once more, sign up there, and then start this one again";
/// It only needs the changes since its saved tables.
const ASK_THE_OLDER_VERSION: &str = "Start the older version once more (Git tag before-sqlite), stop it without \
    force, and then start this one again. If that version does not start either, the data has to come back from a backup";

/// What the start knows.
pub(crate) struct Start<'a> {
    pub data_dir: &'a Path,
    pub root_key: &'a [u8; 32],
    pub accept_unmatched_root_key: bool,
    /// Changes are missing, and the operator has no other copy.
    pub accept_missing_changes: bool,
    pub modules: &'a [DomainModule],
    pub handlers: &'a DispatchTable,
}

/// Before the database is opened: make it from the files of an older version,
/// when there are any. The caller holds the folder's lock.
pub(crate) fn run(start: &Start) -> Result<()> {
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
        return Ok(());
    }
    if let Some(gone) = database_gone(data_dir) {
        return Err(gone);
    }
    if old.is_empty() {
        return Ok(());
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
    let made = make(start, &unfinished).and_then(|holds| {
        std::fs::File::options().write(true).open(&unfinished)?.sync_all()?;
        let moved_at = store::look_at_rest(&unfinished, |sql| schema::read_about::<i64>(sql, IMPORTED_AT))?;
        folder::put_log_away(data_dir, moved_at.unwrap_or(0))?;
        std::fs::rename(&unfinished, &database)?;
        Ok(holds)
    });
    let holds = match made {
        Ok(holds) => holds,
        Err(error) => {
            if let Err(error) = remove_database(&unfinished) {
                tracing::warn!("{UNFINISHED} could not be deleted: {error}");
            }
            return Err(explain(start, error));
        }
    };
    // From here on the database is the data of this server, whatever goes wrong.
    fsync_dir_sync(data_dir)?;
    put_away(data_dir, &database)?;
    tracing::warn!(
        "the data is in wabi.sqlite3 now: {holds}, in {:.1} s. The older files are in {KEPT}",
        began.elapsed().as_secs_f64()
    );
    Ok(())
}

/// The older files go into their own folder, with a note that says from which move
/// they are.
fn put_away(data_dir: &Path, database: &Path) -> Result<()> {
    let (moved_at, doubt) = store::look_at_rest(database, |sql| {
        Ok((schema::read_about::<i64>(sql, IMPORTED_AT)?, schema::read_about::<String>(sql, DOUBT)?))
    })?;
    folder::put_away(data_dir, moved_at.unwrap_or(0), doubt.as_deref())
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
             projections and move what is in {KEPT} to where it was, {} last",
            folder::MANIFEST
        )
    } else if folder::is_signed(data_dir) || its_log_is_there {
        String::new()
    } else {
        // What it says about changes is no help: it says 0 as long as the first run
        // of a server goes on.
        return data_dir.join(folder::MANIFEST).is_file().then(|| {
            refuse(
                data_dir,
                format!(
                    "a part of the folder is missing: {} is from an older version, but its folders global, streams \
                     and projections are not there. {FROM_A_BACKUP}. {}",
                    folder::MANIFEST,
                    begin_again(data_dir)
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

/// The other way out for a folder in which no change is known.
fn begin_again(data_dir: &Path) -> String {
    let left = folder::old_files(data_dir).join(", ");
    format!("If this server never got as far as a first member, delete {left} there and start again")
}

/// What became of the files of a version from before SQLite.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OlderFiles {
    /// There are none.
    None,
    /// They go when the server has run on more days.
    Later,
    /// They are deleted now.
    Deleted,
    /// Only the operator may delete them, and this is why.
    Stay(String),
}

/// The number of today's date. Different numbers are different days, whatever the
/// clock says.
pub(crate) fn today() -> i64 {
    now_micros() / 86_400_000_000
}

/// Whether there is something to forget. Costs next to nothing.
pub(crate) fn has_kept_files(data_dir: &Path) -> bool {
    folder::note(data_dir).is_some() || !folder::in_the_way(data_dir).is_empty()
}

/// `days` with this one in it.
fn with_day(days: &str, day: i64) -> String {
    let day = day.to_string();
    if days.split(' ').any(|noted| noted == day) {
        return days.to_owned();
    }
    format!("{days} {day}").trim_start().to_owned()
}

/// Note that the server ran on this day.
pub(crate) fn note_day(sql: &Connection, day: i64) -> Result<()> {
    let days = schema::read_about::<String>(sql, DAYS)?.unwrap_or_default();
    let now = with_day(&days, day);
    if now == days {
        return Ok(());
    }
    schema::write_about(sql, DAYS, now).map_err(sql_error)
}

/// Note that the server ran on this day with `things` beside the database. When they are not
/// the same as before, the days begin anew.
pub(crate) fn note_day_with(sql: &Connection, things: &str, day: i64) -> Result<()> {
    let noted = schema::read_about::<String>(sql, BESIDE)?.unwrap_or_default();
    let now = format!("{things}\n{}", with_day(days_with(&noted, things), day));
    if now == noted {
        return Ok(());
    }
    schema::write_about(sql, BESIDE, now).map_err(sql_error)
}

fn days_with<'a>(noted: &'a str, things: &str) -> &'a str {
    noted.split_once('\n').filter(|(noted, _)| *noted == things).map_or("", |(_, days)| days)
}

/// Whether those were enough days to delete them.
pub(crate) fn ran_long_enough_with(sql: &Connection, things: &str) -> Result<bool> {
    let noted = schema::read_about::<String>(sql, BESIDE)?.unwrap_or_default();
    Ok(days_with(&noted, things).split_whitespace().count() >= DAYS_KEPT)
}

/// Delete the files of the older version when the server has run on enough days
/// since the move. They may be the only other copy of the data, so first the database
/// is looked at, every page and every row of it. They stay when there is any doubt, and
/// when they are not the ones that this database was made from: somebody may have put a
/// backup there.
pub(crate) fn forget(data_dir: &Path, state: &ProjectionState) -> Result<OlderFiles> {
    if !has_kept_files(data_dir) {
        return Ok(OlderFiles::None);
    }
    let (moved_at, doubt, days) = state.read(|sql| {
        Ok((
            schema::read_about::<i64>(sql, IMPORTED_AT)?,
            schema::read_about::<String>(sql, DOUBT)?,
            schema::read_about::<String>(sql, DAYS)?,
        ))
    })?;
    if moved_at.is_none() || moved_at != folder::note(data_dir) {
        return Ok(OlderFiles::Stay(format!("{} does not say that this database was made from them", folder::NOTE)));
    }
    if let Some(doubt) = doubt {
        return Ok(OlderFiles::Stay(format!("perhaps not everything arrived from them: {doubt}")));
    }
    if days.unwrap_or_default().split_whitespace().count() < DAYS_KEPT {
        return Ok(OlderFiles::Later);
    }
    let looked = state.read(|sql| {
        store::is_sound(sql)?;
        inspect::unreadable_in(sql)
    });
    let unreadable = match looked {
        Err(WabiError::Database { fault: DatabaseFault::Damaged, detail }) => {
            return Ok(OlderFiles::Stay(format!("the database is damaged ({detail})")));
        }
        looked => looked?,
    };
    if let Some(table) = unreadable.keys().next() {
        let rows: i64 = unreadable.values().map(|(rows, _)| rows).sum();
        return Ok(OlderFiles::Stay(format!(
            "{rows} row(s) of the database cannot be read, the first ones in {table}. Perhaps they still can be there"
        )));
    }
    folder::delete_kept(data_dir, moved_at.unwrap_or(0))?;
    Ok(OlderFiles::Deleted)
}

/// The database is there, and so are files of an older version. When it was made
/// from them, a start was cut off while it put them away.
fn finish(start: &Start, database: &Path) -> Result<()> {
    let newest = Log::open(start.data_dir, start.root_key)?.newest();
    let (made_from, are_away) = store::look_at_rest(database, |sql| {
        Ok((schema::read_about::<i64>(sql, IMPORTED_LOG)?, schema::read_about::<i64>(sql, PUT_AWAY)?))
    })?;
    let not_these = match made_from {
        None => format!("The database was not made from older files. These end with change {newest}"),
        Some(made_from) if made_from != newest as i64 => {
            format!("The database was made from files that ended with change {made_from}, these end with change {newest}")
        }
        Some(_) if are_away.is_some() => "They were put here after the database was made".to_owned(),
        Some(_) => return put_away(start.data_dir, database),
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
    let start = Start {
        data_dir,
        root_key,
        accept_unmatched_root_key: false,
        accept_missing_changes: false,
        modules: &[],
        handlers: &handlers,
    };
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
        // An event takes at least three times its size in the log. For a moment the messages are
        // there in both layouts.
        let size = |folder: &str| size_of(&start.data_dir.join(folder));
        let needed = size("projections").max(size("streams") / 3) * 3 / 2 / 1_000_000 + 10;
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
        // It says itself what to do.
        WabiError::Corrupt { location, detail } if location == THEIRS => detail,
        WabiError::Corrupt { location, detail } if location.ends_with("snapshot.json") => {
            format!("{location}: {detail}. {FROM_A_BACKUP}. Only when there is none, move this file away: then \
                everything comes from the log, as far as it is there")
        }
        WabiError::Corrupt { location, detail } => format!("{location}: {detail}. {FROM_A_BACKUP}"),
        other => format!("{other}. Start again when that is repaired"),
    };
    refuse(start.data_dir, format!("the data of an older version could not be moved into the database: {why}"))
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

pub(crate) fn now_micros() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |now| i64::try_from(now.as_micros()).unwrap_or(i64::MAX))
}

/// What is wrong, and what an operator can do about it.
fn cannot(why: impl std::fmt::Display, way: &str) -> WabiError {
    WabiError::Corrupt { location: THEIRS.into(), detail: format!("{why}. {way}") }
}
const THEIRS: &str = "the older files";

/// On the screen too: the log of the server is in a file, and whoever waits in front of a
/// screen that says nothing stops the move. Then the next start begins again.
fn say_how_far(what: std::fmt::Arguments) {
    tracing::info!("{what}");
    eprintln!("Wabi: {what}");
}

// ---- What the older version left ----------------------------------------

/// What the older version wrote down about its log.
#[derive(Default)]
struct Manifest {
    /// The highest number any change has had.
    highest: u64,
    /// The first change of the log, when it was last known to be whole.
    first: Option<u64>,
    /// The log has lost what is below this change.
    incomplete_below: Option<u64>,
    /// It is there, and it does not say what every version wrote into it.
    is_damaged: bool,
}

impl Manifest {
    /// Nothing in it is needed as long as the changes themselves are there.
    fn read(data_dir: &Path) -> Self {
        let file = std::fs::read(data_dir.join(folder::MANIFEST));
        let is_there = !matches!(&file, Err(error) if error.kind() == std::io::ErrorKind::NotFound);
        let value: serde_json::Value = serde_json::from_slice(&file.unwrap_or_default()).unwrap_or_default();
        let number = |name: &str| value.get(name).and_then(serde_json::Value::as_u64);
        let highest = number("highest_commit_seq");
        Self {
            highest: highest.unwrap_or(0),
            first: number("log_head_commit"),
            incomplete_below: number("incomplete_log_below"),
            is_damaged: is_there && highest.is_none(),
        }
    }
}

/// `global/incomplete-log.json`: the log has lost the changes up to this one, and the older
/// version knew it. `Err` says why that cannot be read.
fn noted_as_lost(data_dir: &Path) -> std::result::Result<Option<u64>, String> {
    #[derive(serde::Deserialize)]
    struct Record {
        incomplete_below: u64,
    }
    let read = match std::fs::read(data_dir.join("global").join("incomplete-log.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(std::io::Error::from),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => Err(error),
    };
    read.map(|Record { incomplete_below }| Some(incomplete_below))
        .map_err(|error| format!("global/incomplete-log.json says what the log has lost, and cannot be read: {error}"))
}

/// Why something may be missing in the older files.
#[derive(Default)]
struct Doubt {
    /// Changes were there, and the saved tables do not have them.
    lost: Vec<String>,
    /// Each of these can be harmless.
    perhaps: Vec<String>,
}

impl Doubt {
    fn note(&mut self, why: String, is_lost: bool) {
        if is_lost { self.lost.push(why) } else { self.perhaps.push(why) }
    }

    /// For the operator, and it keeps the older files.
    fn told(&self) -> Option<String> {
        /// More of them say nothing new.
        const MOST: usize = 8;
        let why: Vec<&str> = self.lost.iter().chain(&self.perhaps).map(String::as_str).collect();
        if why.is_empty() {
            return None;
        }
        let more = why.len().saturating_sub(MOST);
        let more = if more > 0 { format!(", and {more} more") } else { String::new() };
        let means = if self.lost.is_empty() {
            "Either a power cut or a full disk stopped the older version before it was done, or a part of its files \
             was missing. Look whether messages are missing, or something is there again that was deleted. A backup \
             may have the rest"
        } else {
            "So changes are missing. What was deleted with one of them is there again, and roles, members of private \
             groups and passwords can be older ones: look at those first. A backup may have the missing changes"
        };
        Some(format!("{}{more}. {means}", why[..why.len().min(MOST)].join(", and ")))
    }
}

/// All of it, looked at and not changed.
struct Older {
    log: Log,
    streams: Streams,
    gaps: Vec<Gap>,
    manifest: Manifest,
    snapshot: PathBuf,
    /// What the snapshot says about itself. `None`: there is none.
    header: Option<snapshot::Header>,
    model: Found,
    /// The last change that any of this has.
    found: u64,
    /// The last number that a change has had, whatever became of it: none is given to another one.
    newest: u64,
    /// The older version knew that its log has lost the changes up to this one. Its tables
    /// had them, or it would not have gone on.
    log_lost: u64,
    /// The same, but somebody has put the missing part back since: the log names all of them.
    /// What came after the tables were saved and was in that part is not in them.
    log_was_lost: u64,
    /// Why nobody can say how many it was.
    log_lost_perhaps: Option<String>,
}

impl Older {
    fn look(start: &Start) -> Result<Self> {
        let data_dir = start.data_dir;
        let snapshot = data_dir.join("projections").join("snapshot.json");
        let header = snapshot::read_header(&snapshot)?;
        let mut log = Log::open(data_dir, start.root_key)?;
        check_root_key(start, &mut log)?;
        let mut domains = header.iter().flat_map(|header| header.domains.keys());
        if let Some(unknown) = domains.find(|id| start.modules.iter().all(|module| module.id != **id)) {
            return Err(cannot(
                format!("it holds records of the module {unknown:?}, which this build does not have"),
                "Start a build that has it",
            ));
        }
        let manifest = Manifest::read(data_dir);
        let model = read_model::look(data_dir)?;
        let streams = log.look_at_streams(data_dir);
        let noted = noted_as_lost(data_dir);
        let in_the_snapshot = header.as_ref().and_then(|header| header.incomplete_log_below);
        let known_as_lost = [noted.as_ref().ok().copied().flatten(), manifest.incomplete_below, in_the_snapshot];
        let known_as_lost = known_as_lost.into_iter().flatten().max().unwrap_or(0);
        let is_back = log.names_all_up_to(known_as_lost);
        let (log_lost, log_was_lost) = if is_back { (0, known_as_lost) } else { (known_as_lost, 0) };
        let mut older = Self {
            gaps: Vec::new(),
            found: log.newest(),
            newest: [manifest.highest, streams.highest, log_lost, log.last_left_out()].into_iter().fold(0, u64::max),
            log,
            streams,
            manifest,
            snapshot,
            header,
            model,
            log_lost,
            log_was_lost,
            log_lost_perhaps: noted.err(),
        };
        older.found = older.found.max(older.newest_saved());
        older.newest = older.newest.max(older.found);
        if older.newest > MAX_COMMIT_SEQ {
            let why = format!("a file says that the last change has the number {}, which cannot be", older.newest);
            return Err(cannot(why, FROM_A_BACKUP));
        }
        if older.found == 0 {
            return Err(older.without_a_change(data_dir));
        }
        older.gaps = older.log.gaps(&older.streams, older.found);
        Ok(older)
    }

    /// A server has changes before anybody can sign up. So this is what a copy left that broke
    /// off, or a first start that did. An empty server would belong to whoever comes first.
    fn without_a_change(&self, data_dir: &Path) -> WabiError {
        let nothing = self.newest == 0
            && !self.manifest.is_damaged
            && self.log.holes.is_empty()
            && size_of(&data_dir.join("streams")) == 0;
        let way = if nothing { format!("{FROM_A_BACKUP}. {}", begin_again(data_dir)) } else { FROM_A_BACKUP.to_owned() };
        cannot(
            "a part of the folder is missing: neither the index of the log (global) nor the saved tables \
             (projections) have a change in them",
            &way,
        )
    }

    /// The last change that the snapshot has; 0 without one.
    fn in_the_snapshot(&self) -> u64 {
        self.header.as_ref().map_or(0, |header| header.watermark)
    }

    /// The last change that any of the saved tables has.
    fn newest_saved(&self) -> u64 {
        let in_the_model = match &self.model {
            Found::Nothing => 0,
            Found::Usable { newest, .. } | Found::Unusable { newest, .. } => *newest,
        };
        self.in_the_snapshot().max(in_the_model)
    }

    /// Whether the log has every change, as far as anybody can see.
    fn log_is_whole(&self) -> bool {
        self.log.names_all_up_to(self.found) && self.log.last_left_out() == 0 && self.doubt(0).told().is_none()
    }

    /// Whether it says anything to compare the log with the saved tables. Not when something is
    /// missing for certain: then they differ, and nobody has to be told twice.
    fn can_be_compared(&self) -> bool {
        self.log.first() == Some(1) && self.log.last_left_out() == 0 && self.doubt(0).lost.is_empty()
    }

    /// Whether nobody ever owned this server. Whoever signs up first does, so one that only guests
    /// have been on is like that. With anybody else on it the log has to have every number: the
    /// change that is not there can have been the one that named the owner.
    fn nobody_ever_owned_it(&self, new: &ProjectionState, doubt: &Doubt) -> Result<bool> {
        let has_all = self.log.last_left_out() == 0 && doubt.told().is_none();
        Ok(has_all && (self.log.names_every_number() || only_had_guests(new)?))
    }

    /// What is missing in the log counts only when it is newer than the saved tables, which
    /// have everything up to this change, also what the log has lost since.
    fn doubt(&self, whole_up_to: u64) -> Doubt {
        let Self { log, log_lost, .. } = self;
        let (mut doubt, ends, newest_saved) = (Doubt::default(), log.newest(), self.newest_saved());
        if let Some(why) = &self.log_lost_perhaps {
            doubt.note(why.clone(), ends.max(newest_saved) > whole_up_to);
        }
        for hole in &log.holes {
            doubt.note(
                format!("a part of the index of the log is missing ({})", hole.what),
                log.lacks_some_after(whole_up_to, hole),
            );
        }
        if let Some(file) = log.empty_file_after(whole_up_to) {
            doubt.note(format!("there is no change in {file}, a file of the index of the log"), false);
        }
        if let Some((changes, first, last)) = in_all(self.gaps.iter().filter(|gap| !gap.is_settled(whole_up_to))) {
            doubt.note(
                format!("the index of the log does not name {changes} change(s) from {first} to {last}"),
                self.gaps.iter().any(|gap| gap.is_loss() && gap.last > whole_up_to),
            );
        }
        if let (Some(known), Some(first)) = (self.manifest.first, log.first()) {
            if first > known && first > log_lost + 1 {
                doubt.note(
                    format!("the log began with change {known}, and now begins with change {first}"),
                    first > whole_up_to + 1,
                );
            }
        }
        if *log_lost > whole_up_to {
            doubt.note(format!("the changes up to {log_lost} are missing in the log"), true);
        } else if ends < newest_saved && *log_lost < newest_saved {
            // A change is in the log before it is in a table. When the log ends earlier, it is
            // not the whole one, and nobody knows what came after the tables were saved.
            let without_any = if ends == 0 {
                " (which is right for files from --write-older-files that no older version was started on)"
            } else {
                ""
            };
            doubt.note(
                format!(
                    "the log ends with change {ends}, and the tables were saved with change {newest_saved}{without_any}"
                ),
                newest_saved > whole_up_to,
            );
        }
        let (found, numbers_given) = (ends.max(newest_saved), self.manifest.highest);
        if numbers_given > found.max(self.streams.highest) {
            doubt.note(format!("they end with change {found}, but numbers up to {numbers_given} were given"), false);
        }
        if let Some(what) = &self.streams.unreadable {
            doubt.note(format!("not all of them can be read ({what})"), false);
        }
        doubt
    }
}

/// How many changes are in these gaps, and the first and the last one. `None`: there is no gap.
fn in_all<'a>(gaps: impl Iterator<Item = &'a Gap>) -> Option<(u64, u64, u64)> {
    gaps.fold(None, |all, gap| {
        let (changes, first) = all.map_or((0, gap.first), |(changes, first, _)| (changes, first));
        Some((changes + gap.changes, first, gap.last))
    })
}

/// The last way, for an operator who has no other copy.
fn without_it() -> String {
    format!(
        "start once with {ACCEPT_MISSING_CHANGES}=yes: what can be read comes over, and everybody has to sign in \
         again. What was deleted or changed in the missing part is then as it was before. More: \
         docs/deployment/BACKUP_AND_RECOVERY.md, \"A setting for one start\""
    )
}

/// Changes are certainly missing, and nobody has said yet to go on without them.
fn incomplete(what: &str) -> WabiError {
    // The older version reads the files of the index up to the first number that is
    // missing. It starts, and everything after that is gone there.
    let way = format!(
        "{FROM_A_BACKUP}, or from the original. Do not go back to the older version with this one: it can leave \
         out messages without a word. When there is no other copy, or when that one says the same, {}",
        without_it()
    );
    cannot(what, &way)
}

// ---- Filling the new database -------------------------------------------

/// What became of a new database.
enum Filled {
    /// It is done, and this is what the operator reads about it.
    Done(String),
    /// Once more, without the saved tables.
    WithoutThem(Mistrust),
}

/// The saved tables do not have what they say.
struct Mistrust {
    why: String,
    /// The log does not have everything either.
    is_lost: bool,
}

/// What the log says about the saved tables.
#[derive(Default)]
struct Compared {
    /// What the operator has to know about it.
    told: Vec<String>,
    /// They have something that no change in the log made. So the log is not whole.
    only_saved: Option<String>,
}

/// Fill a new database and check it. Returns what is in it, for the operator.
fn make(start: &Start, unfinished: &Path) -> Result<String> {
    let mut older = Older::look(start)?;
    let compared = match from_the_log_alone(start, unfinished, &mut older)? {
        Ok(holds) => return Ok(holds),
        Err(compared) => compared,
    };
    let mut mistrust = None;
    loop {
        remove_database(unfinished)?;
        match fill(start, unfinished, &mut older, &compared, mistrust.as_ref())? {
            Filled::Done(holds) => return Ok(holds),
            Filled::WithoutThem(why) => mistrust = Some(why),
        }
    }
}

/// Everything from the log, when it has every change, and the saved tables have to agree. They
/// are asked too when it may lack some. `Err`: they are needed.
fn from_the_log_alone(
    start: &Start,
    unfinished: &Path,
    older: &mut Older,
) -> Result<std::result::Result<String, Compared>> {
    let (is_whole, mut compared) = (older.log_is_whole(), Compared::default());
    // The two files can be from two different moments, and each is asked when the new tables
    // are at the same one.
    let tables = older.header.as_ref().map(|header| header.watermark);
    let messages = if let Found::Usable { newest: newest @ 1.., .. } = older.model { Some(newest) } else { None };
    let moments = tables.into_iter().chain(messages);
    let moments: BTreeSet<u64> = moments.chain(is_whole.then_some(u64::MAX)).collect();
    if !is_whole && (moments.is_empty() || !older.can_be_compared()) {
        return Ok(Err(compared));
    }
    let new = layout_one::make(unfinished, false)?;
    new.writer.note_removed()?;
    let (mut witness, mut next) = (Witness::default(), 1);
    for until in moments {
        let read = new.change(older.newest, |state| {
            from_the_log(start, state, &mut older.log, NOTHING, next..=until, false, false).map(drop)
        });
        match read {
            // The saved tables may have what nobody can read here. Nobody can tell either
            // whether they lack something, and most have no reason to.
            Err(WabiError::Corrupt { location, detail }) => {
                if older.log_was_lost > 0 {
                    compared.told.push(format!(
                        "the older version ran for a while without a part of its log, which is back now, but cannot \
                         be compared with the saved tables (projections): {location}: {detail}"
                    ));
                }
                return Ok(Err(compared));
            }
            read => read?,
        }
        if let Some(header) = older.header.as_ref().filter(|header| header.watermark == until) {
            witness.ask_tables(&new.writer, &older.snapshot, header)?;
        }
        if messages == Some(until) {
            witness.ask_messages(&new.writer, start.data_dir)?;
        }
        next = until.saturating_add(1);
    }
    compared.only_saved = witness.unknown.told("of the saved tables (projections) are not from any change in the log");
    let other = witness.other.told("of the saved tables (projections) say something else than the log");
    let not_saved = witness.not_saved.told("from the log are not in the saved tables (projections)");
    if !is_whole || compared.only_saved.is_some() {
        compared.told.extend(compared.only_saved.iter().cloned().chain(other).chain(not_saved));
        return Ok(Err(compared));
    }
    let mut doubt = Doubt::default();
    if let Some(other) = other {
        doubt.note(format!("{other}, and were not used"), false);
    }
    // A change that failed leaves no difference.
    if let Some(not_saved) = not_saved.filter(|_| older.log.skips_a_number_up_to(older.newest_saved())) {
        doubt.note(format!("{not_saved}, and the log does not name every change"), false);
    }
    tracing::info!("the log has every change, so everything came from it");
    complete(start, &new, older, &doubt).map(Ok)
}

/// With the saved tables, as far as they can be believed, and what came after them from the log.
fn fill(
    start: &Start,
    unfinished: &Path,
    older: &mut Older,
    compared: &Compared,
    mistrust: Option<&Mistrust>,
) -> Result<Filled> {
    let data_dir = start.data_dir;
    let header = older.header.clone().filter(|_| mistrust.is_none());
    // The saved messages, channels and members can be newer than the other tables.
    let there = match (&older.model, mistrust) {
        (_, Some(_)) => NOTHING,
        (Found::Usable { newest, .. }, None) => There { tables: older.in_the_snapshot(), own: *newest },
        (_, None) => There { tables: older.in_the_snapshot(), own: 0 },
    };
    // What a module did is in the log alone.
    let whole_up_to = if start.modules.is_empty() { there.tables.min(there.own) } else { 0 };
    let mut doubt = older.doubt(whole_up_to);
    for why in &compared.told {
        doubt.note(why.clone(), false);
    }
    if let Some(Mistrust { why, is_lost }) = mistrust {
        doubt.note(why.clone(), *is_lost);
    }
    if let Found::Unusable { why, .. } = &older.model {
        tracing::warn!("the older file with the messages cannot be used ({why}); they come from the log");
        if let Some(lost) = doubt.lost.first_mut() {
            *lost += &format!(". Some of it may be in projections/read-model.sqlite3, which cannot be used ({why})");
        }
    }
    if let Some((changes, first, last)) = in_all(older.gaps.iter().filter(|gap| gap.is_settled(whole_up_to))) {
        tracing::info!(
            "the index of the log does not name {changes} change(s) from {first} to {last}. Most likely they failed, or \
             the power went before they were saved. The older version went on without them, and so does this one"
        );
    }
    if let Some(why) = doubt.told() {
        tracing::warn!("perhaps the older files do not hold everything: {why}");
    }
    if let Some(lost) = doubt.lost.first().filter(|_| !start.accept_missing_changes) {
        return Err(incomplete(lost));
    }

    // Only then a change is taken back.
    let new = layout_one::make(unfinished, start.accept_missing_changes)?;
    if there.own > 0 {
        new.writer.read(|sql| read_model::copy(sql, data_dir))?;
        check(new.writer.read(|sql| read_model::difference(sql, data_dir))?)?;
        if matches!(older.model, Found::Usable { keeps_replaced: true, .. }) {
            new.change(older.newest, messages::MessagesProjection::erase_what_was_replaced)?;
        }
    }
    if header.is_some() {
        new.change(older.newest, |state| copy_tables(state, &older.snapshot))?;
        check(tables_differ(&new.writer, &older.snapshot, comes_over)?)?;
    }

    let looked = look::look(&new.writer, &mut older.log, there, &older.streams, &older.gaps)?;
    if let Some((change, event_type)) = looked.perhaps {
        let what = format!("change {change} ({event_type}) is not in the saved tables (projections)");
        doubt.note(format!("{what}, and one that is missing or cannot be read may have undone it"), false);
    }
    // The older version has gone on without it. It can also be one that nobody ever got an
    // answer to, when the disk was full at several starts. So this refuses nothing.
    if let Some((change, event_type)) = looked.unnamed {
        let what = format!("change {change} ({event_type}) is in the log (streams)");
        doubt.note(format!("{what}, but neither in its index nor in the saved tables (projections)"), true);
    }
    if let Some((change, event_type)) = looked.missed {
        let what = format!("change {change} ({event_type}) is not in the saved tables (projections), although they say so");
        let lost = older.doubt(0).lost.into_iter().next();
        let Some(also) = lost.or(looked.unreadable).or(looked.log_lacks).or_else(|| compared.only_saved.clone()) else {
            let why = format!("{what}. Everything came from the log");
            return Ok(Filled::WithoutThem(Mistrust { why, is_lost: false }));
        };
        let what = format!("{what}. The log does not have everything either: {also}");
        if !start.accept_missing_changes {
            return Err(incomplete(&what));
        }
        if looked.messages >= new.writer.read(|sql| rows::count(sql, Table::Messages))? {
            let why = format!("{what}. Everything came from the log, which has at least as many messages");
            return Ok(Filled::WithoutThem(Mistrust { why, is_lost: true }));
        }
        doubt.note(format!("{what}. They were used as they are, because they have more messages"), true);
    }

    if older.found > whole_up_to {
        let (mut left_out, leave_out) = (None, start.accept_missing_changes);
        let read = new.change(older.newest, |state| {
            let (log, later, some_are_lost) = (&mut older.log, whole_up_to + 1..=u64::MAX, !doubt.lost.is_empty());
            left_out = from_the_log(start, state, log, there, later, leave_out, some_are_lost)?;
            Ok(())
        });
        read.map_err(|error| match error {
            WabiError::Corrupt { location, detail } => {
                let mut what = format!("{location}: {detail}");
                if let Some(unread) = &older.streams.unreadable {
                    what += &format!(". Not all of the older files can be read ({unread})");
                }
                // The older version goes by the same files. It would start, and leave changes out.
                if mistrust.is_some() || !older.log.holes.is_empty() {
                    return incomplete(&what);
                }
                cannot(what, &format!("{ASK_THE_OLDER_VERSION}. Only when there is none, {}", without_it()))
            }
            other => other,
        })?;
        if let Some(LeftOut { first, last, changes }) = left_out {
            let why = "cannot be read, or do not fit without the missing ones, and were left out";
            doubt.lost.insert(0, format!("{changes} change(s) from {first} to {last} {why}"));
        }
    }

    new.change(older.newest, |state| {
        albums::AlbumProjection::rebuild_id_index(state)?;
        if header.is_some_and(|header| header.forum_version != Some(FORUM_VERSION)) {
            count_votes_again(state, &mut older.log, doubt.told().as_deref())?;
        }
        Ok(())
    })?;
    complete(start, &new, older, &doubt).map(Filled::Done)
}

/// What the new database says about itself, and a last look at it. Returns what is in it.
fn complete(start: &Start, new: &Opened, older: &Older, doubt: &Doubt) -> Result<String> {
    if !older.nobody_ever_owned_it(&new.writer, doubt)? {
        if let Some(why) = without_an_owner(&new.writer)? {
            let way = format!("{FROM_A_BACKUP}. {ONLY_GUESTS}. {}", begin_again(start.data_dir));
            return Err(cannot(why, &way));
        }
    }
    new.change(older.newest, |state| {
        state.write(|sql| {
            if let Some(time) = older.log.latest_time() {
                schema::write_about(sql, schema::LATEST_TIME, time).map_err(sql_error)?;
            }
            if let Some(doubt) = doubt.told() {
                schema::write_about(sql, DOUBT, doubt).map_err(sql_error)?;
            }
            if !doubt.lost.is_empty() {
                schema::write_about(sql, SIGN_OUT, 1).map_err(sql_error)?;
            }
            // With the key here, no start can open this with another one, also when
            // this one is cut off.
            schema::write_about(sql, schema::ROOT_KEY_NAME, root_key_name(start.root_key))
                .and_then(|()| schema::write_about(sql, IMPORTED_AT, now_micros()))
                .and_then(|()| schema::write_about(sql, IMPORTED_LOG, older.log.newest() as i64))
                .map_err(sql_error)
        })
    })?;
    let count = |table| new.writer.read(|sql| rows::count(sql, table));
    let (messages, rooms) = (count(Table::Messages)?, count(Table::Channels)?);
    let holds = format!("{messages} messages, {rooms} rooms, {} accounts", new.writer.index_len("users")?);
    old_messages::bring_up(new)?;
    new.writer.read(store::is_sound)?;
    Ok(holds)
}

/// Why nobody could run this server: the next person to sign up would own it, or the owner
/// cannot sign in.
fn without_an_owner(state: &ProjectionState) -> Result<Option<&'static str>> {
    Ok(match owner::OwnerProjection::get_owner(state)? {
        None => Some("nobody owns this server in what is there. The next person to sign up would own it"),
        Some(owner) if state.get("users", &users::encode_key(owner))?.is_none() => {
            Some("the account of the owner is not in what is there, so nobody could run this server")
        }
        Some(_) => None,
    })
}

/// Whether nobody owns this server and nobody in it has a password, which is what guests are
/// like. Until December 2026 every server also made one account for itself.
fn only_had_guests(state: &ProjectionState) -> Result<bool> {
    let mut somebody = owner::OwnerProjection::get_owner(state)?.is_some();
    state.for_each("users", |_, row| {
        let is_a_guest = |user: users::UserRecord| {
            user.password_hash.is_empty() || user.username == users::SERVICE_BOT_NAME
        };
        somebody |= !users::decode_record(row).is_ok_and(is_a_guest);
    })?;
    Ok(!somebody)
}

/// Whether changes were lost in the move, and nobody has been signed out for it yet. One of
/// them can have been a new password, or have ended a sign-in.
pub(crate) fn must_sign_out(state: &ProjectionState) -> Result<bool> {
    Ok(state.read(|sql| schema::read_about::<i64>(sql, SIGN_OUT))? == Some(1))
}

pub(crate) fn note_sign_out(sql: &Connection) -> Result<()> {
    schema::write_about(sql, SIGN_OUT, 0).map_err(sql_error)
}

fn check(difference: Option<String>) -> Result<()> {
    match difference {
        Some(difference) => Err(cannot(
            format!("what arrived is not what was there: {difference}"),
            "Start again. If it says the same, the older version still runs on this folder",
        )),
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
            return Err(cannot("it holds mutes from a version that did not know them yet", ASK_THE_OLDER_VERSION));
        }
        if comes_over(table) { state.insert(table, key, value) } else { Ok(()) }
    })
}

/// How the tables that `wanted` picks differ from the ones in the snapshot. `None`:
/// every row is there, is the same to the last byte, and there is no other.
fn tables_differ(state: &ProjectionState, snapshot: &Path, wanted: fn(&str) -> bool) -> Result<Option<String>> {
    let (mut rows, mut other) = (HashMap::<String, usize>::new(), None);
    snapshot::each_row(snapshot, |table, key, value| {
        if wanted(table) {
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
    for table in state.table_names().into_iter().filter(|table| wanted(table)) {
        let (before, now) = (rows.remove(&*table).unwrap_or(0), state.index_len(&table)?);
        if before != now {
            return Ok(Some(format!("{table} had {before} rows and has {now}")));
        }
    }
    Ok(rows.into_keys().next().map(|table| format!("the table {table} is missing")))
}

/// What is in the new database before the log is read.
#[derive(Clone, Copy)]
struct There {
    /// The tables have everything up to this change.
    tables: u64,
    /// Messages, channels and channel members have everything up to this one.
    own: u64,
}
const NOTHING: There = There { tables: 0, own: 0 };

/// The changes that did not come over, and how many they are.
struct LeftOut {
    first: u64,
    last: u64,
    changes: u64,
}

/// Bring these changes into the tables. Returns what was left out: with `leave_out`, which an
/// operator has to ask for, every change that cannot be read, or does not fit without another
/// one. `some_are_lost`: it is certain that earlier ones are missing.
fn from_the_log(
    start: &Start,
    state: &ProjectionState,
    log: &mut Log,
    there: There,
    numbers: RangeInclusive<u64>,
    leave_out: bool,
    some_are_lost: bool,
) -> Result<Option<LeftOut>> {
    domain_modules::prepare(state, start.modules)?;
    let mut unknown = HashMap::<String, u64>::new();
    let (mut told, mut changes) = (std::time::Instant::now(), 0u64);
    let (newest, mut left_out) = (log.newest(), None::<LeftOut>);
    log.each_commit(numbers, |seq, events| {
        let one = leave_out.then(|| state.begin_one()).transpose()?;
        let some_are_lost = leave_out && (some_are_lost || left_out.is_some());
        let applied = events.and_then(|events| {
            events.iter().try_for_each(|event| {
                if !apply(start, state, event, there, some_are_lost).map_err(|error| describe(error, event))? {
                    *unknown.entry(event.event_type.clone()).or_default() += 1;
                }
                Ok(())
            })
        });
        match (applied, one) {
            (Ok(()), Some(_)) => {
                state.keep()?;
            }
            (Err(WabiError::Corrupt { location, detail }), Some(one)) => {
                state.undo(one)?;
                tracing::warn!("left out: {location}: {detail}");
                let all = left_out.get_or_insert(LeftOut { first: seq, last: seq, changes: 0 });
                (all.last, all.changes) = (seq, all.changes + 1);
            }
            (applied, _) => applied?,
        }
        changes += 1;
        if told.elapsed() > Duration::from_secs(10) {
            told = std::time::Instant::now();
            say_how_far(format_args!("read change {seq} of {newest}"));
        }
        Ok(())
    })?;
    if changes > 0 {
        tracing::info!("{changes} changes came from the log, up to {newest}");
    }
    if !unknown.is_empty() {
        tracing::warn!("events that no part of this version knows were left out: {unknown:?}");
    }
    Ok(left_out)
}

/// Whether its events change the messages, the rooms or the lists of members, which the older
/// version kept in a file of their own.
fn is_own(event_type: &str) -> bool {
    const OWN: [&dyn Projection; 3] =
        [&messages::MessagesProjection, &channels::ChannelProjection, &channel_members::ChannelMembersProjection];
    OWN.iter().any(|projection| projection.event_types().contains(&event_type))
}

/// `false`: nothing takes events of this type.
fn apply(
    start: &Start,
    state: &ProjectionState,
    event: &DurableEvent,
    there: There,
    some_are_lost: bool,
) -> Result<bool> {
    let (in_tables, in_own) = (event.commit_seq <= there.tables, event.commit_seq <= there.own);
    // The rows of a module are made from its events at every new version of it.
    if let Some(module) = start.modules.iter().find(|module| module.event_types.contains(&&*event.event_type)) {
        return domain_modules::keep_event(state, module.id, event).map(|()| true);
    }
    // The handler of today knows messages only as layout 2 has them.
    let of_layout_one: &dyn Projection = &messages::MessagesProjection;
    let handler = match start.handlers.get(&event.event_type) {
        _ if of_layout_one.event_types().contains(&&*event.event_type) => of_layout_one,
        Some(handler) => &**handler,
        None => return Ok(false),
    };
    if event.event_type == user_deletion::UserDeletionProjection.event_type() {
        // The one change that is in both.
        let user_id = user_deletion::decode_payload(&event.payload)?.user_id;
        if !in_tables {
            user_deletion::remove_account(state, user_id)?;
        }
        if !in_own {
            channel_members::remove_user(state, user_id, event.commit_seq)?;
        }
        return Ok(true);
    }
    if if is_own(&event.event_type) { !in_own } else { !in_tables } {
        if some_are_lost {
            go_on_without(state, event)?;
        }
        handler.apply(event, state)?;
    }
    Ok(true)
}

/// Some changes before this one are lost, and what it does builds on them.
fn go_on_without(state: &ProjectionState, event: &DurableEvent) -> Result<()> {
    let what = match &*event.event_type {
        // The first change of each of these two lists marks it as ready. Without the mark
        // every later one is refused, and with it every new password and every new owner.
        auth_revocations::EVENT if !auth_revocations::decode(&event.payload)?.migration => {
            return auth_revocations::mark_as_ready(state);
        }
        recovery_codes::EVENT if !recovery_codes::decode(&event.payload)?.migration => {
            auth_revocations::mark_as_ready(state)?;
            return recovery_codes::mark_as_ready(state);
        }
        // These change a few fields, and would make a whole row of them when there is none.
        "user_updated" => {
            let user_id = users::decode_record(&event.payload)?.user_id;
            if state.get("users", &users::encode_key(user_id))?.is_some() { return Ok(()) }
            "the account"
        }
        "channel_updated" | "update_settings" | "update" => {
            let (channel_id, _) = channels::ChannelProjection::update(event)?;
            let is_there = channels::ChannelProjection::stored_record(state, &channel_id)?.is_some();
            if is_there || channel_id.is_empty() { return Ok(()) }
            "the room"
        }
        _ => return Ok(()),
    };
    Err(WabiError::NotFound { what: format!("{what} that it changes") })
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
fn count_votes_again(state: &ProjectionState, log: &mut Log, doubt: Option<&str>) -> Result<()> {
    const TABLES: [&str; 2] = ["forum_posts", "forum_votes"];
    if state.index_len(TABLES[0])? == 0 {
        return Ok(());
    }
    let counted = ProjectionState::new();
    let kinds = forum::ForumProjection.event_types();
    let read = log.each_commit(0..=u64::MAX, |_, events| {
        events?
            .iter()
            .filter(|event| kinds.contains(&&*event.event_type))
            .try_for_each(|event| forum::ForumProjection.apply(event, &counted))
    });
    let why_not = match (doubt, read) {
        (Some(doubt), _) => Some(doubt.to_owned()),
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
