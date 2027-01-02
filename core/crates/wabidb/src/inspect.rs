//! Looking at a data folder, or at a copy of the database, from outside.
//!
//! `contents`, `problems` and `copy` also work while a server runs on the folder;
//! `wabidb-cli` shows them to an operator. The rest is for a folder at rest and
//! for backups. All of it only reads.

use crate::error::{Result, WabiError};
use crate::import;
use crate::projections::messages;
use crate::projections::records::record_of;
use crate::store::{self, messages as rows_of_messages, rows, schema, sql_error, ProjectionContentFingerprint, ProjectionState};
use rusqlite::Connection;
use std::collections::BTreeMap;
use std::path::Path;

/// What is in a table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Table {
    pub name: String,
    pub rows: u64,
    /// What it takes in the file, with its indexes.
    pub bytes: u64,
}

/// What a database holds.
#[derive(Clone, Debug)]
pub struct Contents {
    /// The number of the last change.
    pub newest_change: u64,
    /// The largest first.
    pub tables: Vec<Table>,
}

pub fn contents(data_dir: &Path) -> Result<Contents> {
    look(data_dir, |sql| {
        let names: Vec<String> = sql
            .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            .and_then(|mut query| query.query_map([], |row| row.get(0))?.collect())
            .map_err(sql_error)?;
        let mut tables = Vec::with_capacity(names.len());
        for name in names {
            let number = |query: &str, value: &[&dyn rusqlite::ToSql]| -> Result<u64> {
                sql.query_row(query, value, |row| row.get::<_, i64>(0)).map(|number| number as u64).map_err(sql_error)
            };
            let quoted = name.replace('"', "\"\"");
            tables.push(Table {
                rows: number(&format!("SELECT count(*) FROM \"{quoted}\""), &[])?,
                bytes: number(
                    "SELECT coalesce(sum(pgsize), 0) FROM dbstat WHERE aggregate = TRUE \
                     AND name IN (SELECT name FROM sqlite_schema WHERE tbl_name = ?1)",
                    &[&name],
                )?,
                name,
            });
        }
        tables.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
        Ok(Contents { newest_change: schema::read_seq(sql)?, tables })
    })
}

/// What rooms that were deleted by an older version left behind, because it took only the
/// room off the list.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LeftBehind {
    pub rooms: u64,
    pub messages: u64,
}

/// Counts the messages that nobody can reach any more. Those of a room that is being
/// erased right now are among them.
pub fn left_behind(data_dir: &Path) -> Result<LeftBehind> {
    look(data_dir, |sql| {
        let mut left = LeftBehind::default();
        for (room, span) in rows_of_messages::rooms(sql)? {
            if rows::get(sql, rows::Table::Channels, room.as_bytes())?.is_none() {
                let messages = rows_of_messages::count(sql, span)?;
                left.rooms += u64::from(messages > 0);
                left.messages += messages;
            }
        }
        Ok(left)
    })
}

/// What is wrong with the database: every page and every index is looked at, and
/// what a start needs to know. Nothing in the list: it is sound.
pub fn problems(data_dir: &Path) -> Result<Vec<String>> {
    look(data_dir, wrong_in)
}

/// [`problems`] of a database that no server uses. It is not changed.
pub fn problems_at_rest(data_dir: &Path) -> Result<Vec<String>> {
    store::look_at_rest(&there(data_dir)?, wrong_in)
}

fn wrong_in(sql: &Connection) -> Result<Vec<String>> {
    let mut found: Vec<String> = sql
        .prepare("PRAGMA integrity_check")
        .and_then(|mut query| query.query_map([], |row| row.get(0))?.collect())
        .map_err(sql_error)?;
    found.retain(|line| line != "ok");
    if found.is_empty() {
        found.extend(schema::read_seq(sql).err().map(|error| error.to_string()));
    }
    Ok(found)
}

