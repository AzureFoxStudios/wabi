//! Opening the file, and what SQLite is told about it.

use crate::error::{DatabaseFault, Result, WabiError};
use rusqlite::{Connection, ErrorCode, OpenFlags};
use std::path::{Path, PathBuf};
use std::sync::Once;
use std::time::{Duration, Instant};

/// How long a statement waits for a lock of another connection. Readers never
/// need one and only one thread writes, so this is only reached when another
/// program has the file open.
const BUSY: Duration = Duration::from_secs(5);

/// Prepared statements a connection keeps. A little more than the server uses
/// all the time; each takes a few kilobytes.
const STATEMENTS: usize = 128;

/// What the writer keeps of the file in memory, in KiB. The system keeps the
/// rest: its copy of the file is shared by all connections and given back when
/// something else needs the memory.
const WRITER_CACHE_KIB: i64 = 4096;
const READER_CACHE_KIB: i64 = 1024;
/// Only while the data of an older version comes over.
const FILLING_CACHE_KIB: i64 = 64 * 1024;

/// What SQLite reports, as an error of the engine.
pub(crate) fn sql_error(error: rusqlite::Error) -> WabiError {
    let code = error.sqlite_error_code();
    // These say something about the row, everything else SQLite reports is
    // about the file or the disk. What does not come from SQLite is a row that
    // does not look as this build expects it.
    if matches!(code, None | Some(ErrorCode::ConstraintViolation | ErrorCode::TypeMismatch | ErrorCode::TooBig)) {
        return WabiError::InternalInvariantViolated { invariant: format!("database: {error}") };
    }
    let fault = match code {
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => DatabaseFault::Damaged,
        Some(ErrorCode::DiskFull) => DatabaseFault::Full,
        _ => DatabaseFault::Other,
    };
    WabiError::Database { fault, detail: error.to_string() }
}

/// Settings for all of SQLite in this process, made before its first use. Whoever opens a file
/// without the functions of this module calls it first.
pub(crate) fn prepare_sqlite() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        // Every change of a group can be taken back alone. What SQLite notes for
        // that stays in memory: written to a temporary file, as it would be from
        // 64 KiB on, deleted text could lie on the disk outside the database.
        // Safety: the option takes one int, and nothing uses SQLite yet. If
        // something does, SQLite says so and changes nothing.
        let answer = unsafe {
            rusqlite::ffi::sqlite3_config(rusqlite::ffi::SQLITE_CONFIG_STMTJRNL_SPILL, -1 as std::ffi::c_int)
        };
        debug_assert_eq!(answer, rusqlite::ffi::SQLITE_OK, "SQLite was used before its settings were made");
    });
}

/// The one connection that writes. Makes an empty file when there is none, for
/// its owner only; the content of one that is there is not changed yet.
pub(super) fn open_for_writing(path: &Path) -> Result<Connection> {
    prepare_sqlite();
    make_private(path)?;
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let sql = Connection::open_with_flags(path, flags).map_err(sql_error)?;
    prepare_writer(&sql).map_err(sql_error)?;
    Ok(sql)
}

/// For filling a new file. Nothing waits for the disk, which makes it many times faster:
/// when something goes wrong, the file is thrown away. Another database can be attached by a
/// name with options (a URI).
///
/// Without `with_undo` nothing can be taken back, and SQLite does not say so: `ROLLBACK TO`
/// answers that all is well, and leaves the rows changed.
pub(crate) fn open_to_fill(path: &Path, with_undo: bool) -> Result<Connection> {
    prepare_sqlite();
    make_new_private(path)?;
    let flags =
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_URI;
    let wanted = if with_undo { "memory" } else { "off" };
    let (sql, journal) = Connection::open_with_flags(path, flags)
        .and_then(|sql| {
            prepare_writer(&sql)?;
            let journal: String = sql.pragma_update_and_check(None, "journal_mode", wanted, |row| row.get(0))?;
            sql.pragma_update(None, "synchronous", "OFF")?;
            sql.pragma_update(None, "cache_size", -FILLING_CACHE_KIB)?;
            #[cfg(test)]
            if let Some(pages) = ROOM_FOR_PAGES.get() {
                sql.query_row(&format!("PRAGMA max_page_count = {pages}"), [], |_| Ok(()))?;
            }
            Ok((sql, journal))
        })
        .map_err(sql_error)?;
    if with_undo && journal != wanted {
        return Err(WabiError::Database {
            fault: DatabaseFault::Other,
            detail: format!("{} cannot be filled: no change in it could be taken back ({journal})", path.display()),
        });
    }
    Ok(sql)
}

