//! Old copies of rows in the gaps of pages.
//!
//! SQLite overwrites a deleted row where it stands (`secure_delete`). But the row
//! may have stood somewhere else before: when a page gets too full or too empty,
//! SQLite moves rows to the pages beside it, and leaves their bytes where they
//! were, in the gap in the middle of the page. A delete does not reach them. Of
//! 10,000 deleted texts, 6 to 216 stayed in the file that way.
//!
//! So `upkeep` looks at the pages that were written ([`find`]), a minute after a
//! delete and at the latest an hour after any other change, and once at all pages
//! after a start. The writer fills every gap that holds something with zeros
//! ([`clear`]). Both go through SQLite and its table of pages: to a power cut or a
//! reader it is a change like any other. Test:
//! `tests::store_flow::old_copies_of_deleted_text_go_too`.

use super::sql_error;
use crate::error::Result;
use rusqlite::{params, Connection, OptionalExtension};
use std::ops::Range;

/// With so many pages, 128 GB, the number of another page can begin like a page with
/// rows.
const TOO_MANY: u32 = 0x0200_0000;

/// SQLite has that table only when it is built with it.
const _: () = {
    let flags = match option_env!("LIBSQLITE3_FLAGS") {
        Some(flags) => flags.as_bytes(),
        None => b"",
    };
    let needed = b"SQLITE_ENABLE_DBPAGE_VTAB";
    let (mut at, mut found) = (0, false);
    while at + needed.len() <= flags.len() {
        let mut same = 0;
        while same < needed.len() && flags[at + same] == needed[same] {
            same += 1;
        }
        found |= same == needed.len();
        at += 1;
    }
    assert!(found, "SQLite would be built without its table of pages. .cargo/config.toml asks for it: build inside the repository");
};

/// The gap of a page, when there is something in it.
///
/// A page of a table or an index begins with what it is, how many rows it has and
/// where they begin. Then comes a number for every row that says where it is; the
/// rows are at the end of the page. All other pages begin with the number of
/// another page or with nothing, so their first byte is 0 ([`pages`]).
///
/// When a row or a free piece would be in the gap, the page is damaged. It is left as
/// it is: what is in it can perhaps still be read.
fn gap(page: &[u8], number: u32) -> Option<Range<usize>> {
    static ZEROS: [u8; 1 << 16] = [0; 1 << 16];
    // The first page begins with what the whole file is.
    let header = if number == 1 { 100 } else { 0 };
    let length = match page.get(header)? {
        2 | 5 => 12,
        10 | 13 => 8,
        _ => return None,
    };
    let two_bytes = |at: usize| Some(usize::from(u16::from_be_bytes([*page.get(at)?, *page.get(at + 1)?])));
    let places = header + length;
    let start = places + 2 * two_bytes(header + 3)?;
    let end = match two_bytes(header + 5)? {
        0 => 1 << 16,
        end => end,
    };
    if page.get(start..end)? == &ZEROS[..end - start] {
        return None;
    }
    let first_free = Some(two_bytes(header + 1)?).filter(|place| *place != 0);
    let rows = (places..start).step_by(2).map_while(two_bytes);
    rows.chain(first_free).all(|place| place >= end).then_some(start..end)
}

/// How many pages the file has. `None`: its pages cannot be told apart by how they
/// begin. There are too many of them, or some say where others belong; that needs a
/// setting which only another program could have made.
pub(super) fn pages(sql: &Connection) -> Result<Option<u32>> {
    let ask = |what: &str| sql.query_row(what, [], |row| row.get::<_, u32>(0)).map_err(sql_error);
    let pages = ask("PRAGMA page_count")?;
    Ok((pages < TOO_MANY && ask("PRAGMA auto_vacuum")? == 0).then_some(pages))
}

/// Which of these pages have something in their gap.
pub(super) fn find(sql: &Connection, these: &[u32]) -> Result<Vec<u32>> {
    if pages(sql)?.is_none() {
        return Ok(Vec::new());
    }
    let look = || -> rusqlite::Result<_> {
        let mut page = sql.prepare_cached("SELECT data FROM sqlite_dbpage WHERE pgno = ?1")?;
        let mut found = Vec::new();
        for number in these {
            let holds_something = |row: &rusqlite::Row<'_>| Ok(gap(row.get_ref(0)?.as_blob()?, *number).is_some());
            if page.query_row([number], holds_something).optional()? == Some(true) {
                found.push(*number);
            }
        }
        Ok(found)
    };
    look().map_err(sql_error)
}