/// Rows that this version cannot read, a line for each table that has any. The
/// app leaves such a row out of its lists, or says that something went wrong
/// where the row decides something.
pub fn unreadable(data_dir: &Path) -> Result<Vec<String>> {
    let line = |(table, (rows, first))| format!("{table}: {rows} row(s) cannot be read. The first is {first}");
    Ok(look(data_dir, unreadable_in)?.into_iter().map(line).collect())
}

/// How many of each table, and the first of them.
pub(crate) fn unreadable_in(sql: &Connection) -> Result<BTreeMap<String, (i64, String)>> {
    let mut found = BTreeMap::new();
    let mut note = |table: &str, which: String, error: WabiError| {
        found.entry(table.to_owned()).or_insert_with(|| (0, format!("{which}: {error}"))).0 += 1;
    };
    store::each_row(sql, |table, key, value| {
        if let Some(Err(error)) = record_of(table, key, value) {
            note(table, key.escape_ascii().to_string(), error);
        }
        Ok(())
    })?;
    let cannot = |id, error| note("messages", id, error);
    if schema::layout_of(sql)? == 1 {
        import::old_messages::unreadable(sql, cannot)?;
    } else {
        messages::unreadable(sql, cannot)?;
    }
    Ok(found)
}

/// Write the database as it is at this moment to `target`, a new file. Returns
/// the number of the last change in it.
pub fn copy(data_dir: &Path, target: &Path) -> Result<u64> {
    store::copy(&there(data_dir)?, target)
}

// ---- Folders that no server uses, of this version or of an older one ------

/// Whether the folder has a database of this version. An empty file is none.
pub fn has_database(data_dir: &Path) -> bool {
    store::path_in(data_dir).metadata().is_ok_and(|found| found.is_file() && found.len() > 0)
}

/// The number of the last change.
pub fn newest_change(data_dir: &Path) -> Result<u64> {
    if !has_database(data_dir) {
        return import::newest_change(data_dir);
    }
    store::look_at_rest(&store::path_in(data_dir), schema::read_seq)
}

/// The latest time of a change, in microseconds since 1970. It goes by the last
/// thousand changes and leaves out what no clock shows, so a clock that was wrong
/// long ago says nothing. `None`: no change has a time.
pub fn latest_change_time(data_dir: &Path) -> Result<Option<i64>> {
    if !has_database(data_dir) {
        return import::latest_time(data_dir);
    }
    store::look_at_rest(&store::path_in(data_dir), |sql| schema::read_about(sql, schema::LATEST_TIME))
}

/// Whether the data belongs to this root key. `None`: there is nothing that says
/// it.
pub fn root_key_fits(data_dir: &Path, root_key: &[u8; 32]) -> Result<Option<bool>> {
    if !has_database(data_dir) {
        return if import::has_older_files(data_dir) { import::key_fits(data_dir, root_key) } else { Ok(None) };
    }
    let known: Option<String> =
        store::look_at_rest(&store::path_in(data_dir), |sql| schema::read_about(sql, schema::ROOT_KEY_NAME))?;
    Ok(known.map(|known| known == crate::fingerprint::root_key_name(root_key)))
}

/// What the next start does with the data of an older version, once, before anybody gets
/// an answer. It takes a while when there is much of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ComesFirst {
    /// Its files move into one database.
    TheMove,
    /// The messages in the database get another form.
    NewMessages,
}

/// `None` also when something is wrong with the database: the start says what.
pub fn comes_first(data_dir: &Path) -> Option<ComesFirst> {
    if !has_database(data_dir) {
        return import::has_older_files(data_dir).then_some(ComesFirst::TheMove);
    }
    let layout = store::look_at_rest(&store::path_in(data_dir), schema::layout_of).ok()?;
    (layout == 1).then_some(ComesFirst::NewMessages)
}

/// Why a start on this folder is refused before anything else is looked at: it
/// had a database, and the file is gone. `None` in every other case, also for a
/// new folder.
pub fn database_gone(data_dir: &Path) -> Option<WabiError> {
    import::database_gone(data_dir)
}

