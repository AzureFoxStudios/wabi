//! Whether the saved tables have what they say they have, when a part of the log is missing.
//! A log that has every change is the better witness, and then this is not asked
//! ([`super::witness`]).
//!
//! Each of the two files names the last change that is in it, and that can be wrong. The older
//! version read its log up to the first number that was missing. What came after that was not
//! in its tables any more, but its next change got a number above all of them, and both files
//! were saved with that one. And a file that was copied while the server wrote to it can be
//! new in one place and old in another.
//!
//! So the move reads the log once from its beginning, and asks the tables about every message,
//! room, account, password and list of members, and about the owner. Messages and lists of
//! members say which change they are from. Of the others the last word in the log counts: the
//! room was made or deleted, this is the password, that one owns the server. Whoever writes
//! one of these with a new event adds it in [`Look::ask`]. The rows of the other tables say
//! nothing that could be asked.
//!
//! Then it asks about the changes that have events and no name in the index. A change that failed
//! and a power cut leave such changes, and nobody ever got an answer to them. So does a file of
//! the index that is lost. What the tables have of them was confirmed, and the index has lost it:
//! then the log does not have everything that the tables have ([`Seen`]). What the tables do not
//! have is lost, unless it is one of the last ones in its place, which can be the ones from a power
//! cut, or in the middle of a file.
//!
//! **Nobody has the last word in the log when a change after it is missing.** That one can have
//! deleted the room, or have been the next owner. So then it is only said that the tables do not
//! have it. A password says more: when the tables have an earlier one, they are old, and when they
//! have one that no change in the log set, the log is not whole.
//!
//! In most of these folders the tables are right and the log is damaged, and the tables are all
//! that is needed then. So whatever cannot be read here is left out, and is no doubt.

use super::log::{Gap, Log, Streams};
use super::{describe, is_own, say_how_far, There};
use crate::domain::ChannelKind;
use crate::error::{Result, WabiError};
use crate::projections::channel_members::{self, ChannelMembersProjection};
use crate::projections::channels::{decode_stored, ChannelProjection};
use crate::projections::handler::DurableEvent;
use crate::projections::messages::{self, MessagesProjection};
use crate::projections::{owner, recovery_codes, user_deletion, users};
use crate::store::ProjectionState;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::time::{Duration, Instant};

/// The number of a change, and the type of its event.
pub(super) type Change = (u64, String);

pub(super) struct Looked {
    /// The first change that is not in the tables although they say so.
    pub(super) missed: Option<Change>,
    /// The same of a room, an account or the owner, where a change that is missing or cannot be
    /// read may have undone it.
    pub(super) perhaps: Option<Change>,
    /// A change that is neither in the tables nor in the index, although it has events and a
    /// power cut can hardly have stopped it.
    pub(super) unnamed: Option<Change>,
    /// What shows that the log does not have everything that the tables have, or that nobody can
    /// tell.
    pub(super) log_lacks: Option<String>,
    /// Why one of the changes could not be read.
    pub(super) unreadable: Option<String>,
    /// How many messages the log has.
    pub(super) messages: u64,
}

