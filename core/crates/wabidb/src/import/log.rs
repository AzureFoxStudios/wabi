//! The log of older versions: every change they saved, encrypted, in one file
//! per stream, and an index that names the changes. Only for reading.
//!
//! - `global/commit-index/00000000.widx`, `00000001.widx`, …: one entry for each
//!   change, with its number and the places of its events.
//! - `streams/<kind>/<stream>/events/00000000.wseg`, …: the events. Each record
//!   has a header of 48 bytes, the encrypted event, and zeros up to a multiple of
//!   16 bytes. The key is made from the stream's id and the root key.
//!
//! An event that no entry names was never confirmed to anybody: the change failed, or the
//! server stopped before it was saved. Or the entry is missing ([`Log::gaps`]). It
//! does not come over, and it is only read to see what the saved tables have of it
//! ([`Log::each_unnamed`]).

use crate::error::{Result, WabiError};
use crate::projections::handler::DurableEvent;
use crate::store::writer::LatestTime;
use crate::stream_identity::stream_id_hash;
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io::{BufReader, ErrorKind, Read, Seek, SeekFrom};
use std::ops::{Range, RangeInclusive};
use std::path::{Path, PathBuf};

pub(super) struct Log {
    /// Every change, by number.
    commits: Vec<Commit>,
    /// The places of all their events, one change after the other.
    places: Vec<Place>,
    streams: HashMap<[u8; 16], Vec<Stream>>,
    /// Changes that the operator told the server to leave out
    /// (`global/quarantine.json`).
    left_out: BTreeSet<u64>,
    /// Where the index itself shows that a part of it is missing. Most files do not
    /// say how many entries they had; see [`Log::gaps`].
    pub(super) holes: Vec<Hole>,
    /// The numbers of its files that have no change in them, and nothing that is damaged. The
    /// older version made a file at the first write after a start, when the events were on the
    /// disk, and saved its head before the first entry. When the power went in between, or the
    /// disk was full, nothing is missing; when a copy broke off, something is.
    empty: BTreeSet<u32>,
    root_key: [u8; 32],
    open: HashMap<PathBuf, File>,
}

/// A part of the index is missing, or cannot be read.
pub(super) struct Hole {
    pub(super) what: String,
    /// The next change that is there again; `None` when the index ends here.
    pub(super) before: Option<u64>,
    /// How many changes it is, at least.
    pub(super) missing: u64,
}

#[derive(Clone, Copy)]
struct Commit {
    seq: u64,
    /// When it was, in microseconds since 1970.
    at: i64,
    first: usize,
    events: u32,
    /// The file of the index that names it.
    file: u32,
}

#[derive(Clone, Copy, PartialEq)]
struct Place {
    /// The first 16 bytes of the hash of the stream's id.
    stream: [u8; 16],
    segment: u64,
    offset: u32,
    length: u32,
    /// The first 8 bytes of the hash of the encrypted event.
    hash: Option<[u8; 8]>,
}

struct Stream {
    id: String,
    folder: PathBuf,
}

/// Whether the root key is the one the log was written with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum KeyFits {
    Yes,
    No,
    /// There is nothing to try it on, or too little of it can be read.
    Unknown,
}

impl Log {
    pub(super) fn open(data_dir: &Path, root_key: &[u8; 32]) -> Result<Self> {
        let Index { mut commits, places, holes, empty } = read_index(&data_dir.join("global").join("commit-index"))?;
        let mut holes: Vec<Hole> = holes
            .into_iter()
            .map(|(what, entries, missing)| Hole { what, before: commits.get(entries).map(|commit| commit.seq), missing })
            .collect();
        // They are in order already. If a number is there twice, the later entry
        // counts, as it always did.
        commits.sort_by_key(|commit| commit.seq);
        // No number was ever given to two changes. So these files are from two copies that went
        // on by themselves, and what the other one says is not in this log any more.
        let events = |commit: &Commit| &places[commit.first..][..commit.events as usize];
        holes.extend(commits.windows(2).filter_map(|pair| {
            let [one, other] = pair else { return None };
            (one.seq == other.seq && events(one) != events(other)).then(|| Hole {
                what: format!("change {} is in it twice, and not the same", one.seq),
                before: Some(one.seq + 1),
                missing: 1,
            })
        }));
        commits.dedup_by(|later, kept| later.seq == kept.seq && {
            *kept = *later;
            true
        });
        Ok(Self {
            commits,
            places,
            streams: find_streams(&data_dir.join("streams")),
            left_out: read_left_out(data_dir)?,
            holes,
            empty,
            root_key: *root_key,
            open: HashMap::new(),
        })
    }

    /// The number of the first change, when there is one.
    pub(super) fn first(&self) -> Option<u64> {
        self.commits.first().map(|commit| commit.seq)
    }