/// Make a database from the files of an older version, as the first start does,
/// but in a file somewhere else: the folder stays as it is. An error when they do
/// not hold every change.
pub fn database_from_older_files(data_dir: &Path, root_key: &[u8; 32], target: &Path) -> Result<()> {
    if import::has_older_files(data_dir) {
        return import::into(data_dir, root_key, target);
    }
    Err(WabiError::Corrupt {
        location: data_dir.display().to_string(),
        detail: "there are no files of an older version in it".into(),
    })
}

/// The way back: write what the database holds into `target`, a folder that does
/// not exist yet, as the files that the last version before SQLite starts from
/// (Git tag `before-sqlite`). Every row is compared afterwards. The data folder
/// stays as it is, and no server may run on it. `target` must not be in it: a server
/// deletes some folders there by itself. Returns the number of the last change.
pub fn older_files_from_database(data_dir: &Path, target: &Path) -> Result<u64> {
    let database = there(data_dir)?;
    let refused = |why: String| WabiError::Corrupt { location: target.display().to_string(), detail: why };
    let beside = std::path::absolute(target)?.parent().map(Path::to_owned).unwrap_or_default();
    let beside = beside.canonicalize().map_err(|error| refused(format!("there is no folder for it: {error}")))?;
    if beside.starts_with(data_dir.canonicalize()?) {
        return Err(refused(format!("choose a place outside of {}. Nothing was written", data_dir.display())));
    }
    if target.file_name().and_then(std::ffi::OsStr::to_str).is_some_and(import::has_a_meaning) {
        return Err(refused("choose another name: in the folder of the database this one means something. Nothing was written".into()));
    }
    let _nobody_else = crate::engine::process_lock::try_take(&data_dir.join(".lock"))?.ok_or(WabiError::AlreadyRunning)?;
    import::back::write(&database, target)
}

// ---- One database file, such as a copy -------------------------------------

/// The tables of a file that nobody has open for writing.
pub fn tables(file: &Path) -> Result<ProjectionState> {
    store::read_only(file)
}

/// The number for everything a file holds, after a look at every page and every
/// index of it.
pub fn fingerprint(file: &Path) -> Result<ProjectionContentFingerprint> {
    let wrong = store::at_one_moment(file, wrong_in)?;
    if let Some(first) = wrong.into_iter().next() {
        return Err(WabiError::Corrupt { location: file.display().to_string(), detail: first });
    }
    tables(file)?.content_fingerprint()
}

fn look<T>(data_dir: &Path, work: impl Fn(&Connection) -> Result<T>) -> Result<T> {
    store::at_one_moment(&there(data_dir)?, work)
}