#[cfg(test)]
thread_local! {
    /// How many pages a file may get while it is filled: a disk that is full at
    /// that moment.
    pub(crate) static ROOM_FOR_PAGES: std::cell::Cell<Option<u32>> = const { std::cell::Cell::new(None) };
    /// SQLite cannot keep its log there.
    pub(crate) static ON_A_NETWORK_SHARE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// There is no room to copy the log into the file.
    pub(crate) static NO_ROOM_FOR_THE_LOG: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Save changes in a log beside the file, so that reading and writing do not
/// wait for each other. The file remembers this.
pub(super) fn use_write_ahead_log(sql: &Connection, path: &Path) -> Result<()> {
    let mode: String =
        sql.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)).map_err(sql_error)?;
    #[cfg(test)]
    let mode = if ON_A_NETWORK_SHARE.get() { "delete".to_owned() } else { mode };
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(WabiError::Database {
            fault: DatabaseFault::Other,
            detail: format!(
                "{} cannot be opened with a write-ahead log. The folder must be on a disk of this \
                 computer, not on a network share",
                path.display()
            ),
        });
    }
    Ok(())
}

/// A database that is only in memory, for a single test or a comparison.
pub(super) fn open_in_memory() -> Connection {
    prepare_sqlite();
    let sql = Connection::open_in_memory().expect("SQLite opens a database in memory");
    prepare_writer(&sql).expect("SQLite takes its settings");
    sql
}

fn prepare_writer(sql: &Connection) -> rusqlite::Result<()> {
    sql.busy_timeout(BUSY)?;
    sql.set_prepared_statement_cache_capacity(STATEMENTS);
    // A change that was answered is on the disk, also after a power cut. On a Mac
    // that takes a request of its own, or it may only be in the disk's memory.
    sql.pragma_update(None, "synchronous", "FULL")?;
    sql.pragma_update(None, "fullfsync", "ON")?;
    sql.pragma_update(None, "checkpoint_fullfsync", "ON")?;
    // Freed space is overwritten with zeros: a deleted message must not stay
    // readable in the file.
    sql.pragma_update(None, "secure_delete", "ON")?;
    // The log is folded in by `upkeep`, not in the middle of somebody's change.
    sql.pragma_update(None, "wal_autocheckpoint", 0)?;
    sql.pragma_update(None, "cache_size", -WRITER_CACHE_KIB)?;
    sql.pragma_update(None, "temp_store", "MEMORY")
}

/// For one look from outside, also into the database of a running server.
pub(super) fn open_for_reading(path: &Path) -> Result<Connection> {
    prepare_sqlite();
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    Connection::open_with_flags(path, flags).and_then(prepare_reader).map_err(sql_error)
}

/// For reading from the database of a running server. It cannot change a row
/// (`query_only`), but it is opened like one that can: the last connection that
/// closes takes the write-ahead log away, and that may be this one.
pub(super) fn open_beside_the_writer(path: &Path) -> Result<Connection> {
    prepare_sqlite();
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    Connection::open_with_flags(path, flags)
        .and_then(|sql| {
            sql.pragma_update(None, "query_only", "ON")?;
            prepare_reader(sql)
        })
        .map_err(sql_error)
}

fn prepare_reader(sql: Connection) -> rusqlite::Result<Connection> {
    sql.busy_timeout(BUSY)?;
    sql.set_prepared_statement_cache_capacity(STATEMENTS);
    sql.pragma_update(None, "cache_size", -READER_CACHE_KIB)?;
    // What SQLite sorts must not go through a file in /tmp.
    sql.pragma_update(None, "temp_store", "MEMORY")?;
    Ok(sql)
}

/// Reads a file that nobody has open. Another database can be attached by a name
/// with options.
pub(super) fn open_at_rest(path: &Path) -> Result<Connection> {
    prepare_sqlite();
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_URI;
    Connection::open_with_flags(at_rest(path)?, flags).and_then(prepare_reader).map_err(sql_error)
}

/// The write-ahead log of a database: changes that are not in the file yet.
pub(crate) fn log_of(path: &Path) -> PathBuf {
    beside(path, "-wal")
}

/// The files that SQLite keeps beside a database, and reads into whatever database
/// has this name at the next start. Beside another one they do damage.
pub(crate) fn files_beside(path: &Path) -> [PathBuf; 3] {
    ["-wal", "-journal", "-shm"].map(|end| beside(path, end))
}

fn beside(path: &Path, end: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(end);
    name.into()
}

/// The name under which SQLite opens a file that nobody uses, without changing it
/// and without making files beside it. When a server was stopped by force, there
/// is a write-ahead log that has to be read; SQLite then writes its index of that
/// log (`-shm`), and nothing else.
pub(crate) fn at_rest(path: &Path) -> Result<String> {
    let has_log = std::fs::metadata(log_of(path)).is_ok_and(|log| log.len() > 0);
    // From the root on: a name of this kind says nothing about the folder the program
    // is in, and Windows would look for ./data at the top of the disk.
    let whole = std::path::absolute(path)?;
    let text = whole.to_str().ok_or_else(|| WabiError::Corrupt {
        location: path.display().to_string(),
        detail: "SQLite cannot open a file whose name is not UTF-8".into(),
    })?;
    Ok(uri_of(text, cfg!(windows)) + if has_log { "?mode=ro" } else { "?immutable=1" })
}