    /// The number of the last change; 0 when there is none.
    pub(super) fn newest(&self) -> u64 {
        self.commits.last().map_or(0, |commit| commit.seq)
    }

    /// Whether the index names every change up to this one. A number that is missing in the
    /// middle of a file was given to a change that failed; between two files nobody can tell.
    pub(super) fn names_all_up_to(&self, seq: u64) -> bool {
        let follows = |pair: &[Commit]| {
            let [before, next] = pair else { return true };
            before.seq >= seq || next.seq == before.seq + 1 || next.file == before.file
        };
        self.first() == Some(1) && self.newest() >= seq && self.commits.windows(2).all(follows)
    }

    /// Whether not even a change that failed is missing between the first and the last one.
    pub(super) fn names_every_number(&self) -> bool {
        self.first() == Some(1) && self.newest() == self.commits.len() as u64
    }

    /// Whether the number of a change that failed is missing up to this one.
    pub(super) fn skips_a_number_up_to(&self, seq: u64) -> bool {
        let named = self.commits.partition_point(|commit| commit.seq <= seq);
        (named as u64) < seq.min(self.newest())
    }

    /// The last number up to this one of which nothing at all is there. Not in the middle of a
    /// file: many changes failed before they wrote anything, when the server refused them. And not
    /// one with an event that is cut off: nobody ever got an answer to it.
    pub(super) fn missing_up_to(&self, streams: &Streams, seq: u64) -> Option<u64> {
        let before = std::iter::once(None).chain(self.commits.iter().map(Some));
        let missing = before.zip(&self.commits).filter_map(|(before, next)| {
            if before.is_some_and(|before| before.file == next.file) {
                return None;
            }
            let numbers = before.map_or(1, |before| before.seq + 1)..next.seq.min(seq.saturating_add(1));
            numbers.rev().find(|number| !streams.unnamed.contains_key(number) && !streams.cut_off.contains(number))
        });
        missing.last()
    }

    /// The highest number of a change that the operator had left out; 0 when there is none.
    pub(super) fn last_left_out(&self) -> u64 {
        self.left_out.last().copied().unwrap_or(0)
    }

    /// The first file of the index without a change in it that can lack one after `seq`. When a
    /// later file goes on with the change behind `seq`, or an earlier one, it cannot.
    pub(super) fn empty_file_after(&self, seq: u64) -> Option<String> {
        let named = self.commits.partition_point(|commit| commit.seq <= seq.saturating_add(1));
        let last_file = named.checked_sub(1).map_or(0, |last| self.commits[last].file);
        self.empty.range(last_file..).next().map(|number| index_name(u64::from(*number)))
    }

    /// When this change was, in microseconds since 1970, if the index names it.
    pub(super) fn time_of(&self, seq: u64) -> Option<i64> {
        let at = self.commits.binary_search_by_key(&seq, |commit| commit.seq).ok()?;
        Some(self.commits[at].at)
    }

    /// The latest time among the last changes (`LatestTime`).
    pub(super) fn latest_time(&self) -> Option<i64> {
        let last = self.commits.iter().rev().take(LatestTime::CHANGES as usize);
        last.map(|commit| commit.at).filter(|at| LatestTime::PLAUSIBLE.contains(at)).max()
    }

    /// Whether a part of the index is missing that had changes after `seq`.
    pub(super) fn lacks_some_after(&self, seq: u64, hole: &Hole) -> bool {
        match hole.before {
            Some(next) => next > seq + 1,
            None => self.newest() + hole.missing > seq,
        }
    }

    /// Every change with one of these numbers, in order, with its number and its events; or
    /// with what is wrong when one of them is missing or damaged.
    pub(super) fn each_commit(
        &mut self,
        numbers: RangeInclusive<u64>,
        mut each: impl FnMut(u64, Result<Vec<DurableEvent>>) -> Result<()>,
    ) -> Result<()> {
        let from = self.commits.partition_point(|commit| commit.seq < *numbers.start());
        let to = self.commits.partition_point(|commit| commit.seq <= *numbers.end());
        for index in from..to {
            let Commit { seq, first, events: count, .. } = self.commits[index];
            if self.left_out.contains(&seq) {
                tracing::warn!("change {seq} is left out, as global/quarantine.json says");
                continue;
            }
            let places = first..first + count as usize;
            each(seq, places.map(|place| self.event_at(seq, self.places[place])).collect())?;
        }
        Ok(())
    }