pub(super) fn look(
    state: &ProjectionState,
    log: &mut Log,
    there: There,
    streams: &Streams,
    gaps: &[Gap],
) -> Result<Looked> {
    let (mut look, mut unreadable) = (Look::new(state, there), None);
    let (mut last_unreadable, newest) = (0, log.newest());
    let (mut told, last) = (Instant::now(), there.tables.max(there.own));
    log.each_commit(1..=last, |seq, events| {
        match look.ask_all(Source::Index, events) {
            Ok(_) => {}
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
    let mut index_lacks_some = false;
    log.each_unnamed(streams, gaps, |seq, may_be_stopped, events| {
        // One that a power cut stopped is no loss. But it can be in the tables all the same.
        let from = if may_be_stopped { Source::PowerCut } else { Source::Streams };
        index_lacks_some |= match look.ask_all(from, events) {
            Ok(may_be_there) => may_be_there,
            Err(WabiError::Corrupt { .. }) => {
                last_unreadable = last_unreadable.max(seq);
                seq <= last
            }
            Err(error) => return Err(error),
        };
        Ok(())
    })?;
    // From this change on none is missing. One that is can have made or deleted a room or an
    // account again, or have been the next owner.
    let missing = log.missing_up_to(streams, last);
    let whole_from = if newest < last { u64::MAX } else { log.whole_from(gaps, missing).max(last_unreadable) };
    let messages = look.messages;
    let NotThere { missed, perhaps, unnamed, new_to_the_log } = look.not_there(whole_from, |seq| log.time_of(seq))?;
    let log_lacks = if index_lacks_some {
        Some("its index does not name all changes that they have, or may have".to_owned())
    } else if let Some(user_id) = new_to_the_log {
        Some(format!("no change in it set the password that the account {user_id} has in them"))
    } else {
        missing.map(|seq| format!("nothing in it says what change {seq} was"))
    };
    Ok(Looked { missed, perhaps, unnamed, log_lacks, unreadable, messages })
}

/// What the tables do not show.
struct NotThere {
    missed: Option<Change>,
    perhaps: Option<Change>,
    unnamed: Option<Change>,
    /// An account with a password that no change in the log set.
    new_to_the_log: Option<u64>,
}

/// Where a change is from.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    /// The index names it, so somebody got an answer to it.
    Index,
    /// It only has events.
    Streams,
    /// The same, and it may have failed, or a power cut may have stopped it.
    PowerCut,
}

/// What the tables show of an event. If everything came from the log, a change that the index
/// does not name would be gone, and that is no loss when the tables do not have it either.
enum Seen {
    Yes,
    /// So the file does not have the other events of this change either.
    No,
    /// Nothing of it is there, but the other events can be: a later change has replaced it, or
    /// it came after this file was saved.
    Nothing,
    /// Nobody can tell.
    Unknown,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum What {
    Room(String),
    Account(u64),
}

impl What {
    fn is_there(&self, state: &ProjectionState) -> Result<bool> {
        Ok(match self {
            Self::Room(room) => ChannelProjection::stored_record(state, room)?.is_some(),
            Self::Account(user_id) => state.get("users", &users::encode_key(*user_id))?.is_some(),
        })
    }

    /// Whether it is a private chat that was opened after this moment. Two people can open theirs
    /// again when it was deleted, and it has the same name then. Nothing else that was deleted is
    /// made again, whatever the clock of the computer said.
    fn is_opened_after(&self, state: &ProjectionState, at: Option<i64>) -> Result<bool> {
        let (Self::Room(room), Some(at)) = (self, at) else { return Ok(false) };
        let row = ChannelProjection::stored_record(state, room)?.and_then(|row| decode_stored(&row).ok());
        Ok(row.is_some_and(|room| room.channel_kind == ChannelKind::Dm && room.created_at_micros > at))
    }
}

enum Life {
    Made,
    Deleted,
    /// It was deleted, and a later change may have made it again.
    Either,
}

impl Life {
    fn fits(&self, is_there: bool) -> bool {
        match self {
            Self::Made => is_there,
            Self::Deleted => !is_there,
            Self::Either => true,
        }
    }
}

/// The password is hashed already. Here it is hashed once more, to keep less of it. `None`:
/// there is no such account, or it cannot be read.
fn password_of(state: &ProjectionState, user_id: u64) -> Result<Option<blake3::Hash>> {
    let row = state.get("users", &users::encode_key(user_id))?;
    let row = row.and_then(|row| users::decode_record(&row).ok());
    Ok(row.map(|row| blake3::hash(row.password_hash.as_bytes())))
}

/// `None`: nobody owns the server, or nobody can read who.
fn owner_of(state: &ProjectionState) -> Result<Option<u64>> {
    match owner::OwnerProjection::get_owner(state) {
        Err(WabiError::Corrupt { .. }) => Ok(None),
        owner => owner,
    }
}

/// The last word about each thing, such as the password of an account: one of the changes that
/// the index names, one of the others, and one that a power cut may have stopped.
struct Words<K, T>([BTreeMap<K, Word<T>>; 3]);

struct Word<T> {
    seq: u64,
    event_type: &'static str,
    says: T,
}

impl<T> Word<T> {
    fn change(&self) -> Change {
        (self.seq, self.event_type.to_owned())
    }
}

/// Words with the things that they are about: first the ones that the index names, then others.
type Found<'a, K, T> = [Vec<(&'a K, &'a Word<T>)>; 2];

impl<K: Ord, T> Words<K, T> {
    fn new() -> Self {
        Self(std::array::from_fn(|_| BTreeMap::new()))
    }

    /// The changes of each kind come in order.
    fn note(&mut self, from: Source, thing: K, word: Word<T>) {
        self.0[from as usize].insert(thing, word);
    }

    /// The tables do not show what a change said about it that the index does not name.
    fn not_seen(&self, thing: &K, seq: u64) -> Seen {
        let named = self.0[Source::Index as usize].get(thing);
        if named.is_some_and(|word| word.seq > seq) { Seen::Nothing } else { Seen::No }
    }

    /// The last words that are not in the tables, and that no later one explains: first the ones
    /// that the index names, then the others. `now` is what the tables have; `None` when they
    /// cannot be asked.
    fn not_there<N>(
        &self,
        now: impl Fn(&K) -> Result<Option<N>>,
        fits: impl Fn(&T, &N) -> bool,
    ) -> Result<Found<'_, K, T>> {
        let [named, others, stopped] = &self.0;
        let explains = |words: &BTreeMap<K, Word<T>>, thing: &K, seq: u64, now: &N| {
            words.get(thing).is_some_and(|word| word.seq > seq && fits(&word.says, now))
        };
        let mut found = [Vec::new(), Vec::new()];
        for (thing, word) in named {
            let (Some(now), seq) = (now(thing)?, word.seq) else { continue };
            if !fits(&word.says, &now) && !explains(others, thing, seq, &now) && !explains(stopped, thing, seq, &now) {
                found[0].push((thing, word));
            }
        }
        for (thing, word) in others {
            if named.get(thing).is_some_and(|named| named.seq > word.seq) {
                continue;
            }
            let Some(now) = now(thing)? else { continue };
            if !fits(&word.says, &now) && !explains(stopped, thing, word.seq, &now) {
                found[1].push((thing, word));
            }
        }
        Ok(found)
    }
}

struct Look<'a> {
    state: &'a ProjectionState,
    there: There,
    /// How many messages the changes have that the index names.
    messages: u64,
    /// The first change of a message or of a list of members that its row does not have: one
    /// that the index names, and one of the others.
    missed: [Option<Change>; 2],
    /// The changes that deleted all messages in a channel, in the same two parts.
    cleared: [BTreeMap<String, Vec<u64>>; 2],
    lives: Words<What, Life>,
    passwords: Words<u64, blake3::Hash>,
    /// Every password that an account was given, and the last change that did.
    given: HashMap<(u64, blake3::Hash), u64>,
    owners: Words<(), u64>,
}

impl<'a> Look<'a> {
    fn new(state: &'a ProjectionState, there: There) -> Self {
        Self {
            state,
            there,
            messages: 0,
            missed: [None, None],
            cleared: [BTreeMap::new(), BTreeMap::new()],
            lives: Words::new(),
            passwords: Words::new(),
            given: HashMap::new(),
            owners: Words::new(),
        }
    }

    /// All events of a change. `true`: the tables have it, or nobody can tell. `Corrupt`: not
    /// all of it can be read.
    fn ask_all(&mut self, from: Source, events: Result<Vec<DurableEvent>>) -> Result<bool> {
        // For each of the two files.
        let (mut may_be_there, mut is_not) = ([false; 2], [false; 2]);
        for event in &events? {
            if from == Source::Index && event.event_type == "message_created" {
                self.messages += 1;
            }
            let file = usize::from(is_own(&event.event_type));
            match self.ask(from, event).map_err(|error| describe(error, event))? {
                Seen::Yes | Seen::Unknown => may_be_there[file] = true,
                Seen::No => is_not[file] = true,
                Seen::Nothing => {}
            }
        }
        Ok((0..2).any(|file| may_be_there[file] && !is_not[file]))
    }

    fn ask(&mut self, from: Source, event: &DurableEvent) -> Result<Seen> {
        let (state, seq) = (self.state, event.commit_seq);
        if seq > if is_own(&event.event_type) { self.there.own } else { self.there.tables } {
            return Ok(Seen::Nothing);
        }
        Ok(match &*event.event_type {
            "message_created" => self.message(from, event, &MessagesProjection::created(event)?)?,
            "message_edited" | "message_deleted" => {
                self.message(from, event, &messages::decode_record(&event.payload)?)?
            }
            "channel_messages_cleared" => {
                let channel_id = &event.stream_id;
                if from != Source::PowerCut {
                    self.cleared[from as usize].entry(channel_id.clone()).or_default().push(seq);
                }
                let is_open = from != Source::Index
                    && MessagesProjection::not_cleared(state, channel_id, &[seq])?.is_some();
                if is_open { Seen::No } else { Seen::Unknown }
            }
            "channel_member_added" | "channel_member_removed" | "channel_members_changed" => {
                let last = ChannelMembersProjection::revision(state, &channel_members::channel_of(event)?)?;
                match self.row(from, event, last) {
                    // A later change of the list goes on from what this one left.
                    Seen::Nothing => Seen::Unknown,
                    seen => seen,
                }
            }
            "channel_created" => {
                let room = ChannelProjection::created(event)?.channel_id;
                self.life(from, What::Room(room), Word { seq, event_type: "channel_created", says: Life::Made })?
            }
            "channel_deleted" => {
                let Some(room) = ChannelProjection::deleted(event)? else { return Ok(Seen::Unknown) };
                self.life(from, What::Room(room), Word { seq, event_type: "channel_deleted", says: Life::Deleted })?
            }
            "channel_updated" | "update_settings" | "update" => {
                let (room, patch) = ChannelProjection::update(event)?;
                if ChannelProjection::has_a_name(&patch) {
                    self.may_be_back(seq, &What::Room(room));
                }
                Seen::Unknown
            }
            "user_registered" => {
                let hash = users::decode_record(&event.payload)?.password_hash;
                self.password(from, seq, Word { seq, event_type: "user_registered", says: hash })?;
                self.life(from, What::Account(seq), Word { seq, event_type: "user_registered", says: Life::Made })?
            }
            "user_updated" => {
                let users::UserRecord { user_id, password_hash, .. } = users::decode_record(&event.payload)?;
                self.may_be_back(seq, &What::Account(user_id));
                // One that names no password leaves it as it is.
                if password_hash.is_empty() {
                    return Ok(Seen::Unknown);
                }
                self.password(from, user_id, Word { seq, event_type: "user_updated", says: password_hash })?
            }
            "user_deleted" => {
                let user_id = user_deletion::decode_payload(&event.payload)?.user_id;
                // What was still under way can make the row again. It has no password then, or a new one.
                self.password(from, user_id, Word { seq, event_type: "user_deleted", says: String::new() })?;
                self.life(from, What::Account(user_id), Word { seq, event_type: "user_deleted", says: Life::Deleted })?
            }
            "owner_claimed" => {
                let says = owner::decode(&event.payload)?.owner_user_id;
                self.owner(from, Word { seq, event_type: "owner_claimed", says })?
            }
            // Whoever gets in with a code owns the server from then on.
            recovery_codes::EVENT => match recovery_codes::decode(&event.payload)?.operations[..] {
                [recovery_codes::Operation::Recover { user_id, .. }] => {
                    self.owner(from, Word { seq, event_type: recovery_codes::EVENT, says: user_id as u64 })?
                }
                _ => Seen::Unknown,
            },
            _ => Seen::Unknown,
        })
    }

    /// A message that is deleted stays as a row.
    fn message(&mut self, from: Source, event: &DurableEvent, said: &messages::MessageRecord) -> Result<Seen> {
        let last = MessagesProjection::last_change(self.state, &said.channel_id, &said.message_id)?;
        Ok(self.row(from, event, last.unwrap_or(0)))
    }

    /// The row has the changes up to `last`. 0: there is no row.
    fn row(&mut self, from: Source, event: &DurableEvent, last: u64) -> Seen {
        match last.cmp(&event.commit_seq) {
            Ordering::Less => {
                if from != Source::PowerCut {
                    self.missed[from as usize].get_or_insert_with(|| (event.commit_seq, event.event_type.clone()));
                }
                Seen::No
            }
            Ordering::Equal => Seen::Yes,
            Ordering::Greater => Seen::Nothing,
        }
    }

    /// A change that made a room or an account, or deleted it.
    fn life(&mut self, from: Source, what: What, word: Word<Life>) -> Result<Seen> {
        let fits = word.says.fits(what.is_there(self.state)?);
        let seen = if fits { Seen::Yes } else { self.lives.not_seen(&what, word.seq) };
        self.lives.note(from, what, word);
        Ok(seen)
    }

    /// A change of something that was deleted before can make a row of it again.
    fn may_be_back(&mut self, seq: u64, what: &What) {
        for words in &mut self.lives.0 {
            if let Some(word) = words.get_mut(what).filter(|word| word.seq < seq) {
                if matches!(word.says, Life::Deleted) {
                    word.says = Life::Either;
                }
            }
        }
    }

    /// From this change on the account has this password. A guest has none.
    fn password(&mut self, from: Source, user_id: u64, word: Word<String>) -> Result<Seen> {
        let Word { seq, event_type, says } = word;
        let says = blake3::hash(says.as_bytes());
        let is_there = password_of(self.state, user_id)? == Some(says);
        let seen = if is_there { Seen::Yes } else { self.passwords.not_seen(&user_id, seq) };
        let given = self.given.entry((user_id, says)).or_default();
        *given = seq.max(*given);
        self.passwords.note(from, user_id, Word { seq, event_type, says });
        Ok(seen)
    }

    fn owner(&mut self, from: Source, word: Word<u64>) -> Result<Seen> {
        let is_there = owner_of(self.state)? == Some(word.says);
        let seen = if is_there { Seen::Yes } else { self.owners.not_seen(&(), word.seq) };
        self.owners.note(from, (), word);
        Ok(seen)
    }

    /// The first change of each kind that the tables do not have. From `whole_from` on no change is
    /// missing. `time_of`: when a change was.
    fn not_there(self, whole_from: u64, time_of: impl Fn(u64) -> Option<i64>) -> Result<NotThere> {
        let state = self.state;
        let [mut missed, mut others] = self.missed.map(|first| first.into_iter().collect::<Vec<_>>());
        let (mut perhaps, mut new_to_the_log) = (Vec::new(), None);

        let [named, more] = self.lives.not_there(|what| what.is_there(state).map(Some), |life, now| life.fits(*now))?;
        for (what, word) in named {
            // Nothing makes a deleted one again, or it would be `Either`.
            let is_back = matches!(word.says, Life::Deleted) && !what.is_opened_after(state, time_of(word.seq))?;
            let changes = if is_back || word.seq >= whole_from { &mut missed } else { &mut perhaps };
            changes.push(word.change());
        }
        others.extend(more.iter().map(|(_, word)| word.change()));

        let now = |user_id: &u64| password_of(state, *user_id);
        let [named, more] = self.passwords.not_there(now, |said, now| said == now)?;
        for (user_id, word) in named {
            let given = now(user_id)?.and_then(|now| self.given.get(&(*user_id, now)));
            if given.is_some_and(|seq| *seq < word.seq) {
                missed.push(word.change());
            } else {
                new_to_the_log = new_to_the_log.or(Some(*user_id));
            }
        }
        others.extend(more.iter().map(|(_, word)| word.change()));

        let now = owner_of(state)?;
        let [named, more] = self.owners.not_there(|()| Ok(Some(now)), |said, now| *now == Some(*said))?;
        for (_, word) in named {
            // A server that somebody owns is never without an owner again.
            let is_sure = word.seq >= whole_from || now.is_none();
            let changes = if is_sure { &mut missed } else { &mut perhaps };
            changes.push(word.change());
        }
        others.extend(more.iter().map(|(_, word)| word.change()));

        for (found, channels) in [&mut missed, &mut others].into_iter().zip(self.cleared) {
            for (channel_id, changes) in channels {
                let change = MessagesProjection::not_cleared(state, &channel_id, &changes)?;
                found.extend(change.map(|seq| (seq, "channel_messages_cleared".to_owned())));
            }
        }
        let [missed, perhaps, unnamed] = [missed, perhaps, others].map(|changes| changes.into_iter().min());
        Ok(NotThere { missed, perhaps, unnamed, new_to_the_log })
    }
}
