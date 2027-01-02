//! How long each room keeps its messages.
//!
//! A row for each room that somebody gave a time, and for each breakout room that
//! takes on the time of the voice room it was opened from. A room without a row
//! keeps its messages for a day.
//!
//! **A new time counts for the messages made from then on.** Those from before go
//! by the time that held when they were made. So a row names every time that still
//! matters, each with the moment from which it held.
//!
//! When a message is over is written down with the message (`messages.expires`), by
//! the writer when it stores it. It is stored after every change of the time that was
//! saved before, so it goes by the last one, whatever a clock says that somebody put
//! back. Deleting it then is up to the server.
//!
//! Versions before layout 2 of the database had all this in a file beside it. Until
//! that is taken over ([`take_over`]) nobody knows how long a room without a row
//! keeps its messages: none of them gets an end. When somebody gives a room a time
//! meanwhile, it counts for all messages of that room, unless the file comes back
//! after all: then for those from that moment on.

use crate::command::EventToWrite;
use crate::error::{Result, WabiError};
use crate::import::now_micros;
use crate::projections::channels::{self, ChannelProjection};
use crate::projections::handler::{DurableEvent, Projection};
use crate::store::messages as message_rows;
use crate::store::rows::{self, Table};
use crate::store::{schema, ProjectionState};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const TABLE: &str = "keep_times";
pub const CHANGED: &str = "keep_time_changed";

/// The time of a room that nobody gave one.
pub const WITHOUT_A_CHOICE: &str = "24h";
/// The longest time in milliseconds. Whoever wants longer takes "forever".
const LONGEST: u64 = 365 * 86_400_000;
/// So many times a row names at most; twice as many when they come from the file of
/// an older version and from the time while it was missing.
pub const MOST_TIMES: usize = 2_048;

/// The key of the row that says since when the times are here. No room has an empty
/// name.
const HERE_SINCE: &[u8] = b"";

/// A time, and the moment from which it held.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeepTime {
    pub from_micros: i64,
    /// `live` (never stored), `forever`, or a number with its unit, such as `24h`.
    pub label: String,
}

/// The row of a room.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomTimes {
    /// The oldest first; it holds from 0. None: nobody chose one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub times: Vec<KeepTime>,
    /// The voice room whose time this breakout room takes on, until somebody gives
    /// it one of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follows: Option<String>,
}

/// The milliseconds of a time. `None` for `live` and `forever`, and for what is no
/// time at all.
pub fn timed_ms(label: &str) -> Option<u64> {
    let label = label.trim().to_ascii_lowercase();
    let (number, unit) = label.split_at(label.find(|c: char| c.is_ascii_alphabetic())?);
    let unit = match unit {
        "ms" | "millisecond" | "milliseconds" => 1,
        "s" | "sec" | "secs" | "second" | "seconds" => 1_000,
        "m" | "min" | "mins" | "minute" | "minutes" => 60_000,
        "h" | "hr" | "hrs" | "hour" | "hours" => 3_600_000,
        "d" | "day" | "days" => 86_400_000,
        _ => return None,
    };
    Some(number.parse::<u64>().ok()?.saturating_mul(unit))
}

/// A time as it is stored. `None`: that is no time a room can have.
pub fn canonical_label(label: &str) -> Option<String> {
    let label = label.trim().to_ascii_lowercase();
    match label.as_str() {
        "live" | "forever" => Some(label),
        "never" | "off" => Some("forever".into()),
        _ => timed_ms(&label).is_some_and(|ms| (1..=LONGEST).contains(&ms)).then_some(label),
    }
}

/// The same in the unit of the database.
fn timed_micros(label: &str) -> Option<i64> {
    timed_ms(label).map(|ms| i64::try_from(ms).unwrap_or(i64::MAX).saturating_mul(1_000))
}

impl RoomTimes {
    /// How long the room keeps what is written now.
    pub fn label(&self) -> &str {
        self.times.last().map_or(WITHOUT_A_CHOICE, |time| &time.label)
    }

    /// Each time with the first and the last moment at which it held.
    fn spans(&self) -> impl Iterator<Item = (i64, i64, &str)> {
        let none = self.times.is_empty().then_some((0, i64::MAX, WITHOUT_A_CHOICE));
        let ends = self.times.iter().skip(1).map(|next| next.from_micros - 1).chain([i64::MAX]);
        none.into_iter().chain(self.times.iter().zip(ends).map(|(time, end)| (time.from_micros, end, time.label.as_str())))
    }

    /// Whether a room can have these.
    pub fn is_valid(&self) -> bool {
        self.times.iter().all(|time| canonical_label(&time.label).as_ref() == Some(&time.label))
            && self.times.first().is_none_or(|first| first.from_micros == 0)
            && self.times.windows(2).all(|two| two[0].from_micros < two[1].from_micros)
            && self.times.len() <= 2 * MOST_TIMES
    }