    fn event_at(&mut self, seq: u64, place: Place) -> Result<DurableEvent> {
        #[derive(serde::Deserialize)]
        struct Envelope {
            event_type: String,
            stream_id: String,
            payload: Vec<u8>,
        }
        let mut found = self.records_at(seq, &place)?;
        let (Some((id, record)), true) = (found.pop(), found.is_empty()) else {
            return Err(unreadable(seq, "one of its events is missing, or is there twice"));
        };
        let text = record
            .decrypt(&self.root_key, &id, seq)
            .ok_or_else(|| unreadable(seq, "one of its events does not open with the root key"))?;
        let Envelope { event_type, stream_id, payload } = serde_json::from_slice(&text)
            .map_err(|error| unreadable(seq, &format!("one of its events cannot be read: {error}")))?;
        Ok(DurableEvent { commit_seq: seq, stream_id, event_type, payload })
    }

    /// The records at a place that belong to change `seq`, each with the id of
    /// its stream. There is one, unless something is wrong: a stream can have
    /// two folders, but an event is only in one of them.
    fn records_at(&mut self, seq: u64, place: &Place) -> Result<Vec<(String, Record)>> {
        let mut found = Vec::new();
        for stream in self.streams.get(&place.stream).into_iter().flatten() {
            let path = stream.folder.join(format!("{:08}.wseg", place.segment));
            if let Some(record) = read_record(&mut self.open, path, place)? {
                if record.seq() == seq && record.stream() == place.stream {
                    found.push((stream.id.clone(), record));
                }
            }
        }
        Ok(found)
    }

    /// Whether the root key opens this log. It looks at the newest, a middle and
    /// the first change, and at some more when none of them says yes. One that
    /// opens is enough. "No" needs three that do not open, or no other that could
    /// not be read: a damaged change says nothing about the key, and must not
    /// lock anybody out of the data.
    pub(super) fn key_fits(&mut self) -> Result<KeyFits> {
        let with_events: Vec<Commit> = self.commits.iter().filter(|commit| commit.events > 0).copied().collect();
        let Some(last) = with_events.len().checked_sub(1) else { return Ok(KeyFits::Unknown) };
        let mut look_at = vec![last, last / 2, 0];
        look_at.extend((0..32).filter_map(|back| last.checked_sub(back)));
        look_at.extend((1..=32).map(|part| last * part / 33));
        let mut looked = BTreeSet::new();
        let (mut refused, mut unreadable) = (0, 0);
        for index in look_at {
            let commit = with_events[index];
            if !looked.insert(index) || self.left_out.contains(&commit.seq) {
                continue;
            }
            match self.key_opens(commit)? {
                Some(true) => return Ok(KeyFits::Yes),
                Some(false) => refused += 1,
                None => unreadable += 1,
            }
        }
        let sure = refused >= 3 || (refused > 0 && unreadable == 0);
        Ok(if sure { KeyFits::No } else { KeyFits::Unknown })
    }

    /// Whether the root key opens a change. `None`: nothing of it can be read as
    /// it was written.
    fn key_opens(&mut self, commit: Commit) -> Result<Option<bool>> {
        let mut answer = None;
        for index in (commit.first..commit.first + commit.events as usize).take(4) {
            let place = self.places[index];
            let found = match self.records_at(commit.seq, &place) {
                Err(WabiError::Corrupt { .. }) => continue,
                found => found?,
            };
            for (id, record) in found {
                let hash = blake3::hash(record.locked());
                // Damaged, or from before there was encryption.
                if place.hash.is_none_or(|expected| hash.as_bytes()[..8] != expected)
                    || serde_json::from_slice::<serde::de::IgnoredAny>(record.locked()).is_ok()
                {
                    continue;
                }
                if record.decrypt(&self.root_key, &id, commit.seq).is_some() {
                    return Ok(Some(true));
                }
                answer = Some(false);
            }
        }
        Ok(answer)
    }
}

/// Whether the disk itself cannot read a place. What was there is gone, as in a damaged file,
/// and everything else may be fine. Any other error, such as a missing permission, says
/// nothing about what is there.
fn is_bad_place(error: &std::io::Error) -> bool {
    // EIO; for Windows ERROR_CRC, ERROR_SECTOR_NOT_FOUND, ERROR_READ_FAULT and ERROR_IO_DEVICE.
    const CODES: &[i32] = if cfg!(windows) { &[23, 27, 30, 1117] } else { &[5] };
    error.raw_os_error().is_some_and(|code| CODES.contains(&code))
}

/// With the name of the file, which the system does not say. A bad place on the disk counts
/// as damage to the file.
pub(super) fn cannot_read(file: &Path, error: std::io::Error) -> WabiError {
    if is_bad_place(&error) {
        return WabiError::Corrupt {
            location: file.display().to_string(),
            detail: format!("the disk cannot read a part of it ({error}). Copy the folder to another disk first, this one can get worse"),
        };
    }
    std::io::Error::new(error.kind(), format!("{}: {error}", file.display())).into()
}

