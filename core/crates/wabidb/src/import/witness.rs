//! Whether the saved tables and the log say the same.
//!
//! The two files with the saved tables were made from the changes in the log, and each says
//! which one is the last in it. So the new tables are filled from the log up to that change, and
//! then every saved row is looked for in them.
//!
//! - It is there, and says the same. An older version may have written it with other bytes.
//! - It is not there, and a change in the log removed it. The older version went on without a
//!   part of its log for a while, or left the row behind when it should not have.
//! - It is there, and says something else ([`Witness::other`]).
//! - It is not there, and no change removed it ([`Witness::unknown`]). Then something is not in
//!   the log, however whole it looks.
//!
//! And the other way round, a row from the log is not among the saved ones
//! ([`Witness::not_saved`]). When the log has every change, that is nobody's loss. When it may
//! lack one, that one can have removed the row.

use super::layout_one::messages;
use super::layout_one::rows::{self, Table};
use super::{comes_over, read_model, snapshot, FORUM_VERSION};
use crate::error::Result;
use crate::projections::channel_members::ChannelMembersProjection;
use crate::projections::{albums, forum, records, voice_restrictions};
use crate::store::ProjectionState;
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Default)]
pub(super) struct Witness {
    /// Saved rows that no change in the log made.
    pub(super) unknown: Rows,
    /// Saved rows that are not what the log makes of them.
    pub(super) other: Rows,
    /// Rows from the log that were not saved.
    pub(super) not_saved: Rows,
    /// How many of the saved rows the log has too, in each table.
    both: BTreeMap<String, u64>,
}

#[derive(Default)]
pub(super) struct Rows {
    count: u64,
    /// The table of the first one.
    table: String,
}

impl Rows {
    fn add(&mut self, table: &str, count: u64) {
        if self.count == 0 {
            table.clone_into(&mut self.table);
        }
        self.count += count;
    }

    /// `which`: whose they are, and what is wrong with them. `None`: there are none.
    pub(super) fn told(&self, which: &str) -> Option<String> {
        let Self { count, table } = self;
        (*count > 0).then(|| format!("{count} row(s) {which}, the first in {table}"))
    }
}

impl Witness {
    fn compare(&mut self, table: &str, saved: &[u8], now: Option<&[u8]>, says: impl Fn(&[u8]) -> Option<String>) {
        let Some(now) = now else { return self.unknown.add(table, 1) };
        match self.both.get_mut(table) {
            Some(both) => *both += 1,
            None => drop(self.both.insert(table.to_owned(), 1)),
        }
        if now != saved {
            let saved = says(saved);
            if saved.is_none() || saved != says(now) {
                self.other.add(table, 1);
            }
        }
    }

    /// The log has so many rows of this table.
    fn has(&mut self, table: &str, rows: u64) {
        let both = self.both.get(table).copied().unwrap_or(0);
        if rows > both {
            self.not_saved.add(table, rows - both);
        }
    }

    /// Ask about all tables of the snapshot. `new` ends with the change that the snapshot ends
    /// with, and has noted what was removed.
    pub(super) fn ask_tables(
        &mut self,
        new: &ProjectionState,
        snapshot: &Path,
        header: &snapshot::Header,
    ) -> Result<()> {
        let same_votes = header.forum_version == Some(FORUM_VERSION);
        // The way to an album by its id is made from the albums.
        let is_asked =
            |table: &str| comes_over(table) && table != albums::ID_INDEX && (table != "forum_votes" || same_votes);
        snapshot::each_row(snapshot, |table, key, saved| {
            if !is_asked(table) {
                return Ok(());
            }
            let now = new.get(table, key)?;
            if now.is_none() && new.was_removed(table, key)? {
                return Ok(());
            }
            self.compare(table, saved, now.as_deref(), |row| {
                if table != "forum_posts" || same_votes {
                    return Some(format!("{:?}", records::record_of(table, key, row)?.ok()?));
                }
                // Every press of the button counted then, but one without any was none.
                let mut post = forum::decode_record(row).ok()?;
                (post.votes_up, post.votes_down) = (u64::from(post.votes_up + post.votes_down > 0), 0);
                Some(format!("{post:?}"))
            });
            Ok(())
        })?;
        // Versions before September 2026 did not keep mutes.
        let is_known = |table: &str| is_asked(table) && ![voice_restrictions::MUTES, voice_restrictions::DEAFENS].contains(&table);
        for table in new.table_names().iter().filter(|table| is_known(table)) {
            self.has(table, new.index_len(table)? as u64);
        }
        Ok(())
    }

    /// The same for the messages, the rooms and the lists of members.
    pub(super) fn ask_messages(&mut self, new: &ProjectionState, data_dir: &Path) -> Result<()> {
        for table in [Table::Messages, Table::Channels, Table::ChannelMembers] {
            let name = table.name();
            read_model::each_row(data_dir, table, |key, saved| {
                let now = new.read(|sql| rows::get(sql, table, key))?;
                if now.is_none() && new.was_removed(name, key)? {
                    return Ok(());
                }
                self.compare(name, saved, now.as_deref(), |row| {
                    if table != Table::Messages {
                        return Some(format!("{:?}", records::record_of(name, key, row)?.ok()?));
                    }
                    let mut message = messages::decode(row).ok()?;
                    if message.is_deleted {
                        // Versions before 28 December 2026 kept what it had said.
                        message.erase_content();
                    }
                    Some(format!("{message:?}"))
                });
                Ok(())
            })?;
            self.has(name, new.read(|sql| rows::count(sql, table))?);
        }
        // The last change of each list. An older version may not have counted all of them.
        let lists = Table::ChannelMembershipVersions;
        read_model::each_row(data_dir, lists, |key, saved| {
            let saved = <[u8; 8]>::try_from(saved).map_or(0, u64::from_le_bytes);
            if saved > ChannelMembersProjection::revision(new, &String::from_utf8_lossy(key))? {
                self.unknown.add(lists.name(), 1);
            }
            Ok(())
        })
    }
}