/// `/srv/wabi` is `file:///srv/wabi`, `C:\wabi` is `file:///C:/wabi`, and `\\nas\wabi` is
/// `file:////nas/wabi`.
fn uri_of(path: &str, windows: bool) -> String {
    use std::fmt::Write as _;
    let mut path = path.to_owned();
    if windows {
        // What `canonicalize` puts in front of every path.
        path = match (path.strip_prefix(r"\\?\UNC\"), path.strip_prefix(r"\\?\")) {
            (Some(share), _) => format!(r"\\{share}"),
            (None, Some(whole)) => whole.to_owned(),
            (None, None) => path,
        }
        .replace('\\', "/");
        if !path.starts_with('/') {
            path.insert(0, '/');
        }
    }
    let mut uri = String::from("file://");
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' | b':' => uri.push(byte as char),
            other => write!(uri, "%{other:02X}").expect("a String takes everything"),
        }
    }
    uri
}

/// A connection that folds the log into the file, and looks through its pages.
pub(super) fn open_for_upkeep(path: &Path) -> Result<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    Connection::open_with_flags(path, flags)
        .and_then(|sql| {
            sql.busy_timeout(BUSY)?;
            sql.pragma_update(None, "synchronous", "FULL")?;
            sql.pragma_update(None, "checkpoint_fullfsync", "ON")?;
            sql.pragma_update(None, "wal_autocheckpoint", 0)?;
            sql.pragma_update(None, "cache_size", 16)?;
            Ok(sql)
        })
        .map_err(sql_error)
}

/// Copy the write-ahead log into the file and empty it. Waits for readers of
/// the log at most `patience`; `false`: they are not done yet.
pub(super) fn empty_log(sql: &mut Connection, patience: Duration) -> Result<bool> {
    #[cfg(test)]
    if NO_ROOM_FOR_THE_LOG.get() {
        return Err(WabiError::Database { fault: DatabaseFault::Full, detail: "database or disk is full".into() });
    }
    // Readers are done within microseconds. SQLite's own way to wait sleeps for
    // a millisecond first.
    let until = Instant::now() + patience;
    let wait = move |_times| {
        let time_left = Instant::now() < until;
        if time_left {
            std::thread::sleep(Duration::from_micros(50));
        }
        time_left
    };
    let emptied = sql
        .busy_handler(Some(wait))
        .and_then(|()| sql.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get::<_, i64>(0)));
    sql.busy_timeout(BUSY).map_err(sql_error)?;
    match emptied {
        Ok(busy) => Ok(busy == 0),
        Err(error) if error.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) => Ok(false),
        Err(error) => Err(sql_error(error)),
    }
}

/// Copy into the file what no reader of the log needs any more. Waits for
/// nobody and holds nobody up.
pub(super) fn fold_log(sql: &Connection) -> Result<()> {
    sql.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(())).map_err(sql_error)
}

/// The file is readable and writable by its owner only. SQLite gives its `-wal`
/// and `-shm` files the same mode.
///
/// Only for a file that this process does not have open as a database yet:
/// closing it here would let go of SQLite's locks on it.
fn make_private(path: &Path) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(found) if !found.is_file() => {
            return Err(WabiError::Corrupt {
                location: path.display().to_string(),
                detail: "this is where the database belongs, and it is not a regular file".into(),
            })
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        options.mode(0o600);
        let file = options.open(path)?;
        if file.metadata()?.permissions().mode() & 0o777 != 0o600 {
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
    }
    #[cfg(not(unix))]
    drop(options.open(path)?);
    Ok(())
}

/// An empty file, readable by its owner only. It must not exist yet.
pub(crate) fn make_new_private(path: &Path) -> Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    Ok(options.open(path)?)
}

/// The same for a folder.
pub(crate) fn make_new_private_folder(path: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// Make SQLite itself report a full disk: the file may not grow, then more is
/// written than it has room for.
#[cfg(test)]
pub(crate) fn fill_disk_for_tests(sql: &Connection) -> Result<()> {
    sql.query_row("PRAGMA max_page_count = 1", [], |_| Ok(())).map_err(sql_error)?;
    let filler = vec![0u8; 4 << 20];
    super::rows::put_version(sql, b"filler", "ch_filler", "msg_filler", &filler)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_gets_the_whole_name_of_a_file_on_every_system() {
        for (windows, path, uri) in [
            (false, "/srv/wabi data/ä?#%.sqlite3", "file:///srv/wabi%20data/%C3%A4%3F%23%25.sqlite3"),
            (false, r"/srv/a\b", "file:///srv/a%5Cb"),
            (true, r"C:\wabi data\x", "file:///C:/wabi%20data/x"),
            (true, r"\\nas\wabi\x", "file:////nas/wabi/x"),
            (true, r"\\?\C:\wabi\x", "file:///C:/wabi/x"),
            (true, r"\\?\UNC\nas\wabi\x", "file:////nas/wabi/x"),
        ] {
            assert_eq!(uri_of(path, windows), uri, "{path}");
        }
        let here = std::env::current_dir().unwrap().join("data/x");
        assert_eq!(at_rest(Path::new("data/x")).unwrap(), at_rest(&here).unwrap());
    }
}