fn unreadable(seq: u64, why: &str) -> WabiError {
    WabiError::Corrupt { location: format!("the log, change {seq}"), detail: why.into() }
}

// ---- Records ------------------------------------------------------------

const HEADER: usize = 48;
const TAG: usize = 16;
/// More than any server could write: a shared file of 24 MiB is a record of about 96 MiB,
/// because an event was kept as JSON numbers. (Until 30 December 2026 readers stopped at
/// 16 MiB while nothing checked a write. A server with a large shared file did not start
/// again after a power cut, and may be waiting for this.)
const LONGEST_RECORD: u32 = 256 << 20;
/// Segment files that stay open while others are read.
const MOST_OPEN: usize = 128;

/// One record, whole: header, encrypted event, padding.
struct Record {
    bytes: Vec<u8>,
    /// Where the encrypted event ends.
    end: usize,
}

impl Record {
    fn seq(&self) -> u64 {
        u64::from_le_bytes(field(&self.bytes, 12))
    }

    fn stream(&self) -> [u8; 16] {
        field(&self.bytes, 20)
    }

    fn locked(&self) -> &[u8] {
        &self.bytes[HEADER..self.end]
    }

    fn decrypt(&self, root_key: &[u8; 32], stream_id: &str, seq: u64) -> Option<Vec<u8>> {
        let mut hasher = blake3::Hasher::new();
        hasher.update(b"wabi-stream-key-v1");
        hasher.update(stream_id.as_bytes());
        hasher.update(root_key);
        let key = *hasher.finalize().as_bytes();
        let mut nonce = [0u8; 12];
        nonce[..8].copy_from_slice(&seq.to_le_bytes());
        Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key))
            .decrypt(Nonce::from_slice(&nonce), Payload { msg: self.locked(), aad: &self.bytes[..HEADER] })
            .ok()
    }
}

/// Bytes of a fixed length out of longer ones. The callers have checked that
/// they are there.
fn field<const N: usize>(bytes: &[u8], at: usize) -> [u8; N] {
    let mut out = [0; N];
    out.copy_from_slice(&bytes[at..at + N]);
    out
}

/// `None`: there is no whole record at that place.
fn read_record(open: &mut HashMap<PathBuf, File>, path: PathBuf, place: &Place) -> Result<Option<Record>> {
    if place.length < HEADER as u32 || place.length > LONGEST_RECORD {
        return Ok(None);
    }
    if !open.contains_key(&path) {
        let file = match File::open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(cannot_read(&path, error)),
        };
        if open.len() == MOST_OPEN {
            open.clear();
        }
        open.insert(path.clone(), file);
    }
    let file = open.get_mut(&path).expect("it was put there above");
    let mut bytes = vec![0; place.length as usize];
    match file.seek(SeekFrom::Start(u64::from(place.offset))).and_then(|_| file.read_exact(&mut bytes)) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(cannot_read(&path, error)),
    }
    let end = HEADER + u32::from_le_bytes(field(&bytes, 36)) as usize;
    let whole = header_is_whole(&bytes)
        && end.checked_next_multiple_of(16) == Some(bytes.len())
        && end >= HEADER + TAG
        && bytes[end..].iter().all(|byte| *byte == 0);
    Ok(whole.then_some(Record { bytes, end }))
}

fn header_is_whole(bytes: &[u8]) -> bool {
    &bytes[..4] == b"WABI"
        && field(bytes, 4) == 1u16.to_le_bytes()
        && field(bytes, 6) == (HEADER as u16).to_le_bytes()
        && field(bytes, 10) == [0u8; 2]
        && field(bytes, 40) == crc32c::crc32c(&bytes[..40]).to_le_bytes()
}

// ---- Changes that the index does not name --------------------------------

/// What the older version wrote at once, at most. After a power cut that many changes can
/// have events without an entry in the index.
pub(super) const MOST_AT_ONCE: u64 = 32;

/// As many when the power went behind the change in front of them, and as many again for each
/// start after it that got no further than to an empty file of the index.
fn most_stopped(behind_a_change: bool, empty_files: usize) -> u64 {
    let times = if behind_a_change { empty_files + 1 } else { empty_files.max(1) };
    MOST_AT_ONCE * times as u64
}

/// What the streams say without the index. The older version wrote the events of a
/// change first and its entry in the index afterwards.
#[derive(Default)]
pub(super) struct Streams {
    /// The highest number of a change that has an event.
    pub(super) highest: u64,
    /// The changes with an event that the index does not name, and where their events are.
    unnamed: BTreeMap<u64, Vec<Place>>,
    /// The changes with an event that ends behind the end of its file.
    cut_off: BTreeSet<u64>,
    /// Why not all of it was looked at.
    pub(super) unreadable: Option<String>,
}

