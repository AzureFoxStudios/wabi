//! Whether the saved tables have what they say they have.
//!
//! Each of the two files names the last change that is in it, and that can be wrong. The older
//! version read its log up to the first number that was missing. What came after that was not
//! in its tables any more, but its next change got a number above all of them, and both files
//! were saved with that one. And a file that was copied while the server wrote to it can be
//! new in one place and old in another.
//!
//! So the move reads the log once from its beginning, and asks the tables about every message,
//! room, account, password and list of members. Messages and lists of members say which change
//! they are from, a room or an account does not go without a change that says so, and the last
//! password in the log is the one of the account. The rows of the other tables say nothing that
//! could be asked. Of the messages only the old file knows their changes ([`old_messages`]).
//!
//! Then it asks about the changes that have events and no name in the index. A power cut leaves
//! such changes, and nobody ever got an answer to them. So does a file of the index that is
//! lost. What the tables have of them was confirmed, and the index has lost it. What the tables
//! do not have is lost, unless it is one of the last ones in its place: those can be the ones
//! from a power cut.
//!
//! Most folders have tables that are right and a log that may be damaged, and the tables are
//! all that is needed then. So whatever cannot be read here is left out, and is no doubt.

use super::log::{Gap, Log, Streams};
use super::old_messages::{self, OldMessage};
use super::{describe, read_model, say_how_far, There};
use crate::error::{Result, WabiError};
use crate::projections::channel_members::{self, ChannelMembersProjection};
use crate::projections::channels::ChannelProjection;
use crate::projections::handler::DurableEvent;
use crate::projections::{user_deletion, users};
use crate::store::ProjectionState;
use rusqlite::Connection;
use std::collections::BTreeMap;
use std::path::Path;
use std::time::{Duration, Instant};

pub(super) struct Looked {
    /// The first change that is not in the tables although they say so, and its type.
    pub(super) missed: Option<(u64, String)>,
    /// The same of a room or an account that a change can have deleted again which is missing
    /// or cannot be read.
    pub(super) perhaps: Option<(u64, String)>,
    /// A change that is neither in the tables nor in the index, although it has events and a
    /// power cut can hardly have stopped it.
    pub(super) unnamed: Option<(u64, String)>,
    /// The tables have a change that the index does not name.
    pub(super) index_lacks_some: bool,
    /// Why one of the changes could not be read.
    pub(super) unreadable: Option<String>,
    /// How many messages the log has.
    pub(super) messages: u64,
}