    /// Give the room another time from this moment on. `made` gives the moments at which
    /// its messages were made; it is only asked when the row is full.
    fn give(&mut self, label: &str, at: i64, made: impl FnOnce() -> Result<Vec<i64>>) -> Result<()> {
        if self.times.is_empty() {
            self.times.push(KeepTime { from_micros: 0, label: WITHOUT_A_CHOICE.into() });
        }
        if self.label() == label {
            return Ok(());
        }
        let mut used = vec![true; self.times.len()];
        if self.times.len() >= MOST_TIMES {
            used.fill(false);
            for moment in made()? {
                let later = self.times.partition_point(|time| time.from_micros <= moment);
                used[later.saturating_sub(1)] = true;
            }
        }
        let last = self.times.len() - 1;
        let needed = self.spans().enumerate().map(|(index, (_, to, label))| {
            // Every message from that time is over.
            let over = timed_micros(label).is_some_and(|micros| to.saturating_add(micros) <= at);
            // Messages of a Live room are not stored, so nobody can look for them.
            index == last || !over && (used[index] || label == "live")
        });
        let mut needed = needed.collect::<Vec<_>>().into_iter();
        self.times.retain(|_| needed.next() == Some(true));
        self.times.dedup_by(|next, before| next.label == before.label);
        self.times[0].from_micros = 0;
        self.add(label, at)
    }

    fn add(&mut self, label: &str, at: i64) -> Result<()> {
        if self.times.len() >= MOST_TIMES {
            return Err(refuse("the time of this room was changed too often; delete its older messages first"));
        }
        let before = self.times.last().map_or(0, |time| time.from_micros);
        self.times.push(KeepTime { from_micros: at.max(before + 1), label: label.into() });
        Ok(())
    }

    /// Give it a time while nobody knows how long it kept its messages until now. The
    /// first time of the row is then a guess, the same as what is said last. From the
    /// second on they are what somebody said, also when it is the same again.
    fn give_to_all(&mut self, label: &str, at: i64) -> Result<()> {
        match self.times.first_mut() {
            Some(guess) => guess.label = label.into(),
            None => self.times.push(KeepTime { from_micros: 0, label: label.into() }),
        }
        if self.times.len() > 1 && self.label() == label { Ok(()) } else { self.add(label, at) }
    }

    /// What was given to all, now that it is known how long the room kept its messages
    /// before: what somebody said holds from when they said it.
    fn after(self, before: Option<RoomTimes>) -> RoomTimes {
        let Some(RoomTimes { mut times, .. }) = before else {
            return self.without_repeats();
        };
        if times.is_empty() {
            times.push(KeepTime { from_micros: 0, label: WITHOUT_A_CHOICE.into() });
        }
        let said = self.times.into_iter().skip(1).collect::<Vec<_>>();
        times.retain(|time| said.first().is_none_or(|first| time.from_micros < first.from_micros));
        times.extend(said);
        RoomTimes { times, follows: self.follows }.without_repeats()
    }

    fn without_repeats(mut self) -> RoomTimes {
        self.times.dedup_by(|next, before| next.label == before.label);
        self
    }
}

// ---- The changes -----------------------------------------------------------

#[derive(Serialize, Deserialize)]
enum Change {
    /// Somebody gave the room this time.
    Set { label: String, at_micros: i64 },
    /// The room takes on the time of the one above, from now on also each new one.
    Follow { above: String, at_micros: i64 },
    /// The one above has another time. Nothing, when the room does not follow it
    /// any more.
    AsAbove { above: String, at_micros: i64 },
    /// What an older version kept beside the database.
    TakeOver { rooms: BTreeMap<String, RoomTimes>, at_micros: i64 },
}

fn event(room: &str, change: &Change) -> EventToWrite {
    EventToWrite {
        stream_id: room.to_owned(),
        event_type: CHANGED.to_owned(),
        payload: serde_json::to_vec(change).expect("texts and numbers"),
    }
}

/// Give a room this time ([`canonical_label`]) from this moment on. One that
/// followed another room does not any more.
pub fn set(room: &str, label: &str, at_micros: i64) -> EventToWrite {
    event(room, &Change::Set { label: label.into(), at_micros })
}

/// A new breakout room takes on the time of the voice room `above`.
pub fn follow(room: &str, above: &str, at_micros: i64) -> EventToWrite {
    event(room, &Change::Follow { above: above.into(), at_micros })
}

/// `above` got another time in the same change: also for this room, if it follows it.
pub fn as_above(room: &str, above: &str, at_micros: i64) -> EventToWrite {
    event(room, &Change::AsAbove { above: above.into(), at_micros })
}

/// Take over what an older version kept beside the database, once. Every message
/// that has no end yet gets it: by `rooms`, and from the moment on at which somebody
/// gave the room another time, by that; in a room that is not named there by the time
/// somebody gave it, or else after a day. Messages of a room that was deleted stay as
/// they are.
pub fn take_over(rooms: BTreeMap<String, RoomTimes>, at_micros: i64) -> EventToWrite {
    event("keep-times", &Change::TakeOver { rooms, at_micros })
}

fn refuse(reason: impl Into<String>) -> WabiError {
    WabiError::Validation { command: "keep_time".into(), reason: reason.into() }
}

pub struct KeepTimesProjection;