/// Fill the gaps of these pages with zeros. They may have changed since somebody
/// looked at them.
pub(super) fn clear(sql: &Connection, these: &[u32]) -> Result<()> {
    if pages(sql)?.is_none() {
        return Ok(());
    }
    let work = || -> rusqlite::Result<()> {
        let mut read = sql.prepare_cached("SELECT data FROM sqlite_dbpage WHERE pgno = ?1")?;
        let mut write = sql.prepare_cached("UPDATE sqlite_dbpage SET data = ?2 WHERE pgno = ?1")?;
        for number in these {
            let Some(mut page) = read.query_row([number], |row| row.get::<_, Vec<u8>>(0)).optional()? else { continue };
            if let Some(gap) = gap(&page, *number) {
                page[gap].fill(0);
                write.execute(params![number, page])?;
            }
        }
        Ok(())
    };
    work().map_err(sql_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every page of the file that has something in its gap.
    fn all(sql: &Connection) -> Vec<u32> {
        find(sql, &(1..=pages(sql).unwrap().unwrap()).collect::<Vec<_>>()).unwrap()
    }

    #[test]
    fn a_gap_is_what_is_between_the_places_and_the_rows() {
        let mut page = vec![0; 4096];
        page[..8].copy_from_slice(&[13, 0, 0, 0, 2, 0x0F, 0xF0, 0]);
        page[8..12].copy_from_slice(&[0x0F, 0xF8, 0x0F, 0xF0]);
        page[4080..].fill(7);
        assert_eq!(gap(&page, 2), None, "it is all zeros");
        page[4079] = 1;
        assert_eq!(gap(&page, 2), Some(12..4080));
        let mut above = page.clone();
        above[0] = 5;
        above[12..16].copy_from_slice(&[0x0F, 0xF8, 0x0F, 0xF0]);
        assert_eq!(gap(&above, 2), Some(16..4080), "a page with pages below it has four bytes more");
        page[0] = 0;
        assert_eq!(gap(&page, 2), None, "the rest of a long row, or a free page");
        // On the first page everything stands 100 bytes further back.
        let mut first = vec![0; 100];
        first.extend_from_slice(&page[..3996]);
        first[100] = 13;
        first[112] = 1;
        assert_eq!(gap(&first, 1), Some(112..4080));
        // A row or a free piece in the gap: the page is damaged, and nothing is done.
        page[0] = 13;
        let mut damaged = page.clone();
        damaged[8..10].copy_from_slice(&[0x0F, 0xEF]);
        assert_eq!(gap(&damaged, 2), None);
        damaged = page.clone();
        damaged[1..3].copy_from_slice(&[0x0F, 0xE0]);
        assert_eq!(gap(&damaged, 2), None);
        damaged[1..3].copy_from_slice(&[0x0F, 0xF4]);
        assert_eq!(gap(&damaged, 2), Some(12..4080), "a free piece between the rows");
        // Nonsense is left alone.
        page[..8].copy_from_slice(&[13, 0, 0, 0xFF, 0xFF, 0x0F, 0xF0, 0]);
        assert_eq!(gap(&page, 2), None);
        assert_eq!(gap(&[], 2), None);
    }

    /// In such a file some pages say where others belong, and they can begin like a
    /// page with rows.
    #[test]
    fn a_file_with_pages_of_another_kind_is_left_alone() {
        let sql = crate::store::connection::open_in_memory();
        sql.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; CREATE TABLE a (k BLOB PRIMARY KEY); INSERT INTO a VALUES (x'01')").unwrap();
        assert_eq!(pages(&sql).unwrap(), None);
        let every = |sql: &Connection| -> Vec<Vec<u8>> {
            let mut pages = sql.prepare("SELECT data FROM sqlite_dbpage").unwrap();
            let pages = pages.query_map([], |row| row.get(0)).unwrap();
            pages.map(|page| page.unwrap()).collect()
        };
        let before = every(&sql);
        assert_eq!(find(&sql, &[1, 2, 3, 4]).unwrap(), Vec::<u32>::new());
        clear(&sql, &[1, 2, 3, 4]).unwrap();
        assert!(every(&sql) == before);
    }

    /// Rows of all sizes come, change and go in several tables. Clearing the gaps
    /// changes no row, and SQLite finds nothing wrong.
    #[test]
    fn clearing_the_gaps_changes_nothing_else() {
        use rand::{rngs::StdRng, Rng, SeedableRng};
        let mut random = StdRng::seed_from_u64(7);
        let sql = crate::store::connection::open_in_memory();
        sql.execute_batch(
            "CREATE TABLE a (k BLOB PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID;
             CREATE TABLE b (n INTEGER PRIMARY KEY, k BLOB NOT NULL UNIQUE, v TEXT);",
        )
        .unwrap();
        let rows = |table: &str| -> Vec<(Vec<u8>, Vec<u8>)> {
            let mut all = sql.prepare(&format!("SELECT k, CAST(v AS BLOB) FROM {table} ORDER BY k")).unwrap();
            let rows = all.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
            rows.map(|row| row.unwrap()).collect()
        };
        let mut had_something = 0;
        for _ in 0..30 {
            for _ in 0..300 {
                let key = random.gen_range(0..2_000u32).wrapping_mul(2_654_435_761).to_be_bytes();
                let length = if random.gen_range(0..40) == 0 { 9_000 } else { random.gen_range(1..900) };
                let text = "x".repeat(length);
                let done = match random.gen_range(0..5) {
                    0 | 1 => sql.execute("DELETE FROM a WHERE k = ?1", [&key[..]]),
                    2 => sql.execute("DELETE FROM b WHERE k = ?1", [&key[..]]),
                    3 => sql.execute("INSERT OR REPLACE INTO a VALUES (?1, ?2)", params![&key[..], text.as_bytes()]),
                    _ => sql.execute("INSERT OR REPLACE INTO b (k, v) VALUES (?1, ?2)", params![&key[..], text]),
                };
                done.unwrap();
            }
            let before = (rows("a"), rows("b"));
            let found = all(&sql);
            had_something += found.len();
            clear(&sql, &found).unwrap();
            assert_eq!(all(&sql), Vec::<u32>::new());
            assert!((rows("a"), rows("b")) == before);
            let said: String = sql.query_row("PRAGMA integrity_check", [], |row| row.get(0)).unwrap();
            assert_eq!(said, "ok");
        }
        assert!(had_something > 100, "SQLite left something in {had_something} gaps only");
    }
}