pub(super) fn look(
    state: &ProjectionState,
    data_dir: &Path,
    log: &mut Log,
    there: There,
    streams: &Streams,
    gaps: &[Gap],
) -> Result<Looked> {
    let old = if there.own > 0 { Some(read_model::open(data_dir)?) } else { None };
    let new = || Look::new(state, old.as_ref(), there);
    let (mut look, mut unreadable) = (new(), None);
    let (mut last_unreadable, newest) = (0, log.newest());
    let (mut told, last) = (Instant::now(), there.tables.max(there.own));
    log.each_commit(1..=last, |seq, events| {
        match look.ask_all(events) {
            Ok(()) => {}
            Err(WabiError::Corrupt { location, detail }) => {
                last_unreadable = seq;
                unreadable.get_or_insert_with(|| format!("{location}: {detail}"));
            }
            Err(error) => return Err(error),
        }
        if told.elapsed() > Duration::from_secs(10) {
            told = Instant::now();
            say_how_far(format_args!("compared the saved tables with change {seq} of {last}"));
        }
        Ok(())
    })?;
    // What a change deleted or replaced that the index does name is right to be gone.
    let mut unnamed = Look { deleted: std::mem::take(&mut look.deleted), ..new() };
    log.each_unnamed(streams, gaps, |may_be_stopped, events| {
        // One that a power cut stopped is no loss. But it can be in the tables all the same, and
        // have deleted or replaced something.
        let mut stopped = new();
        let look = if may_be_stopped { &mut stopped } else { &mut unnamed };
        match look.ask_all(events) {
            Ok(()) | Err(WabiError::Corrupt { .. }) => {}
            Err(error) => return Err(error),
        }
        unnamed.has_exactly |= stopped.has_exactly;
        unnamed.gone.retain(|what, (seq, _)| !stopped.is_deleted_after(what, *seq));
        unnamed.passwords.retain(|user_id, _| !stopped.passwords.contains_key(user_id));
        Ok(())
    })?;
    unnamed
        .passwords
        .retain(|user_id, password| look.passwords.get(user_id).is_none_or(|named| named.seq < password.seq));

    // From this change on none is missing. One that is can have deleted a room or an account,
    // or have been the next password.
    let whole_from = if newest < last { u64::MAX } else { log.whole_from(gaps).max(last_unreadable) };
    let (gone, perhaps): (BTreeMap<_, _>, BTreeMap<_, _>) =
        std::mem::take(&mut look.gone).into_iter().partition(|(_, (seq, _))| *seq >= whole_from);
    look.gone = gone;
    look.passwords.retain(|_, password| password.seq >= whole_from);
    Ok(Looked {
        perhaps: perhaps.into_values().min(),
        index_lacks_some: unnamed.has_exactly,
        unreadable,
        messages: look.messages,
        missed: look.first_missed()?,
        unnamed: unnamed.first_missed()?,
    })
}

struct Look<'a> {
    state: &'a ProjectionState,
    /// The file that the messages came from.
    old: Option<&'a Connection>,
    there: There,
    /// How many messages the changes have.
    messages: u64,
    /// The first change of a message or of a list of members that its row does not have.
    missed: Option<(u64, String)>,
    /// Rooms and accounts that are not in the tables, with the change that made them.
    gone: BTreeMap<What, (u64, String)>,
    /// The last change that deleted each of them.
    deleted: BTreeMap<What, u64>,
    /// The changes that deleted all messages in a channel.
    cleared: BTreeMap<String, Vec<u64>>,
    /// The last password of each account.
    passwords: BTreeMap<u64, Password>,
    /// One of the changes is in the tables, and not only a later one of the same row.
    has_exactly: bool,
}

/// The password is hashed already. Here it is hashed once more, to keep less of it.
struct Password {
    seq: u64,
    event_type: String,
    hash: blake3::Hash,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum What {
    Room(String),
    Account(u64),
}

impl<'a> Look<'a> {
    fn new(state: &'a ProjectionState, old: Option<&'a Connection>, there: There) -> Self {
        Self {
            state,
            old,
            there,
            messages: 0,
            missed: None,
            gone: BTreeMap::new(),
            deleted: BTreeMap::new(),
            cleared: BTreeMap::new(),
            passwords: BTreeMap::new(),
            has_exactly: false,
        }
    }

    /// All events of a change. `Corrupt`: not all of it can be read.
    fn ask_all(&mut self, events: Result<Vec<DurableEvent>>) -> Result<()> {
        events?.iter().try_for_each(|event| self.ask(event).map_err(|error| describe(error, event)))
    }