impl Projection for KeepTimesProjection {
    fn event_type(&self) -> &str {
        CHANGED
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let room = event.stream_id.as_str();
        let change = serde_json::from_slice(&event.payload).map_err(|error| WabiError::Corrupt {
            location: format!("{CHANGED} event"),
            detail: error.to_string(),
        })?;
        if let Change::TakeOver { rooms, at_micros } = change {
            return bring_over(state, rooms, at_micros);
        }
        let mut row = of(state, room)?;
        let (label, at, follows) = match change {
            Change::Set { label, at_micros } => (label, at_micros, None),
            Change::AsAbove { above, .. } if row.follows.as_ref() != Some(&above) => return Ok(()),
            Change::Follow { above, at_micros } | Change::AsAbove { above, at_micros } => {
                (of(state, &above)?.label().to_owned(), at_micros, Some(above))
            }
            Change::TakeOver { .. } => return Ok(()),
        };
        if canonical_label(&label).as_ref() != Some(&label) {
            return Err(refuse(format!("{label:?} is no time a room can have")));
        }
        row.follows = follows;
        if are_here(state)? {
            row.give(&label, at, || {
                state.read(|sql| message_rows::room(sql, room)?.map_or(Ok(Vec::new()), |room| message_rows::made(sql, room)))
            })?;
        } else if let (Some(above), true) = (&row.follows, row.times.is_empty()) {
            // Nobody said anything for the voice room yet, and nothing is known: also
            // nothing about a new breakout room of it.
            if !of(state, above)?.times.is_empty() {
                row.give_to_all(&label, at)?;
            }
        } else {
            row.give_to_all(&label, at)?;
        }
        put(state, room, &row)
    }
}

fn put(state: &ProjectionState, room: &str, row: &RoomTimes) -> Result<()> {
    if room.trim().is_empty() {
        return Err(refuse("a room has a name"));
    }
    state.insert(TABLE, room, serde_json::to_vec(row).expect("texts and numbers"))
}

/// In a database that never had a change there is no room, and so no time that somebody
/// chose for one: they are here from the beginning.
pub(crate) fn begin(state: &ProjectionState, at_micros: i64) -> Result<()> {
    state.insert(TABLE, HERE_SINCE, at_micros.to_string())
}

fn bring_over(state: &ProjectionState, file: BTreeMap<String, RoomTimes>, at_micros: i64) -> Result<()> {
    if are_here(state)? {
        return Err(refuse("the times of the rooms are here already"));
    }
    if !file.values().all(RoomTimes::is_valid) {
        return Err(refuse("these are no times a room can have"));
    }
    let meanwhile = all(state)?;
    let with_the_file = |room: &str, said: &RoomTimes| said.clone().after(file.get(room).cloned());
    let mut rooms = file.clone();
    rooms.extend(meanwhile.iter().map(|(room, said)| (room.clone(), with_the_file(room, said))));
    let is_inside = |room: &str, above: &str| {
        let stored = ChannelProjection::stored_record(state, room).ok().flatten();
        let channel = stored.and_then(|record| channels::decode_stored(&record).ok());
        channel.is_some_and(|channel| channel.parent_id.as_deref() == Some(above))
    };
    let of_breakouts = rooms.iter().filter_map(|(room, row)| {
        let above = row.follows.as_ref().filter(|above| is_inside(room, above))?;
        let times = if file.get(room).is_some_and(|own| !own.times.is_empty()) {
            // Its own times count, never those of the voice room: a time without a message in
            // its room was dropped there, and the one after it took its place. Only what was
            // said for the voice room while the file was missing did not reach it.
            with_the_file(room, meanwhile.get(above)?).times
        } else {
            // It was opened while the file was missing: it had the time of its voice room from
            // its first moment on.
            rooms.get(above)?.times.clone()
        };
        Some((room.clone(), times))
    });
    for (room, times) in of_breakouts.collect::<Vec<_>>() {
        rooms.entry(room).or_default().times = times;
    }
    // A computer can start with a clock that is far behind. The last change was not later
    // than now, so no message from before it counts as one from the future.
    let last_change = state.read(|sql| schema::read_about::<i64>(sql, schema::LATEST_TIME))?;
    let now = last_change.map_or(at_micros, |last| last.max(at_micros));
    state.write(|sql| {
        for (room, span) in message_rows::rooms(sql)? {
            let nobody_chose = RoomTimes::default();
            let row = match rooms.get(&room) {
                Some(row) => row,
                None if rows::get(sql, Table::Channels, room.as_bytes())?.is_some() => &nobody_chose,
                None => continue,
            };
            for (from, to, label) in row.spans() {
                if let Some(micros) = timed_micros(label) {
                    message_rows::let_expire(sql, span, (from, to), now, micros)?;
                }
            }
        }
        Ok(())
    })?;
    rooms.iter().try_for_each(|(room, row)| put(state, room, row))?;
    begin(state, at_micros)
}

/// A room was deleted. The ones that followed it keep the time they have.
pub(super) fn forget(state: &ProjectionState, room: &str) -> Result<()> {
    state.remove(TABLE, room.as_bytes())?;
    for follower in followers(state, room)? {
        let row = of(state, &follower)?;
        put(state, &follower, &RoomTimes { follows: None, ..row })?;
    }
    Ok(())
}

