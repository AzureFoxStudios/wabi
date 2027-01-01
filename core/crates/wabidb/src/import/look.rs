//! Whether the saved tables have what they say they have.
//!
//! Each of the two files names the last change that is in it, and that can be wrong. The older
//! version read its log up to the first number that was missing. What came after that was not
//! in its tables any more, but its next change got a number above all of them, and both files
//! were saved with that one. And a file that was copied while the server wrote to it can be
//! new in one place and old in another.
//!
//! So the move reads the log once from its beginning, and asks the tables about every message,
//! room, account and list of members. Messages and lists of members say which change they are
//! from, and a room or an account does not go without a change that says so. The rows of the
//! other tables say nothing that could be asked.
//!
//! Most folders have tables that are right and a log that may be damaged, and the tables are
//! all that is needed then. So whatever cannot be read here is left out, and is no doubt.

use super::{describe, log::Log, There};
use crate::error::{Result, WabiError};
use crate::projections::channel_members::{self, ChannelMembersProjection};
use crate::projections::channels::ChannelProjection;
use crate::projections::handler::DurableEvent;
use crate::projections::messages::{self, MessagesProjection};
use crate::projections::{user_deletion, users};
use crate::store::ProjectionState;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct Looked {
    /// The first change that is not in the tables although they say so, and its type.
    pub(super) missed: Option<(u64, String)>,
    /// Why one of the changes could not be read.
    pub(super) unreadable: Option<String>,
    /// How many messages the log has.
    pub(super) messages: u64,
}

/// `whole_from`: from this change on none is missing in the log. Before it, the change that
/// deleted a room or an account can be one of those.
pub(super) fn look(state: &ProjectionState, log: &mut Log, there: There, whole_from: u64) -> Result<Looked> {
    let mut look = Look { state, there, looked: Looked::default(), gone: BTreeMap::new(), cleared: BTreeMap::new() };
    let (mut last_unreadable, newest) = (0, log.newest());
    let (mut told, last) = (Instant::now(), there.tables.max(there.own));
    log.each_commit(1..=last, |seq, events| {
        let asked = events.and_then(|events| {
            events.iter().try_for_each(|event| look.ask(event).map_err(|error| describe(error, event)))
        });
        match asked {
            Ok(()) => {}
            Err(WabiError::Corrupt { location, detail }) => {
                last_unreadable = seq;
                look.looked.unreadable.get_or_insert_with(|| format!("{location}: {detail}"));
            }
            Err(error) => return Err(error),
        }
        if told.elapsed() > Duration::from_secs(10) {
            told = Instant::now();
            tracing::info!("compared the saved tables with change {seq} of {last}");
        }
        Ok(())
    })?;
    let Look { mut looked, gone, cleared, .. } = look;
    // Nothing that is missing can have been their deletion.
    let whole_from = if newest < last { u64::MAX } else { whole_from.max(last_unreadable) };
    let gone = gone.into_values().filter(|(seq, _)| *seq >= whole_from).min();
    let mut missed = looked.missed.into_iter().chain(gone).collect::<Vec<_>>();
    for (channel_id, changes) in cleared {
        let change = MessagesProjection::not_cleared(state, &channel_id, &changes)?;
        missed.extend(change.map(|seq| (seq, "channel_messages_cleared".to_owned())));
    }
    looked.missed = missed.into_iter().min();
    Ok(looked)
}

struct Look<'a> {
    state: &'a ProjectionState,
    there: There,
    looked: Looked,
    /// Rooms and accounts that are not in the tables, with the change that made them.
    gone: BTreeMap<What, (u64, String)>,
    /// The changes that deleted all messages in a channel.
    cleared: BTreeMap<String, Vec<u64>>,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum What {
    Room(String),
    Account(u64),
}

impl Look<'_> {
    fn ask(&mut self, event: &DurableEvent) -> Result<()> {
        let (state, seq) = (self.state, event.commit_seq);
        let (in_tables, in_own) = (seq <= self.there.tables, seq <= self.there.own);
        match &*event.event_type {
            "message_created" => {
                self.looked.messages += 1;
                if in_own {
                    self.message(event, &MessagesProjection::created(event)?)?;
                }
            }
            "message_edited" | "message_deleted" if in_own => {
                self.message(event, &messages::decode_record(&event.payload)?)?;
            }
            "channel_messages_cleared" if in_own => self.cleared.entry(event.stream_id.clone()).or_default().push(seq),
            "channel_member_added" | "channel_member_removed" | "channel_members_changed" if in_own => {
                let last = ChannelMembersProjection::revision(state, &channel_members::channel_of(event)?)?;
                // 0: the list is from before there was a number.
                self.note(event, last == 0 || last >= seq);
            }
            "channel_created" if in_own => {
                let room = ChannelProjection::created(event)?.channel_id;
                if ChannelProjection::stored_record(state, &room)?.is_none() {
                    self.gone.insert(What::Room(room), (seq, event.event_type.clone()));
                }
            }
            "user_registered" if in_tables => {
                if state.get("users", &users::encode_key(seq))?.is_none() {
                    self.gone.insert(What::Account(seq), (seq, event.event_type.clone()));
                }
            }
            "channel_deleted" => {
                if let Some(room) = ChannelProjection::deleted(event)? {
                    self.gone.remove(&What::Room(room));
                }
            }
            "user_deleted" => {
                let user_id = user_deletion::decode_payload(&event.payload)?.user_id;
                self.gone.remove(&What::Account(user_id));
            }
            _ => {}
        }
        Ok(())
    }

    /// The message has this change or a later one. A message that is deleted stays as a row.
    fn message(&mut self, event: &DurableEvent, said: &messages::MessageRecord) -> Result<()> {
        let last = MessagesProjection::last_change(self.state, &said.channel_id, &said.message_id)?;
        self.note(event, last.is_some_and(|last| last >= event.commit_seq));
        Ok(())
    }

    fn note(&mut self, event: &DurableEvent, is_there: bool) {
        if !is_there {
            self.looked.missed.get_or_insert_with(|| (event.commit_seq, event.event_type.clone()));
        }
    }
}