fn there(data_dir: &Path) -> Result<std::path::PathBuf> {
    if has_database(data_dir) {
        return Ok(store::path_in(data_dir));
    }
    Err(WabiError::Corrupt {
        location: data_dir.display().to_string(),
        detail: format!("there is no {} in it", store::FILE_NAME),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projections::message_lookup::tests::record;
    use crate::projections::messages::{created, MessagesProjection};
    use crate::tests::{command, open};

    #[tokio::test]
    async fn a_running_server_can_be_looked_at_and_copied() {
        let dir = tempfile::tempdir().unwrap();
        let engine = open(dir.path()).await;
        for id in ["m-1", "m-2"] {
            engine.run_command(command(vec![created(&record("ch_a", id))])).await.unwrap();
        }
        assert_eq!(problems(dir.path()).unwrap(), Vec::<String>::new());
        let found = contents(dir.path()).unwrap();
        assert_eq!(found.newest_change, 2);
        let messages = found.tables.iter().find(|table| table.name == "messages").unwrap();
        // The table and its indexes have a page of 4,096 bytes each at least.
        assert!(messages.rows == 2 && messages.bytes >= 2 * 4096, "{messages:?}");
        assert!(found.tables.is_sorted_by_key(|table| std::cmp::Reverse(table.bytes)));

        let copies = tempfile::tempdir().unwrap();
        let target = store::path_in(copies.path());
        assert_eq!(copy(dir.path(), &target).unwrap(), 2);
        assert_eq!(contents(copies.path()).unwrap().newest_change, 2);
        copy(dir.path(), &target).expect_err("it never writes over a file");
    }

    /// Everything in a folder, with its length.
    fn listing(folder: &Path) -> Vec<(std::ffi::OsString, u64)> {
        let mut found: Vec<_> = std::fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap())
            .map(|entry| (entry.file_name(), entry.metadata().unwrap().len()))
            .collect();
        found.sort();
        found
    }

    #[tokio::test]
    async fn a_folder_at_rest_says_what_it_holds_and_stays_as_it_is() {
        let now = || std::time::UNIX_EPOCH.elapsed().unwrap().as_micros() as i64;
        let dir = tempfile::tempdir().unwrap();
        let engine = open(dir.path()).await;
        let began = now();
        for id in ["m-1", "m-2", "m-3"] {
            engine.run_command(command(vec![created(&record("ch_a", id))])).await.unwrap();
        }
        let content = engine.projection_state().content_fingerprint().unwrap();
        drop(engine);
        let before = listing(dir.path());

        assert!(has_database(dir.path()));
        assert_eq!(newest_change(dir.path()).unwrap(), 3);
        let latest = latest_change_time(dir.path()).unwrap().unwrap();
        assert!((began..=now()).contains(&latest), "{latest}");
        assert_eq!(root_key_fits(dir.path(), &crate::tests::ROOT_KEY).unwrap(), Some(true));
        assert_eq!(root_key_fits(dir.path(), &[7; 32]).unwrap(), Some(false));
        assert_eq!(problems_at_rest(dir.path()).unwrap(), Vec::<String>::new());
        assert_eq!(listing(dir.path()), before, "looking leaves no files behind");
        assert_eq!(content.watermark, 3);
        assert_eq!(fingerprint(&store::path_in(dir.path())).unwrap(), content);
    }

    #[tokio::test]
    async fn a_copy_for_a_backup_is_private_and_goes_away() {
        let dir = tempfile::tempdir().unwrap();
        let engine = std::sync::Arc::new(open(dir.path()).await);
        for id in ["m-1", "m-2"] {
            engine.run_command(command(vec![created(&record("ch_a", id))])).await.unwrap();
        }
        let copy = engine.temporary_copy().await.unwrap();
        let path = copy.path().to_owned();
        assert_eq!(copy.newest_change(), 2);
        let content = engine.projection_state().content_fingerprint().unwrap();
        assert_eq!(fingerprint(&path).unwrap(), content);
        assert_eq!(copy.content_fingerprint(), content.blake3);
        let found = tables(&path).unwrap();
        assert_eq!(found.applied_commit_seq(), 2);
        assert!(MessagesProjection::get_message(&found, "ch_a", "m-1").unwrap().is_some());
        assert_eq!(listing(path.parent().unwrap()).len(), 1, "reading a copy makes no files beside it");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        }
        drop((copy, found));
        assert!(!path.exists());

        // One that was left behind when the server was killed.
        std::fs::write(&path, b"half a copy").unwrap();
        drop(engine);
        drop(open(dir.path()).await);
        assert!(!path.exists());
    }

    /// The commands of `wabidb-cli`: on the data of a running server, and on a copy
    /// of it on a disk that can only be read.
    #[tokio::test]
    async fn looking_from_outside_leaves_nothing_behind() {
        let (dir, out) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let engine = open(dir.path()).await;
        for id in ["m-1", "m-2"] {
            let sent = created(&record("ch_a", id));
            engine.run_command(command(vec![sent])).await.unwrap();
        }
        let look = |copy: &str| {
            assert_eq!(problems(dir.path()).unwrap(), Vec::<String>::new());
            assert_eq!(unreadable(dir.path()).unwrap(), Vec::<String>::new());
            assert_eq!(contents(dir.path()).unwrap().newest_change, 2);
            assert_eq!(super::copy(dir.path(), &out.path().join(copy)).unwrap(), 2);
        };
        look("while it runs");
        drop(engine);
        let before = listing(dir.path());
        #[cfg(unix)]
        let mode = |mode| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(mode)).unwrap();
        };
        #[cfg(unix)]
        mode(0o500);
        look("afterwards");
        #[cfg(unix)]
        mode(0o700);
        assert_eq!(listing(dir.path()), before);
        assert_eq!(listing(out.path()).len(), 2);
    }

    /// What was read as if nobody used it is read again when a server came in between.
    #[tokio::test]
    async fn a_server_that_starts_meanwhile_is_noticed() {
        let dir = tempfile::tempdir().unwrap();
        drop(open(dir.path()).await);
        let path = store::path_in(dir.path());
        let looks = std::cell::Cell::new(0);
        let look = |sql: &Connection| {
            looks.set(looks.get() + 1);
            std::fs::File::create_new(store::log_of(&path)).ok();
            schema::read_seq(sql)
        };
        assert_eq!(store::at_one_moment(&path, look).unwrap(), 0);
        assert_eq!(looks.get(), 2);
    }

    /// Also one that has stopped again by then, and has taken its log away.
    #[tokio::test]
    async fn a_server_that_came_and_went_meanwhile_is_noticed() {
        let dir = tempfile::tempdir().unwrap();
        drop(open(dir.path()).await);
        let path = store::path_in(dir.path());
        let yesterday = std::time::SystemTime::now() - std::time::Duration::from_secs(86_400);
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(yesterday).unwrap();
        let looks = std::cell::Cell::new(0);
        let look = |sql: &Connection| {
            looks.set(looks.get() + 1);
            if looks.get() == 1 {
                let run = || {
                    tokio::runtime::Runtime::new().unwrap().block_on(async {
                        let sent = event("message_created", "ch_a", encode_record(&record("ch_a", "m-1")));
                        open(dir.path()).await.run_command(command(vec![sent])).await.unwrap();
                    })
                };
                std::thread::scope(|threads| threads.spawn(run).join().unwrap());
                assert!(!store::log_of(&path).exists(), "it has stopped and taken its log away");
            }
            schema::read_seq(sql)
        };
        assert_eq!(store::at_one_moment(&path, look).unwrap(), 1);
        assert_eq!(looks.get(), 2);
    }

    #[test]
    fn a_folder_without_a_database_is_named() {
        let dir = tempfile::tempdir().unwrap();
        let told = contents(dir.path()).unwrap_err().to_string();
        assert!(told.contains("there is no wabi.sqlite3 in it"), "{told}");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0, "looking makes nothing");
    }

    /// Every page is as SQLite wrote it, and no server starts on it.
    #[tokio::test]
    async fn a_database_that_does_not_know_its_last_change_is_not_sound() {
        let dir = tempfile::tempdir().unwrap();
        drop(open(dir.path()).await);
        assert_eq!(problems_at_rest(dir.path()).unwrap(), Vec::<String>::new());
        let sql = Connection::open(store::path_in(dir.path())).unwrap();
        sql.execute("DELETE FROM about WHERE name = 'seq'", []).unwrap();
        drop(sql);
        for found in [problems(dir.path()), problems_at_rest(dir.path())] {
            let found = found.unwrap();
            assert!(found.len() == 1 && found[0].contains("the number of the last change"), "{found:?}");
        }
    }

    #[tokio::test]
    async fn a_damaged_file_is_told() {
        let dir = tempfile::tempdir().unwrap();
        let engine = open(dir.path()).await;
        for id in 0..200 {
            engine.run_command(command(vec![created(&record("ch_a", &format!("m-{id}")))])).await.unwrap();
        }
        drop(engine);
        let path = store::path_in(dir.path());
        let mut bytes = std::fs::read(&path).unwrap();
        let middle = bytes.len() / 2;
        bytes[middle..middle + 4096].fill(0xa5);
        std::fs::write(&path, bytes).unwrap();
        for found in [problems(dir.path()), problems_at_rest(dir.path())] {
            assert!(found.as_ref().map_or(true, |found| !found.is_empty()), "{found:?}");
        }
    }
}