    fn ask(&mut self, event: &DurableEvent) -> Result<()> {
        let (state, seq) = (self.state, event.commit_seq);
        let (in_tables, in_own) = (seq <= self.there.tables, seq <= self.there.own);
        match &*event.event_type {
            "message_created" => {
                self.messages += 1;
                if in_own {
                    self.message(event, &old_messages::created(event)?)?;
                }
            }
            "message_edited" | "message_deleted" if in_own => {
                self.message(event, &old_messages::decode(&event.payload)?)?;
            }
            "channel_messages_cleared" if in_own => self.cleared.entry(event.stream_id.clone()).or_default().push(seq),
            "channel_member_added" | "channel_member_removed" | "channel_members_changed" if in_own => {
                let last = ChannelMembersProjection::revision(state, &channel_members::channel_of(event)?)?;
                self.note(event, last);
            }
            "channel_created" if in_own => {
                let room = ChannelProjection::created(event)?.channel_id;
                let is_there = ChannelProjection::stored_record(state, &room)?.is_some();
                self.made(event, What::Room(room), is_there);
            }
            "user_registered" | "user_updated" if in_tables => {
                let record = users::decode_record(&event.payload)?;
                let is_new = event.event_type == "user_registered";
                let user_id = if is_new { seq } else { record.user_id };
                if is_new {
                    self.made(event, What::Account(seq), state.get("users", &users::encode_key(seq))?.is_some());
                }
                // An update without one leaves the password as it is.
                let is_last = self.passwords.get(&user_id).is_none_or(|known| known.seq <= seq);
                if is_last && !record.password_hash.is_empty() && !self.is_deleted_after(&What::Account(user_id), seq) {
                    let (event_type, hash) = (event.event_type.clone(), blake3::hash(record.password_hash.as_bytes()));
                    self.passwords.insert(user_id, Password { seq, event_type, hash });
                }
            }
            "channel_deleted" => {
                if let Some(room) = ChannelProjection::deleted(event)? {
                    self.was_deleted(What::Room(room), seq);
                }
            }
            "user_deleted" => {
                let user_id = user_deletion::decode_payload(&event.payload)?.user_id;
                self.was_deleted(What::Account(user_id), seq);
                // A late `user_updated` can make the row again, without a password.
                self.passwords.remove(&user_id);
            }
            _ => {}
        }
        Ok(())
    }

    /// A message that is deleted stays as a row.
    fn message(&mut self, event: &DurableEvent, said: &OldMessage) -> Result<()> {
        let Some(old) = self.old else { return Ok(()) };
        let last = old_messages::last_change(old, &said.channel_id, &said.message_id)?;
        self.note(event, last.unwrap_or(0));
        Ok(())
    }

    /// The row has this change, or a later one. 0: there is no row.
    fn note(&mut self, event: &DurableEvent, last: u64) {
        self.has_exactly |= last == event.commit_seq;
        if last < event.commit_seq {
            self.missed.get_or_insert_with(|| (event.commit_seq, event.event_type.clone()));
        }
    }

    /// A change that made a room or an account. Nobody has to have a deleted one.
    fn made(&mut self, event: &DurableEvent, what: What, is_there: bool) {
        self.has_exactly |= is_there;
        if !is_there && !self.is_deleted_after(&what, event.commit_seq) {
            self.gone.insert(what, (event.commit_seq, event.event_type.clone()));
        }
    }

    fn was_deleted(&mut self, what: What, seq: u64) {
        self.gone.remove(&what);
        let last = self.deleted.entry(what).or_default();
        *last = seq.max(*last);
    }

    fn is_deleted_after(&self, what: &What, seq: u64) -> bool {
        self.deleted.get(what).is_some_and(|last| *last > seq)
    }

    /// The first change that the tables do not have.
    fn first_missed(self) -> Result<Option<(u64, String)>> {
        let mut missed = self.missed.into_iter().chain(self.gone.into_values()).collect::<Vec<_>>();
        for (user_id, Password { seq, event_type, hash }) in self.passwords {
            // An account that is not there is one of the above, or was deleted.
            let Some(row) = self.state.get("users", &users::encode_key(user_id))? else { continue };
            if users::decode_record(&row).is_ok_and(|row| blake3::hash(row.password_hash.as_bytes()) != hash) {
                missed.push((seq, event_type));
            }
        }
        for (room, mut changes) in self.cleared {
            let Some(old) = self.old else { break };
            changes.sort_unstable();
            let change = old_messages::not_cleared(old, &room, &changes)?;
            missed.extend(change.map(|seq| (seq, "channel_messages_cleared".to_owned())));
        }
        Ok(missed.into_iter().min())
    }
}