impl Streams {
    /// What cannot be read is noted, and the rest is looked at all the same.
    fn or_nothing<T: Default>(&mut self, place: &Path, read: Result<T>) -> T {
        read.unwrap_or_else(|error| {
            self.note(place, error);
            T::default()
        })
    }

    fn note(&mut self, place: &Path, error: WabiError) {
        self.unreadable.get_or_insert_with(|| format!("{}: {error}", place.display()));
    }
}

/// Changes that the index does not name, in a place where it can have lost entries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Gap {
    pub(super) first: u64,
    pub(super) last: u64,
    pub(super) changes: u64,
    /// So many of them a power cut or a full disk can have stopped at most: the last ones.
    /// Nobody got an answer to those. In the middle of a file all of them can have failed.
    stopped: u64,
    /// The index has a file here with nothing in it, or lacks one. Then the events of some
    /// changes can be missing too.
    without_file: bool,
    /// Each of them has its events, as the older version wrote them before the entry.
    have_events: bool,
}

impl Gap {
    /// Whether some of them were certainly confirmed.
    pub(super) fn is_loss(&self) -> bool {
        self.changes > self.stopped
    }

    /// Whether nothing is wrong with it, for tables that have everything up to this change. They
    /// failed or were stopped, as far as anybody can see, and the older version went on without
    /// them since. If the index has lost them instead, it did so too.
    pub(super) fn is_settled(&self, whole_up_to: u64) -> bool {
        self.last <= whole_up_to && self.have_events && !self.is_loss()
    }
}

impl Streams {
    /// The changes with these numbers that have events.
    fn gap(&self, numbers: Range<u64>, stopped: u64, without_file: bool) -> Option<Gap> {
        if numbers.is_empty() {
            return None;
        }
        let mut found = self.unnamed.range(numbers).map(|(seq, _)| *seq);
        let first = found.next()?;
        let (changes, last) = found.fold((1, first), |(changes, _), seq| (changes + 1, seq));
        Some(Gap { first, last, changes, stopped, without_file, have_events: true })
    }
}

impl Log {
    /// Looks at the header of every event there is, whether the index names it or not.
    pub(super) fn look_at_streams(&self, data_dir: &Path) -> Streams {
        let mut found = Streams::default();
        let root = data_dir.join("streams");
        for kind in folders_in(&root, |place, error| found.note(place, error)) {
            for stream in folders_in(&kind, |place, error| found.note(place, error)) {
                let events = stream.join("events");
                for (number, segment) in found.or_nothing(&events, numbered(&events, "wseg")) {
                    let read = each_header(&segment, number, |seq, place| {
                        found.highest = found.highest.max(seq);
                        // One that is cut off was never confirmed to anybody.
                        let Some(place) = place else { return drop(found.cut_off.insert(seq)) };
                        if self.commits.binary_search_by_key(&seq, |commit| commit.seq).is_err() {
                            found.unnamed.entry(seq).or_default().push(place);
                        }
                    });
                    found.or_nothing(&segment, read);
                }
            }
        }
        found
    }

    /// Where the index can have lost entries: between two of its files, where an entry is
    /// damaged, and after its last one. `found` is the last change that the index or the saved
    /// tables have.
    pub(super) fn gaps(&self, streams: &Streams, found: u64) -> Vec<Gap> {
        let before = std::iter::once(None).chain(self.commits.iter().map(Some));
        let mut gaps: Vec<Gap> =
            before.zip(&self.commits).filter_map(|(before, next)| self.gap_between(streams, before, next)).collect();
        let (newest, last_file) = (self.newest(), self.commits.last().map_or(0, |commit| commit.file));
        // When the saved tables have more changes, the index has lost its end.
        gaps.extend(streams.gap(newest + 1..found + 1, 0, true));
        let empty = self.empty.range(last_file..).count();
        gaps.extend(streams.gap(found.max(newest) + 1..u64::MAX, most_stopped(newest > 0, empty), empty > 0));
        gaps
    }

    /// Between two changes that the index names one after the other.
    fn gap_between(&self, streams: &Streams, before: Option<&Commit>, next: &Commit) -> Option<Gap> {
        let numbers = before.map_or(1, |before| before.seq + 1)..next.seq;
        let is_hole = self.holes.iter().any(|hole| hole.before == Some(next.seq));
        if numbers.is_empty() {
            return None;
        }
        if before.is_some_and(|before| before.file == next.file) && !is_hole {
            return streams.gap(numbers, u64::MAX, false);
        }
        let files = before.map_or(0, |before| before.file + 1)..next.file;
        let empty = if files.is_empty() { 0 } else { self.empty.range(files.clone()).count() };
        let stopped = |behind_a_change| if is_hole { 0 } else { most_stopped(behind_a_change, empty) };
        let without_file = !files.is_empty();
        let found = streams.gap(numbers.clone(), stopped(before.is_some()), without_file);
        if before.is_some() && without_file {
            // Where a file is gone, the events can be missing as well as the entries. So they are
            // where a file is empty and there is no event at all.
            let (first, last) = (numbers.start, numbers.end - 1);
            let (changes, stopped) = (last - first + 1, stopped(false));
            let all = Gap { first, last, changes, stopped, without_file, have_events: false };
            return Some(found.filter(|_| empty == files.len()).unwrap_or(all));
        }
        found
    }

