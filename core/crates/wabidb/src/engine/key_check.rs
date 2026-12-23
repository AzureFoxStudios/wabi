//! Is this root key the key of this data? Asked at every start, before
//! anything is written.
//!
//! Without the check, an engine opened with another key loads its snapshot,
//! writes new records with the new key, and can later be rebuilt with neither
//! key. The check reads the commit index and a few stored records. It changes
//! nothing on disk and never prints a key.
//!
//! The newest, a middle and the first commit are tried. When none of them opens,
//! up to [`EXTRA_NEWEST`] + [`EXTRA_SPREAD`] more are, and one that opens is
//! enough to go on. A refusal needs the first three to be readable, or
//! [`ENOUGH`] readable ones among all: one damaged commit must not switch the
//! check off. A record counts as readable only when its bytes are exactly those
//! the commit index names, so the right key opens every one that counts.
//! Whatever cannot be decided is not a reason to refuse: no commits, records
//! that cannot be read or are damaged, quarantined commits, and records from
//! before encryption.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use crate::commit_index::record::CommitIndexEntry;
use crate::crypto::aes_gcm_record::{decrypt_record, TAG_LEN};
use crate::error::Result;
use crate::stream_log::segment_reader::record_at_offset;

const EXTRA_NEWEST: usize = 32;
const EXTRA_SPREAD: usize = 32;
/// So many commits the key does not open are a verdict beside unreadable ones.
const ENOUGH: usize = 3;

/// What the check found. The numbers are commit numbers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum KeyVerdict {
    /// The key opened at least one commit; it did not open the listed ones.
    Opens { not_opened: Vec<u64> },
    /// Enough of the commits tried could be read and the key opened none of them.
    OpensNone { tried: usize },
    /// Nothing to try, or not enough of it could be read.
    Undecided,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tried {
    Opened,
    Refused,
    Unreadable,
}

/// The key a stream's records are locked with.
pub(crate) fn derive_stream_key(root_key: &[u8; 32], stream_id: &str) -> [u8; 32] {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"wabi-stream-key-v1");
    hasher.update(stream_id.as_bytes());
    hasher.update(root_key);
    *hasher.finalize().as_bytes()
}

/// Try `root_key` on the data in `data_dir`, reading only. For a caller that
/// has no engine open, such as one that explains a refused start.
pub async fn try_root_key(data_dir: &Path, root_key: &[u8; 32]) -> Result<KeyVerdict> {
    let entries = crate::commit_index::batcher::read_all_entries(
        &data_dir.join("global").join("commit-index"),
    )?;
    Ok(check(data_dir, root_key, &entries).await)
}

pub(crate) async fn check(
    data_dir: &Path,
    root_key: &[u8; 32],
    entries: &[CommitIndexEntry],
) -> KeyVerdict {
    // An unreadable list is refused later, by replay, with its own message.
    let quarantined = super::quarantine::load(data_dir).unwrap_or_default();
    let mut commits: Vec<&CommitIndexEntry> =
        entries.iter().filter(|entry| !entry.event_refs.is_empty()).collect();
    if commits.is_empty() {
        return KeyVerdict::Undecided;
    }
    commits.sort_by_key(|entry| entry.commit_seq);
    let last = commits.len() - 1;
    let first_look: BTreeSet<usize> = [last, last / 2, 0].into();

    let mut streams = StreamDirs::new(data_dir);
    let mut not_opened = Vec::new();
    let (mut opened, mut undecided) = (false, false);
    for &index in first_look.iter().rev() {
        let seq = commits[index].commit_seq;
        let tried = if quarantined.contains(&seq) {
            Tried::Unreadable
        } else {
            try_commit(&mut streams, root_key, commits[index]).await
        };
        match tried {
            Tried::Opened => opened = true,
            Tried::Refused => not_opened.push(seq),
            Tried::Unreadable => undecided = true,
        }
    }
    if opened {
        return KeyVerdict::Opens { not_opened };
    }

    // Look harder before a refusal, and before giving up on an answer.
    let mut more: BTreeSet<usize> = (0..EXTRA_NEWEST).filter_map(|back| last.checked_sub(back)).collect();
    more.extend((1..=EXTRA_SPREAD).map(|part| last * part / (EXTRA_SPREAD + 1)));
    for index in more.into_iter().rev().filter(|index| !first_look.contains(index)) {
        let seq = commits[index].commit_seq;
        if quarantined.contains(&seq) {
            continue;
        }
        match try_commit(&mut streams, root_key, commits[index]).await {
            Tried::Opened => return KeyVerdict::Opens { not_opened },
            Tried::Refused => not_opened.push(seq),
            Tried::Unreadable => {}
        }
    }
    if undecided && not_opened.len() < ENOUGH {
        return KeyVerdict::Undecided;
    }
    KeyVerdict::OpensNone { tried: not_opened.len() }
}

/// One record is enough: a commit is written with one root key.
async fn try_commit(streams: &mut StreamDirs, root_key: &[u8; 32], entry: &CommitIndexEntry) -> Tried {
    let mut answer = Tried::Unreadable;
    for (reference, stored_as) in entry.event_refs.iter().zip(&entry.payload_hashes).take(4) {
        for (stream_id, events) in streams.of(&reference.stream_id_hash) {
            let path = events.join(format!("{:08}.wseg", reference.segment_id));
            let Ok(record) = record_at_offset(&path, u64::from(reference.offset)).await else {
                continue;
            };
            // Another stream's directory, a reused offset, or a record from
            // before encryption says nothing about the key. Nor does a damaged
            // record, which fails to open just as with a wrong key: the
            // commit index holds the hash of the locked bytes.
            if record.header.commit_seq != entry.commit_seq
                || record.header.stream_id_hash != reference.stream_id_hash
                || record.header.total_size() != reference.length as usize
                || record.payload.len() < TAG_LEN
                || blake3::hash(&record.payload).as_bytes() != stored_as
                || serde_json::from_slice::<serde::de::IgnoredAny>(&record.payload).is_ok()
            {
                continue;
            }
            let key = derive_stream_key(root_key, &stream_id);
            match decrypt_record(&key, entry.commit_seq, &record.header.encode(), &record.payload) {
                Ok(_) => return Tried::Opened,
                Err(_) => answer = Tried::Refused,
            }
        }
    }
    answer
}

/// Finds a stream's directory by the hash the commit index names it with. The
/// directories are listed once, and only when the first record is looked for.
struct StreamDirs {
    root: PathBuf,
    known: Option<BTreeMap<[u8; 16], Vec<(String, PathBuf)>>>,
}

impl StreamDirs {
    fn new(data_dir: &Path) -> Self {
        Self { root: data_dir.join("streams"), known: None }
    }

    fn of(&mut self, hash: &[u8; 16]) -> Vec<(String, PathBuf)> {
        let root = &self.root;
        self.known.get_or_insert_with(|| list_streams(root)).get(hash).cloned().unwrap_or_default()
    }
}

fn list_streams(root: &Path) -> BTreeMap<[u8; 16], Vec<(String, PathBuf)>> {
    let mut known: BTreeMap<_, Vec<_>> = BTreeMap::new();
    let kinds = std::fs::read_dir(root).into_iter().flatten().flatten();
    for stream in kinds.flat_map(|kind| std::fs::read_dir(kind.path()).into_iter().flatten().flatten()) {
        for id in crate::sequencer::stream_id_candidates(&stream.file_name().to_string_lossy()) {
            known
                .entry(crate::stream_identity::stream_id_hash(&id))
                .or_default()
                .push((id, stream.path().join("events")));
        }
    }
    known
}