/// When a message is over that is stored now. `None`: when somebody deletes it.
pub(super) fn end_of_new(state: &ProjectionState, room: &str, created: i64) -> Result<Option<i64>> {
    let row = of(state, room)?;
    if row.times.is_empty() && !are_here(state)? {
        return Ok(None);
    }
    // In a chat that somebody deleted while the clock was ahead, a new message gets a
    // date after that (`now_in` of the server). Its time begins now all the same.
    let from = created.min(now_micros());
    Ok(timed_micros(row.label()).map(|micros| from.saturating_add(micros)))
}

// ---- Reading ---------------------------------------------------------------

pub(super) fn decode(key: &[u8], value: &[u8]) -> Result<RoomTimes> {
    let corrupt = |detail: String| WabiError::Corrupt { location: TABLE.into(), detail };
    if key == HERE_SINCE {
        let since = std::str::from_utf8(value).ok().and_then(|since| since.parse::<i64>().ok());
        return since.map(|_| RoomTimes::default()).ok_or_else(|| corrupt("since when they are here".into()));
    }
    let row: RoomTimes = serde_json::from_slice(value).map_err(|error| corrupt(error.to_string()))?;
    if row.is_valid() { Ok(row) } else { Err(corrupt("no times a room can have".into())) }
}

fn row(state: &ProjectionState, room: &str) -> Result<Option<RoomTimes>> {
    if room.is_empty() {
        return Ok(None);
    }
    state.get(TABLE, room.as_bytes())?.map(|value| decode(room.as_bytes(), &value)).transpose()
}

/// Whether the times are in the database. `false` until [`take_over`].
pub fn are_here(state: &ProjectionState) -> Result<bool> {
    Ok(state.get(TABLE, HERE_SINCE)?.is_some())
}

/// How long a room keeps its messages, and did before.
pub fn of(state: &ProjectionState, room: &str) -> Result<RoomTimes> {
    Ok(row(state, room)?.unwrap_or_default())
}

/// Every room that has a row.
pub fn all(state: &ProjectionState) -> Result<BTreeMap<String, RoomTimes>> {
    let mut found = BTreeMap::new();
    state.try_prefix_scan(TABLE, b"", |key, value| {
        let row = decode(key, value)?;
        if key != HERE_SINCE {
            found.insert(String::from_utf8_lossy(key).into_owned(), row);
        }
        Ok(())
    })?;
    Ok(found)
}