    /// The changes in these gaps that still have events, as `each_commit` hands them out. `true`:
    /// it can be one that a power cut stopped.
    pub(super) fn each_unnamed(
        &mut self,
        streams: &Streams,
        gaps: &[Gap],
        mut each: impl FnMut(u64, bool, Result<Vec<DurableEvent>>) -> Result<()>,
    ) -> Result<()> {
        for gap in gaps {
            let changes: Vec<_> = streams.unnamed.range(gap.first..=gap.last).collect();
            let confirmed = changes.len().saturating_sub(gap.stopped as usize);
            for (at, (seq, places)) in changes.into_iter().enumerate() {
                let events = places.iter().map(|place| self.event_at(*seq, *place)).collect();
                each(*seq, at >= confirmed, events)?;
            }
        }
        Ok(())
    }

    /// The change from which on none is missing, or is left out, up to the newest one. One that
    /// has events is not missing: [`Self::each_unnamed`] hands it out. `missing`: the last one of
    /// which nothing is there ([`Self::missing_up_to`]).
    pub(super) fn whole_from(&self, gaps: &[Gap], missing: Option<u64>) -> u64 {
        let gaps = gaps.iter().filter(|gap| gap.without_file);
        let gaps = gaps.map(|gap| gap.last + 1).filter(|next| *next <= self.newest());
        let left_out = self.left_out.iter().copied().chain(missing).map(|seq| seq + 1);
        self.holes.iter().filter_map(|hole| hole.before).chain(gaps).chain(left_out).max().unwrap_or(0)
    }
}

/// Hands the number of the change of every event in a file to `each`, and its place when it is
/// there to its end. Damage in one of them does not hide the ones behind it.
fn each_header(segment: &Path, number: u64, mut each: impl FnMut(u64, Option<Place>)) -> Result<()> {
    let file = File::open(segment)?;
    let found = file.metadata()?;
    if found.is_dir() {
        return Err(std::io::Error::from(ErrorKind::IsADirectory).into());
    }
    let length = found.len();
    let mut file = BufReader::new(file);
    let (mut at, mut header) = (0, [0; HEADER]);
    while at + HEADER as u64 <= length {
        file.read_exact(&mut header)?;
        // A record begins at a multiple of 16 bytes.
        let mut next = at + 16;
        if header_is_whole(&header) {
            let end = at + HEADER as u64 + u64::from(u32::from_le_bytes(field(&header, 36)));
            next = end.next_multiple_of(16);
            let (stream, offset) = (field(&header, 20), at as u32);
            let place = Place { stream, segment: number, offset, length: (next - at) as u32, hash: None };
            each(u64::from_le_bytes(field(&header, 12)), (end <= length).then_some(place));
        }
        file.seek_relative(next as i64 - (at + HEADER as u64) as i64)?;
        at = next;
    }
    Ok(())
}

/// The files in a folder that have a number as their name, in order. No folder, no files.
fn numbered(folder: &Path, ending: &str) -> Result<BTreeMap<u64, PathBuf>> {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => return Err(error.into()),
    };
    let mut files = BTreeMap::new();
    for entry in entries {
        let path = entry?.path();
        let name = path.file_name().and_then(|name| name.to_str()).and_then(|name| name.split_once('.'));
        if let Some((number, _)) = name.filter(|(number, rest)| *rest == ending && number.len() >= 8) {
            if number.bytes().all(|byte| byte.is_ascii_digit()) {
                files.extend(number.parse().ok().map(|number: u64| (number, path)));
            }
        }
    }
    Ok(files)
}

/// The folders of all streams, by the hash the index names them with. What cannot be
/// looked at is left out: an event that is needed from there is missed then.
fn find_streams(root: &Path) -> HashMap<[u8; 16], Vec<Stream>> {
    let mut streams: HashMap<_, Vec<Stream>> = HashMap::new();
    for kind in folders_in(root, |_, _| {}) {
        for folder in folders_in(&kind, |_, _| {}) {
            let Some(name) = folder.file_name().and_then(|name| name.to_str()) else { continue };
            // A folder has the id as its name, or the id with some characters
            // written as %XX. The hash tells which one it is.
            let written_out = percent_decoded(name).filter(|id| id != name);
            for id in std::iter::once(name.to_owned()).chain(written_out) {
                let stream = Stream { folder: folder.join("events"), id };
                streams.entry(stream_id_hash(&stream.id)).or_default().push(stream);
            }
        }
    }
    streams
}

