//! Which pages of the file were written. SQLite tells nobody, but its write-ahead
//! log says it.
//!
//! The log begins with 32 bytes about itself. Then come the pages, each with 24
//! bytes in front that begin with its number. When everything is in the file,
//! SQLite writes from the front again, and gives the log two new numbers for that,
//! which are also in front of every page.

use super::connection::log_of;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

pub(super) struct Written {
    log: PathBuf,
    file: Option<File>,
    /// The two numbers.
    which: [u8; 8],
    /// How many pages of this log were told already.
    told: u64,
}

impl Written {
    pub(super) fn to(database: &Path) -> Self {
        Self { log: log_of(database), file: None, which: [0; 8], told: 0 }
    }

    /// The pages since the last time. It has to be asked after every save, before
    /// the log can begin again. `pages`: how many there are in it now. After an error
    /// nobody knows which pages were written; the next time it says the later ones.
    pub(super) fn since_the_last_time(&mut self, pages: u64) -> std::io::Result<Vec<u32>> {
        if pages == 0 {
            return Ok(Vec::new());
        }
        if self.file.is_none() {
            self.file = Some(File::open(&self.log)?);
        }
        let file = self.file.as_mut().expect("it was opened");
        let mut about = [0; 32];
        file.seek(SeekFrom::Start(0))?;
        file.read_exact(&mut about)?;
        if about[16..24] != self.which {
            self.which.copy_from_slice(&about[16..24]);
            self.told = 0;
        }
        let page_size = u32::from_be_bytes([about[8], about[9], about[10], about[11]]);
        let mut written = Vec::new();
        for page in std::mem::replace(&mut self.told, pages)..pages {
            let mut front = [0; 16];
            file.seek(SeekFrom::Start(32 + page * (24 + u64::from(page_size))))?;
            file.read_exact(&mut front)?;
            let number = u32::from_be_bytes([front[0], front[1], front[2], front[3]]);
            if number == 0 || front[8..] != self.which {
                return Err(std::io::Error::other("a page of the write-ahead log is not one of this log"));
            }
            written.push(number);
        }
        Ok(written)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::collections::{BTreeMap, BTreeSet};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    /// Compared with every page of the file, before and after each save, while the
    /// log is copied into the file, begins again and is emptied.
    #[test]
    fn it_names_every_page_that_changed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.sqlite3");
        crate::store::prepare_sqlite();
        let mut sql = Connection::open(&path).unwrap();
        sql.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
             CREATE TABLE a (k BLOB PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID;",
        )
        .unwrap();
        let in_the_log = Arc::new(AtomicU64::new(0));
        let counted = Arc::clone(&in_the_log);
        sql.wal_hook(Some(move |_: &mut _, pages: i32| {
            counted.store(pages as u64, Ordering::Relaxed);
            Ok(())
        }))
        .unwrap();
        let all = || -> BTreeMap<u32, Vec<u8>> {
            let mut pages = sql.prepare("SELECT pgno, data FROM sqlite_dbpage").unwrap();
            let pages = pages.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
            pages.map(|page| page.unwrap()).collect()
        };
        let mut written = Written::to(&path);
        // What came before is not asked for here.
        let mut before = all();
        let mut began_again = 0;
        for round in 0..200u32 {
            let change = sql.unchecked_transaction().unwrap();
            for n in 0..round % 7 + 1 {
                let key = (round * 10 + n).wrapping_mul(2_654_435_761).to_be_bytes();
                change.execute("INSERT INTO a VALUES (?1, zeroblob(?2))", (&key[..], (round * 37 + n) % 6_000)).unwrap();
            }
            change.commit().unwrap();
            let which = written.which;
            let told: BTreeSet<u32> =
                written.since_the_last_time(in_the_log.load(Ordering::Relaxed)).unwrap().into_iter().collect();
            began_again += usize::from(which != written.which);
            let after = all();
            let changed: BTreeSet<u32> =
                after.iter().filter(|(number, page)| before.get(number) != Some(page)).map(|(number, _)| *number).collect();
            if round > 0 {
                assert!(changed.is_subset(&told), "round {round}: {changed:?} changed, and it says {told:?}");
                assert!(!changed.is_empty());
            }
            assert_eq!(written.since_the_last_time(in_the_log.load(Ordering::Relaxed)).unwrap(), Vec::<u32>::new());
            before = after;
            let copied = match round % 10 {
                4 => "PRAGMA wal_checkpoint(PASSIVE)",
                9 => "PRAGMA wal_checkpoint(TRUNCATE)",
                _ => continue,
            };
            let busy: i64 = sql.query_row(copied, [], |row| row.get(0)).unwrap();
            assert_eq!(busy, 0);
            if round % 10 == 9 {
                in_the_log.store(0, Ordering::Relaxed);
                assert_eq!(written.since_the_last_time(0).unwrap(), Vec::<u32>::new());
            }
        }
        assert!(began_again >= 30, "the log began again only {began_again} times");
    }
}