/// The breakout rooms that take on the time of this one, in the order of their names.
pub fn followers(state: &ProjectionState, above: &str) -> Result<Vec<String>> {
    let all = all(state)?.into_iter();
    Ok(all.filter_map(|(room, row)| (row.follows.as_deref() == Some(above)).then_some(room)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::Channel;
    use crate::projections::channels::ChannelProjection;
    use crate::projections::message_lookup::tests::{put as put_message, record};
    use crate::projections::messages::{self, MessageRecord, MessagesProjection, Over};

    const DAY: i64 = 86_400_000_000;

    fn times(of: &[(i64, &str)]) -> Vec<KeepTime> {
        of.iter().map(|&(from_micros, label)| KeepTime { from_micros, label: label.into() }).collect()
    }

    fn apply(state: &ProjectionState, event: EventToWrite) -> Result<()> {
        let EventToWrite { stream_id, event_type, payload } = event;
        let event = DurableEvent { commit_seq: 1, stream_id, event_type, payload };
        match event.event_type.as_str() {
            CHANGED => KeepTimesProjection.apply(&event, state),
            "channel_created" | "channel_deleted" => ChannelProjection.apply(&event, state),
            _ => MessagesProjection.apply(&event, state),
        }
    }

    fn change(state: &ProjectionState, event: EventToWrite) {
        apply(state, event).unwrap();
    }

    /// Tables of a server that has always had the times in the database.
    fn ready() -> ProjectionState {
        let state = ProjectionState::new();
        change(&state, take_over(BTreeMap::new(), 0));
        state
    }

    fn made(room: &str, id: &str, created_at_micros: i64) -> MessageRecord {
        MessageRecord { created_at_micros, ..record(room, id) }
    }

    fn room(id: &str) -> EventToWrite {
        let payload = serde_json::to_vec(&Channel::new(id, id, 1)).unwrap();
        EventToWrite { stream_id: id.into(), event_type: "channel_created".into(), payload }
    }

    /// The ids of what is over at this moment.
    fn over(state: &ProjectionState, now: i64) -> Vec<String> {
        let mut ids: Vec<_> = MessagesProjection::over(state, None, now, usize::MAX).unwrap();
        ids.sort_by(|a, b| a.message_id.cmp(&b.message_id));
        ids.into_iter().map(|over| over.message_id).collect()
    }

    /// What the version before found by asking, for each time, which of its messages
    /// are old enough: first and last moment for each of them.
    fn ranges_before(times: &[KeepTime], now: i64) -> Vec<(i64, i64)> {
        times
            .iter()
            .enumerate()
            .filter_map(|(index, time)| {
                let duration = timed_ms(&time.label)? as i64 * 1_000;
                let end = times.get(index + 1).map_or(i64::MAX, |next| next.from_micros.saturating_sub(1));
                let through = end.min(now.saturating_sub(duration));
                (through >= time.from_micros).then_some((time.from_micros, through))
            })
            .collect()
    }

    /// The messages that were there before the times came into the database go at the same
    /// moment as before.
    #[test]
    fn a_message_is_over_when_it_was_over_before() {
        const S: i64 = 1_000_000;
        let histories = [
            times(&[(0, "24h")]),
            times(&[(0, "forever")]),
            times(&[(0, "live")]),
            times(&[(0, "24h"), (5 * S, "5s")]),
            times(&[(0, "24h"), (2 * S, "5s"), (4 * S, "forever"), (6 * S, "1250ms"), (8 * S, "live"), (9 * S, "1h")]),
            times(&[(0, "forever"), (1, "1s"), (2, "2s"), (3 * S, "24h")]),
        ];
        let moments: Vec<i64> = (0..22).map(|half| half * S / 2).chain([1, 2, 3, 2 * S - 1, 4 * S + 1]).collect();
        for history in histories {
            let row = RoomTimes { times: history.clone(), follows: None };
            assert!(row.is_valid());
            let state = ProjectionState::new();
            for (n, &at) in moments.iter().enumerate() {
                put_message(&state, made("room", &format!("before-{n:02}"), at));
            }
            change(&state, take_over(BTreeMap::from([("room".to_owned(), row)]), 30 * S));
            let mut nows: Vec<i64> = (0..60).map(|half| half * S / 2).collect();
            nows.extend(moments.iter().flat_map(|at| [at + DAY - 1, at + DAY, at + 3_600 * S, at + 1_250_000]));
            for now in nows {
                let before = ranges_before(&history, now);
                let gone = |at: i64| before.iter().any(|&(from, to)| (from..=to).contains(&at));
                let gone = moments.iter().enumerate().filter(|(_, at)| gone(**at));
                let ids: Vec<String> = gone.map(|(n, _)| format!("before-{n:02}")).collect();
                assert_eq!(over(&state, now), ids, "{history:?} at {now}");
            }
        }
    }

    #[test]
    fn a_new_time_counts_for_the_messages_made_from_then_on() {
        let state = ready();
        let send = |id: &str, at| change(&state, messages::created(&made("room", id, at)));
        send("a day", 1_000);
        change(&state, set("room", "forever", 2_000));
        send("for ever", 2_000);
        change(&state, set("room", "5s", 3_000));
        send("five seconds", 3_000);
        // Stored after the change, and somebody put the clock back in between.
        send("clock put back", 2_500);
        assert_eq!(of(&state, "room").unwrap().times, times(&[(0, "24h"), (2_000, "forever"), (3_000, "5s")]));
        assert_eq!(over(&state, 5_002_499), Vec::<String>::new());
        assert_eq!(over(&state, 5_002_999), ["clock put back"]);
        assert_eq!(over(&state, 5_003_000), ["clock put back", "five seconds"]);
        assert_eq!(over(&state, i64::MAX), ["a day", "clock put back", "five seconds"]);
        // The same time again changes nothing, and an edit no end.
        change(&state, set("room", "5s", 9_000));
        assert_eq!(of(&state, "room").unwrap().times.len(), 3);
        change(&state, messages::edited("room", "five seconds", "other words", 9_000));
        assert_eq!(over(&state, 5_003_000), ["clock put back", "five seconds"]);
        // Another room is asked for alone.
        change(&state, messages::created(&made("other", "elsewhere", 0)));
        let found = MessagesProjection::over(&state, Some("other"), DAY, 9).unwrap();
        assert_eq!(found, [Over { room: "other".into(), message_id: "elsewhere".into(), created_at_micros: 0 }]);
        assert_eq!(MessagesProjection::over(&state, Some("never seen"), DAY, 9).unwrap(), []);
        assert_eq!(MessagesProjection::over(&state, None, i64::MAX, 1).unwrap().len(), 1, "not more than asked for");
    }

    /// In a chat that somebody deleted while the clock was ahead, new messages get a date
    /// after that.
    #[test]
    fn a_date_in_the_future_makes_no_time_longer() {
        let state = ready();
        change(&state, set("room", "5s", 1));
        change(&state, messages::created(&made("room", "ahead", now_micros() + DAY)));
        assert_eq!(over(&state, now_micros() + 5_000_000), ["ahead"]);

        let state = ProjectionState::new();
        put_message(&state, made("room", "ahead", 2 * DAY));
        change(&state, take_over([("room".to_owned(), RoomTimes { times: times(&[(0, "5s")]), follows: None })].into(), DAY));
        assert_eq!(over(&state, DAY + 4_999_999), Vec::<String>::new());
        assert_eq!(over(&state, DAY + 5_000_000), ["ahead"]);
    }

    #[test]
    fn a_breakout_room_takes_on_the_time_until_it_has_its_own() {
        let state = ready();
        let label = |room: &str| of(&state, room).unwrap().label().to_owned();
        change(&state, set("voice", "1h", 10));
        for room in ["one", "two", "three"] {
            change(&state, follow(room, "voice", 20));
        }
        assert_eq!(of(&state, "one").unwrap(), RoomTimes {
            times: times(&[(0, "24h"), (20, "1h")]),
            follows: Some("voice".into()),
        });
        assert_eq!(followers(&state, "voice").unwrap(), ["one", "three", "two"]);
        // One got its own time just before the voice room got another.
        change(&state, set("two", "5s", 30));
        change(&state, set("voice", "forever", 40));
        for room in ["one", "two", "three"] {
            change(&state, as_above(room, "voice", 40));
        }
        assert_eq!(["one", "two", "three"].map(label), ["forever", "5s", "forever"]);
        assert_eq!(followers(&state, "voice").unwrap(), ["one", "three"]);
        // With the voice room goes the following, not the time.
        let delete = |id: &str| {
            let payload = format!(r#"{{"channel_id":"{id}"}}"#).into_bytes();
            change(&state, EventToWrite { stream_id: id.into(), event_type: "channel_deleted".into(), payload });
        };
        change(&state, room("three"));
        delete("three");
        delete("voice");
        assert_eq!(of(&state, "three").unwrap(), RoomTimes::default());
        assert_eq!(of(&state, "voice").unwrap(), RoomTimes::default());
        assert_eq!((label("one"), followers(&state, "voice").unwrap()), ("forever".into(), vec![]));
    }

    /// A server that misses its old file must not take a room that keeps everything
    /// for one that keeps a day.
    #[test]
    fn until_the_times_are_here_no_message_gets_an_end() {
        let state = ProjectionState::new();
        for id in ["kept", "asked for", "deleted room"] {
            put_message(&state, made(id, id, 5));
        }
        change(&state, room("asked for"));
        change(&state, messages::created(&made("kept", "meanwhile", 6)));
        assert!(!are_here(&state).unwrap());
        assert_eq!(over(&state, i64::MAX), Vec::<String>::new());

        let rooms = BTreeMap::from([
            ("kept".to_owned(), RoomTimes { times: times(&[(0, "forever"), (6, "5s")]), follows: None }),
            ("child".to_owned(), RoomTimes { times: vec![], follows: Some("kept".into()) }),
        ]);
        // One that cannot be is refused, and nothing of it is there.
        for wrong in [&[(0, "0s")][..], &[(0, "soon")], &[(1, "5s")], &[(0, "5s"), (0, "1h")], &[(0, "Never")]] {
            let mut rooms = rooms.clone();
            rooms.insert("wrong".into(), RoomTimes { times: times(wrong), follows: None });
            assert!(apply(&state, take_over(rooms, 9)).is_err(), "{wrong:?}");
            assert!(!are_here(&state).unwrap());
        }
        change(&state, take_over(rooms.clone(), 9));
        assert!(are_here(&state).unwrap());
        assert_eq!(all(&state).unwrap(), rooms);
        assert_eq!(over(&state, 5_000_006), ["meanwhile"]);
        // A room without a time keeps a day; what a deleted one left stays.
        assert_eq!(over(&state, i64::MAX), ["asked for", "meanwhile"]);
        change(&state, messages::created(&made("nobody chose", "one more", 5)));
        assert_eq!(over(&state, 5 + DAY), ["asked for", "meanwhile", "one more"]);
        assert!(apply(&state, take_over(rooms, 10)).is_err(), "only once");
    }

    /// Whoever goes on without the old file says first which rooms keep what they have.
    #[test]
    fn a_time_given_before_they_are_here_counts_for_all_messages_of_the_room() {
        let state = ProjectionState::new();
        for id in ["voice", "breakout", "named", "nobody spoke"] {
            change(&state, room(id));
            put_message(&state, made(id, id, 5));
        }
        change(&state, set("voice", "5s", 6));
        change(&state, follow("breakout", "voice", 6));
        change(&state, messages::created(&made("voice", "for five seconds", 7)));
        for label in ["forever", "forever"] {
            change(&state, set("voice", label, 8));
            change(&state, as_above("breakout", "voice", 8));
            change(&state, set("named", label, 8));
        }
        change(&state, messages::created(&made("named", "for ever", 9)));
        let since_then = [(0, "forever"), (6, "5s"), (8, "forever")];
        assert_eq!(of(&state, "voice").unwrap(), RoomTimes { times: times(&since_then), follows: None });
        assert_eq!(of(&state, "breakout").unwrap(), RoomTimes { times: times(&since_then), follows: Some("voice".into()) });
        assert_eq!(over(&state, i64::MAX), ["for five seconds"], "it was sent with that");
        assert!(apply(&state, set("voice", "soon", 9)).is_err());

        // The file came back after all. It names one of the rooms: there each message
        // goes by what held when it was made.
        let file = BTreeMap::from([("named".to_owned(), RoomTimes { times: times(&[(0, "2h"), (4, "1h"), (9, "5s")]), follows: None })]);
        change(&state, take_over(file, 10));
        assert_eq!(over(&state, i64::MAX), ["for five seconds", "named", "nobody spoke"]);
        assert_eq!(of(&state, "named").unwrap().times, times(&[(0, "2h"), (4, "1h"), (8, "forever")]));
        change(&state, set("voice", "1h", 11));
        assert_eq!(of(&state, "voice").unwrap().times, [times(&since_then), times(&[(11, "1h")])].concat(), "from now on as ever");
    }

    /// Only one of the two is in the file, or was spoken of while it was missing.
    #[test]
    fn a_breakout_room_and_its_voice_room_find_each_other_when_the_file_comes_back() {
        let state = ProjectionState::new();
        let breakout = |id: &str, above: &str| {
            let channel = Channel { parent_id: Some(above.into()), ..Channel::new(id, id, 1) };
            EventToWrite { payload: serde_json::to_vec(&channel).unwrap(), ..room(id) }
        };
        for id in ["quiet voice", "voice"] {
            change(&state, room(id));
        }
        for (id, above) in [("in the file", "voice"), ("new", "quiet voice"), ("moved out", "elsewhere")] {
            change(&state, breakout(id, above));
        }
        put_message(&state, made("in the file", "from before", 5));
        change(&state, set("voice", "5s", 6));
        change(&state, follow("new", "quiet voice", 6));
        assert_eq!(of(&state, "new").unwrap(), RoomTimes { times: vec![], follows: Some("quiet voice".into()) });
        change(&state, messages::created(&made("new", "of nobody's choice", 7)));

        let row = |label: &str, follows: Option<&str>| RoomTimes { times: times(&[(0, label)]), follows: follows.map(String::from) };
        let file = [
            ("voice", row("forever", None)),
            ("quiet voice", row("forever", None)),
            ("in the file", row("forever", Some("voice"))),
            ("moved out", row("forever", Some("voice"))),
        ];
        change(&state, take_over(file.map(|(room, row)| (room.to_owned(), row)).into(), 10));
        let label = |room: &str| of(&state, room).unwrap().label().to_owned();
        assert_eq!(["voice", "in the file", "moved out", "new"].map(label), ["5s", "5s", "forever", "forever"]);
        assert_eq!(over(&state, i64::MAX), Vec::<String>::new(), "both were written while the room kept everything");
        assert_eq!(followers(&state, "voice").unwrap(), ["in the file", "moved out"]);
    }

    /// Older versions dropped a time when no message of that room was from it, and let the
    /// next one begin where it had begun. So the two rooms can have other times in the file.
    #[test]
    fn a_breakout_room_keeps_the_times_it_has_in_the_file() {
        for said_meanwhile in [false, true] {
            let state = ProjectionState::new();
            change(&state, room("voice"));
            let breakout = Channel { parent_id: Some("voice".into()), ..Channel::new("breakout", "breakout", 1) };
            change(&state, EventToWrite { payload: serde_json::to_vec(&breakout).unwrap(), ..room("breakout") });
            for (id, at) in [("kept", 5), ("for an hour", 25), ("kept too", 35)] {
                put_message(&state, made("breakout", id, at));
            }
            let file = BTreeMap::from([
                ("voice".to_owned(), RoomTimes { times: times(&[(0, "1h"), (30, "forever")]), follows: None }),
                ("breakout".to_owned(), RoomTimes {
                    times: times(&[(0, "forever"), (20, "1h"), (31, "forever")]),
                    follows: Some("voice".into()),
                }),
            ]);
            let mut expected = file["breakout"].times.clone();
            if said_meanwhile {
                change(&state, set("voice", "5s", 40));
                expected.extend(times(&[(40, "5s")]));
            }
            change(&state, take_over(file.clone(), 50));
            assert_eq!(over(&state, i64::MAX), ["for an hour"]);
            assert_eq!(of(&state, "breakout").unwrap(), RoomTimes { times: expected, follows: Some("voice".into()) });
            assert_eq!(of(&state, "voice").unwrap().times[..2], file["voice"].times);
        }
    }

    #[test]
    fn a_clock_that_is_behind_ends_no_message_before_its_time() {
        let state = ProjectionState::new();
        for (id, at) in [("yesterday", 9 * DAY), ("today", 10 * DAY), ("from the future", 20 * DAY)] {
            put_message(&state, made("room", id, at));
        }
        state.write(|sql| Ok(schema::write_about(sql, schema::LATEST_TIME, 10 * DAY + 5).unwrap())).unwrap();
        let week = RoomTimes { times: times(&[(0, "7d")]), follows: None };
        change(&state, take_over([("room".to_owned(), week)].into(), DAY));
        assert_eq!(over(&state, 16 * DAY - 1), Vec::<String>::new());
        assert_eq!(over(&state, 16 * DAY), ["yesterday"]);
        assert_eq!(over(&state, 17 * DAY), ["today", "yesterday"]);
        assert_eq!(over(&state, 17 * DAY + 5), ["from the future", "today", "yesterday"]);
    }

    #[test]
    fn a_time_given_once_before_they_are_here_is_the_only_one_of_the_room() {
        let state = ProjectionState::new();
        change(&state, room("lobby"));
        change(&state, set("lobby", "1h", 6));
        assert_eq!(of(&state, "lobby").unwrap().times, times(&[(0, "1h"), (6, "1h")]));
        change(&state, take_over(BTreeMap::new(), 10));
        assert_eq!(of(&state, "lobby").unwrap().times, times(&[(0, "1h")]));
    }

    #[test]
    fn a_room_can_have_these_also_when_it_was_changed_as_often_as_possible() {
        let label = |n: i64| if n % 2 == 0 { "1h" } else { "2h" };
        let most = MOST_TIMES as i64;
        let mut row = RoomTimes::default();
        (1..most).for_each(|at| row.give_to_all(label(at), most + at).unwrap());
        assert!(row.give_to_all(label(most), 2 * most).is_err(), "enough");
        let file = (0..most).map(|at| KeepTime { from_micros: at, label: label(at).into() }).collect();
        let mut both = row.after(Some(RoomTimes { times: file, follows: None }));
        assert!(both.is_valid() && both.times.len() > MOST_TIMES);
        both.give("3h", 4 * most, || Ok(Vec::new())).unwrap();
        assert_eq!(both.times, times(&[(0, label(most - 1)), (4 * most, "3h")]));
    }

    #[test]
    fn times_that_no_message_needs_any_more_go() {
        let nobody_asks = || unreachable!("the row is not full");
        let mut row = RoomTimes::default();
        for (label, at) in [("5s", 10), ("live", 20), ("forever", 30), ("1h", 5_000_019)] {
            row.give(label, at, nobody_asks).unwrap();
        }
        // The last message with five seconds was made at 19.
        let mut without = vec![(0, "24h"), (20, "live"), (30, "forever"), (5_000_019, "1h")];
        assert_eq!(row.times, times(&without));
        row.give("forever", 5_000_020, nobody_asks).unwrap();
        without.push((5_000_020, "forever"));
        assert_eq!(row.times, times(&without));
        let mut a_moment_before = row.clone();
        a_moment_before.give("5s", DAY + 18, nobody_asks).unwrap();
        assert_eq!(a_moment_before.times[0], times(&[(0, "24h")])[0]);
        // Without the hour, two of the same stand beside each other: they are one.
        row.give("5s", DAY + 19, nobody_asks).unwrap();
        assert_eq!(row.times, times(&[(0, "live"), (30, "forever"), (DAY + 19, "5s")]));
        // A clock that went back.
        row.give("2h", 5, nobody_asks).unwrap();
        assert_eq!(row.times[2..], times(&[(DAY + 19, "5s"), (DAY + 20, "2h")]));
        assert!(row.is_valid());
    }

    #[test]
    fn a_full_row_makes_room_where_no_message_is() {
        let state = ready();
        let full: Vec<(i64, &str)> =
            (0..MOST_TIMES as i64).map(|n| (n * 10, if n % 2 == 0 { "forever" } else { "live" })).collect();
        put(&state, "room", &RoomTimes { times: times(&full), follows: None }).unwrap();
        change(&state, messages::created(&made("room", "in the second", 25)));
        change(&state, set("room", "1h", 1_000_000));
        // The Live ones stay, and beside each other they are one.
        assert_eq!(
            of(&state, "room").unwrap().times,
            times(&[(0, "live"), (20, "forever"), (30, "live"), (1_000_000, "1h")])
        );

        let mut full = full;
        full.iter_mut().for_each(|time| time.1 = if time.0 % 20 == 0 { "forever" } else { "1h" });
        put(&state, "busy", &RoomTimes { times: times(&full), follows: None }).unwrap();
        for (n, time) in full.iter().enumerate() {
            put_message(&state, made("busy", &format!("{n}"), time.0));
        }
        let before = of(&state, "busy").unwrap();
        assert!(apply(&state, set("busy", "5s", 1_000_000)).is_err(), "each of them still has a message");
        assert_eq!(of(&state, "busy").unwrap(), before);
    }

    #[test]
    fn only_real_times_are_taken() {
        for (label, ms) in [
            ("1250ms", Some(1_250)),
            ("5s", Some(5_000)),
            (" 1H ", Some(3_600_000)),
            ("7 days", None),
            ("7days", Some(604_800_000)),
            ("live", None),
            ("forever", None),
            ("", None),
            ("5", None),
            ("s", None),
            ("-5s", None),
            ("18446744073709551615d", Some(u64::MAX)),
        ] {
            assert_eq!(timed_ms(label), ms, "{label}");
        }
        for (label, stored) in [
            (" 24H", Some("24h")),
            ("never", Some("forever")),
            ("Off", Some("forever")),
            ("live", Some("live")),
            ("365d", Some("365d")),
            ("366d", None),
            ("0s", None),
            ("soon", None),
            ("", None),
        ] {
            assert_eq!(canonical_label(label).as_deref(), stored, "{label}");
        }
        let state = ready();
        for label in ["0s", "soon", "never", "1H", "366d"] {
            assert!(apply(&state, set("room", label, 1)).is_err(), "{label}");
        }
        assert!(apply(&state, set(" ", "1h", 1)).is_err());
        assert_eq!(all(&state).unwrap(), BTreeMap::new());
    }

    #[test]
    fn a_row_that_cannot_be_read_is_an_error_and_never_a_day() {
        let state = ready();
        for value in [&b"{"[..], br#"{"times":[{"fromMicros":5,"label":"1h"}]}"#, br#"{"times":[],"more":1}"#] {
            state.insert(TABLE, "room", value).unwrap();
            assert!(of(&state, "room").is_err());
            assert!(all(&state).is_err());
            assert!(apply(&state, set("room", "1h", 1)).is_err());
            assert!(apply(&state, messages::created(&made("room", "m", 1))).is_err());
        }
        change(&state, messages::created(&made("other", "m", 1)));
    }
}