/// The folders in a folder; none when it is not there. `unreadable` gets each place in it
/// that may be one and cannot be looked at.
fn folders_in(folder: &Path, mut unreadable: impl FnMut(&Path, WabiError)) -> Vec<PathBuf> {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) => {
            if error.kind() != ErrorKind::NotFound {
                unreadable(folder, error.into());
            }
            return Vec::new();
        }
    };
    let mut folders = Vec::new();
    for entry in entries {
        let (place, found) = match entry.map(|entry| entry.path()) {
            Ok(path) => { let found = path.metadata(); (path, found) }
            Err(error) => (folder.to_owned(), Err(error)),
        };
        match found {
            Ok(found) if found.is_dir() => folders.push(place),
            Ok(_) => {}
            Err(error) => unreadable(&place, error.into()),
        }
    }
    folders
}

fn percent_decoded(name: &str) -> Option<String> {
    let mut bytes = name.bytes();
    let mut decoded = Vec::with_capacity(name.len());
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            decoded.push(byte);
            continue;
        }
        let hex = [bytes.next()?, bytes.next()?];
        decoded.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
    }
    String::from_utf8(decoded).ok()
}

// ---- The index ----------------------------------------------------------

const FILE_HEADER: usize = 16;
/// The shortest entry: no request key, no events.
const SHORTEST_ENTRY: usize = 65;
const LONGEST_ENTRY: usize = 1 << 20;
/// What a disk writes at once.
const SECTOR: usize = 512;
/// The file was finished: nothing in it can be half written.
const SEALED: u16 = 1;
/// The number of entries in the header is what was on the disk before the last
/// write began. In a finished file it is how many there are.
const COUNT_IS_SAVED: u16 = 2;

/// What the files of the index say, in their order.
#[derive(Default)]
struct Index {
    commits: Vec<Commit>,
    places: Vec<Place>,
    /// What shows that entries are missing, how many there are in front of them, and how many
    /// are missing at least. The older version numbered the files one after the other and
    /// never deleted one, and the ones from the end of December 2026 on, or from an ordinary
    /// end, say how many entries they had.
    holes: Vec<(String, usize, u64)>,
    empty: BTreeSet<u32>,
}

/// The older version itself stops reading at the first number that is missing, without a
/// word: what comes after it is gone there.
fn read_index(folder: &Path) -> Result<Index> {
    let (mut index, mut expected) = (Index::default(), 0);
    for (number, path) in numbered(folder, "widx")? {
        if number != expected {
            index.hole(format!("{} is missing, and later files are there", index_name(expected)), 1);
        }
        expected = number + 1;
        let before = (index.commits.len(), index.holes.len());
        // What was read in front of an error stays in `data`.
        let mut data = Vec::new();
        let read = File::open(&path).and_then(|mut file| file.read_to_end(&mut data));
        if data.len() >= FILE_HEADER {
            index.read_file(number, &data);
        }
        match read {
            Ok(_) => {}
            Err(error) if is_bad_place(&error) => {
                index.hole(format!("the disk cannot read all of {} ({error})", index_name(number)), 1);
            }
            Err(error) => return Err(cannot_read(&path, error)),
        }
        if (index.commits.len(), index.holes.len()) == before {
            index.empty.insert(number as u32);
        }
    }
    Ok(index)
}

fn index_name(number: u64) -> String {
    format!("global/commit-index/{number:08}.widx")
}

impl Index {
    fn hole(&mut self, what: String, missing: u64) {
        self.holes.push((what, self.commits.len(), missing));
    }

    /// The file has its head.
    fn read_file(&mut self, number: u64, data: &[u8]) {
        // A header that is damaged itself is not believed when it says that the file
        // was not finished.
        let flags = u16::from_le_bytes(field(data, 6));
        let believed = crc32c::crc32c(&data[..12]).to_le_bytes() == field(data, 12);
        let unfinished = believed && flags & SEALED == 0;
        let counted =
            (believed && flags & (SEALED | COUNT_IS_SAVED) != 0).then(|| u32::from_le_bytes(field(data, 8)) as usize);
        let (mut at, mut entries) = (FILE_HEADER, 0);
        // A finished file ends with 32 bytes that are shorter than any entry.
        while at + 4 + SHORTEST_ENTRY + 4 <= data.len() {
            let length = u32::from_le_bytes(field(data, at)) as usize;
            let end = at + 4 + length;
            let whole = length >= SHORTEST_ENTRY
                && end + 4 <= data.len()
                && crc32c::crc32c(&data[at + 4..end]).to_le_bytes() == field(data, end);
            let entry = if whole { read_entry(&data[at + 4..end]) } else { None };
            entries += 1;
            if let Some((seq, time, places)) = entry {
                let (first, events) = (self.places.len(), places.len() as u32);
                self.commits.push(Commit { seq, at: time, first, events, file: number as u32 });
                self.places.extend(places);
                at = end + 4;
                continue;
            }
            // What a power cut leaves behind was never confirmed to anybody. It is
            // empty space, an entry that goes on past the end of the file, or one with
            // a piece that never reached the disk.
            let empty = data[at..].iter().all(|byte| *byte == 0);
            let plausible = (SHORTEST_ENTRY..=LONGEST_ENTRY).contains(&length);
            let cut_off = unfinished && plausible && end + 4 > data.len();
            let half_written = unfinished
                && counted.is_some_and(|saved| entries > saved)
                && has_empty_sector(data, at, if plausible { end + 4 } else { at + 4 });
            if empty || cut_off || half_written {
                entries -= 1;
                tracing::warn!("{}: the last write was not finished; it is left out", index_name(number));
                break;
            }
            self.hole(format!("the entry at {at} of {} is damaged", index_name(number)), 1);
            if !plausible || end + 4 > data.len() {
                // Nobody knows where the next one begins.
                break;
            }
            at = end + 4;
        }
        if let Some(counted) = counted.filter(|counted| entries < *counted) {
            let missing = (counted - entries) as u64;
            self.hole(format!("{} had {counted} entries and has {entries}", index_name(number)), missing);
        }
    }
}

/// Whether a part of `from..to` was never written: new space in a file is zeros
/// until something is written there, one sector at a time.
fn has_empty_sector(data: &[u8], from: usize, to: usize) -> bool {
    (from / SECTOR..to.min(data.len()).div_ceil(SECTOR)).any(|sector| {
        let start = from.max(sector * SECTOR);
        let end = data.len().min((sector + 1) * SECTOR);
        data[start..end].iter().all(|byte| *byte == 0)
    })
}

/// The number of a change, its time and the places of its events. `None`: it does not have
/// the length it says.
fn read_entry(entry: &[u8]) -> Option<(u64, i64, Vec<Place>)> {
    fn take<'a>(rest: &mut &'a [u8], length: usize) -> Option<&'a [u8]> {
        let (taken, left) = rest.split_at_checked(length)?;
        *rest = left;
        Some(taken)
    }
    fn count(rest: &mut &[u8]) -> Option<usize> {
        take(rest, 4).map(|bytes| u32::from_le_bytes(field(bytes, 0)) as usize)
    }
    let mut rest = entry;
    let seq = u64::from_le_bytes(field(take(&mut rest, 8)?, 0));
    let at = i64::from_le_bytes(field(take(&mut rest, 8)?, 0));
    // Who it was, on which device, and what was asked for.
    take(&mut rest, 8 + 16 + 16)?;
    if take(&mut rest, 1)? != [0] {
        take(&mut rest, 32)?;
    }
    let events = count(&mut rest)?;
    let mut places = Vec::with_capacity(events.min(rest.len() / 33));
    for _ in 0..events {
        let place = take(&mut rest, 33)?;
        places.push(Place {
            stream: field(place, 0),
            segment: u64::from_le_bytes(field(place, 17)),
            offset: u32::from_le_bytes(field(place, 25)),
            length: u32::from_le_bytes(field(place, 29)),
            hash: None,
        });
    }
    for index in 0..count(&mut rest)? {
        let hash = field(take(&mut rest, 32)?, 0);
        if let Some(place) = places.get_mut(index) {
            place.hash = Some(hash);
        }
    }
    rest.is_empty().then_some((seq, at, places))
}

/// `global/quarantine.json`: changes an operator told the server to leave out.
/// A list that cannot be read is an error; without it they would come back.
fn read_left_out(data_dir: &Path) -> Result<BTreeSet<u64>> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct List {
        version: u32,
        commit_seqs: BTreeSet<u64>,
    }
    let path = data_dir.join("global").join("quarantine.json");
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeSet::new()),
        Err(error) => return Err(cannot_read(&path, error)),
    };
    match serde_json::from_slice::<List>(&bytes) {
        Ok(List { version: 1, commit_seqs }) => Ok(commit_seqs),
        Ok(List { version, .. }) => Err(format!("version {version} is not known")),
        Err(error) => Err(error.to_string()),
    }
    .map_err(|detail| WabiError::Corrupt { location: path.display().to_string(), detail })
}
