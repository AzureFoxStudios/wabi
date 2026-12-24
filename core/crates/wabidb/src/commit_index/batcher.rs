//! Commit index fsync batcher.
//!
//! Batches incoming commit index entries and flushes them to `.widx` files
//! on a configurable batch size (default 10) or maximum age (default 50 ms).
//! Rotates files at 10 000 entries per file, in accordance with the
//! [`STORAGE_FORMAT.md`](../../../docs/architecture/STORAGE_FORMAT.md) §3 spec.
//!
//! ## On-disk layout (per file)
//!
//! ```text
//! [0..16)   file header  (magic, version, flags, entry_count, header_crc32c)
//! [16..)    entries…     (each prefixed by CommitIndexEntry::encode())
//! [..32)    file trailer (highest_commit_seq, file_crc32c, reserved)
//! ```

use crate::commit_index::record::{
    CommitIndexEntry, COMMIT_INDEX_FORMAT_VERSION, COMMIT_INDEX_MAGIC,
};
use crate::error::{Result, WabiError};
use crate::storage::fsync::fsync_dir;
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_BATCH_SIZE: usize = 10;
const DEFAULT_MAX_AGE_MS: u64 = 50;
const ENTRIES_PER_FILE: u32 = 10_000;
const FILE_HEADER_LEN: usize = 16;
const FILE_TRAILER_LEN: usize = 32;
/// Header flag: no more entries will be added to the file.
const FLAG_SEALED: u16 = 0x0001;
/// Header flag of an unsealed file: `entry_count` is the number of entries
/// that were on the disk before the latest flush began. Files from builds that
/// did not record this lack the flag and have a count of 0.
const FLAG_COUNTS_FLUSHED: u16 = 0x0002;
/// Disks write in units of 512 bytes or a multiple of that. After a power cut
/// each such piece of an unfinished flush is there or not, as a whole.
const SECTOR_LEN: usize = 512;
/// Largest `entry_len` a partially written final entry may claim (1 MiB).
const MAX_PLAUSIBLE_ENTRY_LEN: usize = 1 << 20;

/// Reported when the batcher task has exited: nothing can be made durable
/// any more, so the engine is halted until restarted.
const HALTED_MSG: &str =
    "commit batcher exited; engine halted, restart required before retry";

// Test-only instrumentation for group-commit occupancy assertions.
// Keyed by the batcher's directory so concurrent tests (each with its own
// tempdir) never observe each other's flushes.
#[cfg(test)]
pub(crate) mod flush_stats {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};

    type Stats = HashMap<PathBuf, (usize /* flushes */, usize /* last_batch */)>;

    fn table() -> &'static Mutex<Stats> {
        static TABLE: OnceLock<Mutex<Stats>> = OnceLock::new();
        TABLE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub fn record(dir_path: &Path, batch_len: usize) {
        let mut t = table().lock().unwrap();
        let e = t.entry(dir_path.to_path_buf()).or_insert((0, 0));
        e.0 += 1;
        e.1 = batch_len;
    }

    pub fn get(dir_path: &Path) -> (usize, usize) {
        *table().lock().unwrap().get(dir_path).unwrap_or(&(0, 0))
    }
}

// ---------------------------------------------------------------------------
// BatcherHandle — public API for submitting entries
// ---------------------------------------------------------------------------

/// Handle that drives the commit batcher from the outside.
///
/// Clone this handle to let multiple producers submit entries.
#[derive(Debug, Clone)]
pub struct BatcherHandle {
    tx: mpsc::UnboundedSender<BatcherMessage>,
}

impl BatcherHandle {
    /// Submit a single entry to be batched and eventually flushed.
    pub fn submit(&self, entry: CommitIndexEntry) -> Result<()> {
        self.tx.send(BatcherMessage::Entry(entry)).map_err(|_| {
            WabiError::InternalInvariantViolated {
                invariant: HALTED_MSG.into(),
            }
        })
    }

    /// Explicitly flush all **currently buffered** entries to disk.
    ///
    /// Returns once the flush has completed (entries are fsync'd).
    pub async fn flush_now(&self) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.tx.send(BatcherMessage::Flush(tx)).map_err(|_| {
            WabiError::InternalInvariantViolated {
                invariant: HALTED_MSG.into(),
            }
        })?;
        rx.await.map_err(|_| WabiError::InternalInvariantViolated {
            invariant: HALTED_MSG.into(),
        })?
    }
}

// ---------------------------------------------------------------------------
// Internal message type
// ---------------------------------------------------------------------------

enum BatcherMessage {
    Entry(CommitIndexEntry),
    Flush(oneshot::Sender<Result<()>>),
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/// Create a new commit batcher.
///
/// Returns a [`BatcherHandle`] for submitting entries and a `Future` that
/// drives the batching loop.  The caller should `tokio::spawn` the future.
pub fn new_batcher(
    dir_path: PathBuf,
    batch_size: Option<usize>,
    max_age: Option<Duration>,
) -> (BatcherHandle, impl std::future::Future<Output = Result<()>>) {
    let batch_size = batch_size.unwrap_or(DEFAULT_BATCH_SIZE);
    let max_age = max_age.unwrap_or(Duration::from_millis(DEFAULT_MAX_AGE_MS));

    let (tx, rx) = mpsc::unbounded_channel();
    let handle = BatcherHandle { tx };
    let fut = run_batcher(dir_path, batch_size, max_age, rx);

    (handle, fut)
}

// ---------------------------------------------------------------------------
// Core run loop
// ---------------------------------------------------------------------------

async fn run_batcher(
    dir_path: PathBuf,
    batch_size: usize,
    max_age: Duration,
    mut rx: mpsc::UnboundedReceiver<BatcherMessage>,
) -> Result<()> {
    let mut buffer: Vec<CommitIndexEntry> = Vec::with_capacity(batch_size);
    let mut file: Option<FileState> = None;
    let mut flush_deadline: Option<Instant> = None;
    // Resume from the highest existing `.widx` file on disk so a fresh
    // batcher never collides with an already-written `NNNNNNNN.widx`
    // (the caller may not pass a starting sequence, but files persist
    // across restarts and across logical streams). An empty directory
    // keeps the legacy `0` start so the first file is `00000000.widx`.
    let mut current_widx_number: u32 = 0;
    {
        let mut max: u32 = 0;
        let mut found_any = false;
        if let Ok(mut rd) = tokio::fs::read_dir(&dir_path).await {
            while let Ok(Some(entry)) = rd.next_entry().await {
                if let Some(name) = entry.file_name().to_str() {
                    if let Some(num) = name
                        .strip_suffix(".widx")
                        .and_then(|s| s.parse::<u32>().ok())
                    {
                        found_any = true;
                        if num > max {
                            max = num;
                        }
                    }
                }
            }
        }
        if found_any {
            current_widx_number = max + 1;
        }
    }
    #[allow(unused_variables, unused_assignments)]
    let mut _sealed_count: u64 = 0;
    #[allow(unused_variables, unused_assignments)]
    let mut _highest_commit_seq: u64 = 0;

    loop {
        let deadline = flush_deadline;
        let sleep = deadline.map(|d| tokio::time::sleep_until(d));

        tokio::select! {
            msg = rx.recv() => {
                match msg {
                    Some(BatcherMessage::Entry(entry)) => {
                        buffer.push(entry);
                        if buffer.len() >= batch_size {
                            let (seq, sealed) = flush_batch(
                                &dir_path,
                                &mut buffer,
                                &mut file,
                                &mut current_widx_number,
                            ).await?;
                            _highest_commit_seq = seq;
                            if sealed {
                                _sealed_count += 1;
                            }
                            flush_deadline = None;
                        } else if flush_deadline.is_none() {
                            flush_deadline = Some(Instant::now() + max_age);
                        }
                    }
                    Some(BatcherMessage::Flush(response)) => {
                        let result = flush_batch(
                            &dir_path,
                            &mut buffer,
                            &mut file,
                            &mut current_widx_number,
                        ).await;
                        match result {
                            Ok((seq, sealed)) => {
                                _highest_commit_seq = seq;
                                if sealed { _sealed_count += 1; }
                                let _ = response.send(Ok(()));
                            }
                            Err(e) => {
                                let _ = response.send(Err(e));
                            }
                        }
                        flush_deadline = None;
                    }
                    None => {
                        // Channel closed — flush remaining and exit.
                        let (seq, sealed) = flush_batch(
                            &dir_path,
                            &mut buffer,
                            &mut file,
                            &mut current_widx_number,
                        ).await?;
                        _highest_commit_seq = seq;
                        if sealed {
                            _sealed_count += 1;
                        }

                        if let Some(fs) = file.take() {
                            seal_file(fs, &dir_path).await?;
                            _sealed_count += 1;
                        }
                        return Ok(());
                    }
                }
            }
            _ = async {
                if let Some(sleep) = sleep {
                    sleep.await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                let (seq, sealed) = flush_batch(
                    &dir_path,
                    &mut buffer,
                    &mut file,
                    &mut current_widx_number,
                ).await?;
                _highest_commit_seq = seq;
                if sealed { _sealed_count += 1; }
                flush_deadline = None;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// File state
// ---------------------------------------------------------------------------

struct FileState {
    handle: tokio::fs::File,
    entry_count: u32,
    /// How many of the entries a finished fsync covers.
    flushed_count: u32,
    highest_commit_seq: u64,
}

/// Open a fresh `.widx` file at the given number.
///
/// Uses `create_new` so it will fail if the file already exists (the caller
/// must guarantee a fresh sequence number — see `wabidb-08` recovery).
async fn open_widx(dir_path: &PathBuf, widx_number: u32) -> Result<tokio::fs::File> {
    let path = dir_path.join(format!("{:08}.widx", widx_number));
    let f = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .read(true)
        .open(&path)
        .await
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                WabiError::InternalInvariantViolated {
                    invariant: format!(
                        "commit index file already exists: {}, \
                         ensure a fresh sequence number is used",
                        path.display()
                    ),
                }
            } else {
                WabiError::Io(e)
            }
        })?;

    // Fsync the parent directory so the new file's entry survives a power
    // loss. Without this, every commit acknowledged before the file is sealed
    // can lose its index entry (the segment writer does the same on open).
    fsync_dir(dir_path).await?;

    // The header is on the disk before the first entry is written, so a power
    // cut during the first flush cannot leave entries under a missing header.
    let mut f = f;
    f.write_all(&make_file_header(FLAG_COUNTS_FLUSHED, 0)).await?;
    f.sync_all().await?;
    Ok(f)
}

/// Write the 16-byte trailer on a file that will no longer be appended to,
/// then fsync the directory.
async fn seal_file(fs: FileState, dir_path: &PathBuf) -> Result<()> {
    let mut f = fs.handle;
    let entry_count = fs.entry_count;
    let highest_seq = fs.highest_commit_seq;

    // Rewrite header with flags=sealed and the real entry count.
    f.seek(SeekFrom::Start(0)).await?;
    let header = make_file_header(FLAG_SEALED, entry_count);
    f.write_all(&header).await?;

    // Read everything written so far (header + entries) for the file-level CRC.
    let file_size = f.metadata().await?.len();
    f.seek(SeekFrom::Start(0)).await?;
    let mut all_bytes = vec![0u8; file_size as usize];
    f.read_exact(&mut all_bytes).await?;
    let file_crc = crc32c::crc32c(&all_bytes);

    // Append the 32-byte trailer.
    f.seek(SeekFrom::End(0)).await?;
    let mut trailer = Vec::with_capacity(FILE_TRAILER_LEN);
    trailer.extend_from_slice(&highest_seq.to_le_bytes());
    trailer.extend_from_slice(&file_crc.to_le_bytes());
    trailer.resize(FILE_TRAILER_LEN, 0u8);
    f.write_all(&trailer).await?;

    f.sync_all().await.map_err(|e| WabiError::Corrupt {
        location: "commit index seal".into(),
        detail: format!("fsync failed: {e}"),
    })?;

    drop(f);
    fsync_dir(dir_path).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Flush
// ---------------------------------------------------------------------------

/// Flush the buffer to disk.
///
/// Returns `(highest_commit_seq, did_rotate)`.
///
/// After an error the file is let go as it is. Its last entry may be there by
/// half, so nothing may follow it, neither an entry nor the seal of a clean
/// stop: a reader takes half an entry for the end only in an unsealed file.
async fn flush_batch(
    dir_path: &PathBuf,
    buffer: &mut Vec<CommitIndexEntry>,
    file: &mut Option<FileState>,
    current_widx_number: &mut u32,
) -> Result<(u64, bool)> {
    let flushed = write_batch(dir_path, buffer, file, current_widx_number).await;
    if flushed.is_err() {
        *file = None;
    }
    flushed
}

async fn write_batch(
    dir_path: &PathBuf,
    buffer: &mut Vec<CommitIndexEntry>,
    file: &mut Option<FileState>,
    current_widx_number: &mut u32,
) -> Result<(u64, bool)> {
    if buffer.is_empty() {
        // Use the stored highest if available, otherwise 0.
        let seq = file.as_ref().map(|f| f.highest_commit_seq).unwrap_or(0);
        return Ok((seq, false));
    }

    // Test-only instrumentation: count non-empty flushes so tests can assert
    // group-commit occupancy (N concurrent commands => < N flushes).
    #[cfg(test)]
    flush_stats::record(dir_path, buffer.len());
    let entries = std::mem::take(buffer);

    // Open file on first flush.
    if file.is_none() {
        let f = open_widx(dir_path, *current_widx_number).await?;
        *file = Some(FileState {
            handle: f,
            entry_count: 0,
            flushed_count: 0,
            highest_commit_seq: 0,
        });
    }

    let fs = file.as_mut().unwrap();

    // Append each entry (already contains length-prefix + CRC).
    for entry in &entries {
        let encoded = entry.encode();
        #[cfg(test)]
        if crate::stream_log::segment_writer::test_full_disk::takes_effect(&dir_path.join("x.widx")) {
            fs.handle.write_all(&encoded[..encoded.len() / 2]).await?;
            fs.handle.flush().await?;
            return Err(WabiError::Io(std::io::Error::from_raw_os_error(28)));
        }
        fs.handle.write_all(&encoded).await?;
    }

    // Record how many entries were safe before this flush. If the power goes
    // now, `parse_widx_file` can tell an entry that was still being written
    // from one that was already on the disk and has been damaged since. The
    // count goes after the entries so that a reader of the live file never
    // meets a half-written header together with a half-written entry.
    fs.handle.seek(SeekFrom::Start(0)).await?;
    fs.handle
        .write_all(&make_file_header(FLAG_COUNTS_FLUSHED, fs.flushed_count))
        .await?;
    fs.handle.seek(SeekFrom::End(0)).await?;

    let last_seq = entries.last().map(|e| e.commit_seq).unwrap_or(0);
    let n = entries.len() as u32;
    fs.entry_count += n;
    fs.highest_commit_seq = last_seq;

    let should_rotate = fs.entry_count >= ENTRIES_PER_FILE;

    // fsync.
    fs.handle.sync_all().await.map_err(|e| WabiError::Corrupt {
        location: "commit index batcher".into(),
        detail: format!("fsync failed: {e}"),
    })?;
    fs.flushed_count = fs.entry_count;

    if should_rotate {
        let old = file.take().unwrap();
        seal_file(old, dir_path).await?;
        *current_widx_number += 1;
        Ok((last_seq, true))
    } else {
        Ok((last_seq, false))
    }
}

// ---------------------------------------------------------------------------
// Header / trailer helpers
// ---------------------------------------------------------------------------

fn make_file_header(flags: u16, entry_count: u32) -> Vec<u8> {
    let mut buf = Vec::with_capacity(FILE_HEADER_LEN);
    buf.extend_from_slice(&COMMIT_INDEX_MAGIC);
    buf.extend_from_slice(&COMMIT_INDEX_FORMAT_VERSION.to_le_bytes());
    buf.extend_from_slice(&flags.to_le_bytes());
    buf.extend_from_slice(&entry_count.to_le_bytes());
    let crc = crc32c::crc32c(&buf);
    buf.extend_from_slice(&crc.to_le_bytes());
    debug_assert_eq!(buf.len(), FILE_HEADER_LEN);
    buf
}

// ---------------------------------------------------------------------------
// Reading back (used by tests and CLI tools)
// ---------------------------------------------------------------------------

/// Read all commit index entries from a directory of `.widx` files.
///
/// Files are read in sequential order (`00000000.widx`, `00000001.widx`, …)
/// until the next file does not exist.
pub fn read_all_entries(dir: &PathBuf) -> Result<Vec<CommitIndexEntry>> {
    let mut all = Vec::new();
    let mut file_number = 0u32;

    loop {
        let path = dir.join(format!("{:08}.widx", file_number));
        if !path.exists() {
            break;
        }
        let data = std::fs::read(&path).map_err(WabiError::from)?;
        let entries = parse_widx_file(&path, &data)?;
        all.extend(entries);
        file_number += 1;
    }

    Ok(all)
}

/// Parse entries from the raw bytes of a `.widx` file (skipping header + trailer).
///
/// When an entry fails the length check or its CRC, scanning stops early only
/// if the rest of the file looks like a power-loss tail from `flush_batch`:
///   (a) every remaining byte is zero (delayed allocation), or
///   (b) the header says the file is unsealed and the entry claims a
///       plausible length but runs past the end of the file (partially
///       written final entry), or
///   (c) the header says the entry was written by the latest flush, and part
///       of the entry never reached the disk. What follows it then belongs to
///       the same flush, which never finished, so none of it was acknowledged.
///       (A disk that blanks a sector of the latest flush after it finished
///       looks the same, as it already did for (a).)
/// Anything else is corruption of an acknowledged commit: return an error so
/// the engine refuses to start. The file is never repaired or rewritten.
fn parse_widx_file(path: &std::path::Path, data: &[u8]) -> Result<Vec<CommitIndexEntry>> {
    if data.len() < FILE_HEADER_LEN {
        return Ok(Vec::new());
    }

    // `seal_file` sets the sealed flag only after every entry was fsynced, and
    // the batcher never appends to a file again after a restart, so only an
    // unsealed file can end mid-entry. A header that fails its own CRC is not
    // trusted to say "unsealed".
    let flags = u16::from_le_bytes([data[6], data[7]]);
    let unsealed = crc32c::crc32c(&data[..12]).to_le_bytes()[..] == data[12..16]
        && flags & FLAG_SEALED == 0;
    let flushed_count = (unsealed && flags & FLAG_COUNTS_FLUSHED != 0)
        .then(|| u32::from_le_bytes(data[8..12].try_into().unwrap()) as usize);

    let mut offset = FILE_HEADER_LEN;
    let mut entries = Vec::new();

    // Stop when fewer bytes remain than the smallest possible entry:
    //   4 (entry_len) + 65 (minimum body) + 4 (CRC) = 73 bytes.
    // This avoids trying to parse the 32-byte trailer as an entry.
    while offset + 73 <= data.len() {
        let entry_len = u32::from_le_bytes(data[offset..offset + 4].try_into().unwrap()) as usize;
        let entry_total = 4 + entry_len + 4;

        let valid = entry_len >= 65
            && offset + entry_total <= data.len()
            && crc32c::crc32c(&data[offset + 4..offset + 4 + entry_len]).to_le_bytes()[..]
                == data[offset + 4 + entry_len..offset + entry_total];
        if !valid {
            if data[offset..].iter().all(|&b| b == 0) {
                tracing::warn!(
                    file = %path.display(),
                    offset,
                    "commit index: zero-filled tail after power loss, ignoring it"
                );
            } else if unsealed
                && (65..=MAX_PLAUSIBLE_ENTRY_LEN).contains(&entry_len)
                && offset + entry_total > data.len()
            {
                tracing::warn!(
                    file = %path.display(),
                    offset,
                    "commit index: partially written final entry, ignoring it"
                );
            } else if flushed_count.is_some_and(|flushed| entries.len() >= flushed)
                && has_unwritten_sector(data, offset, entry_len)
            {
                tracing::warn!(
                    file = %path.display(),
                    offset,
                    "commit index: the last flush never finished, ignoring what it left"
                );
            } else {
                return Err(WabiError::Corrupt {
                    location: format!("commit index file {}", path.display()),
                    detail: format!(
                        "entry at offset={offset}: commit index entry corrupt; \
                         refusing to start, restore from backup or wait for the quarantine tool"
                    ),
                });
            }
            break;
        }

        let entry_bytes = &data[offset..offset + entry_total];
        let entry = CommitIndexEntry::decode(entry_bytes)?;
        entries.push(entry);
        offset += entry_total;
    }

    Ok(entries)
}

/// Is part of the entry at `offset` missing because a sector it lies in was
/// never written? New space in a file reads as zeros until it is written, so
/// such a sector is zero from the entry's start, or its own, to its end.
fn has_unwritten_sector(data: &[u8], offset: usize, entry_len: usize) -> bool {
    // An impossible length is itself what is missing: look at those 4 bytes.
    let entry_end = if (65..=MAX_PLAUSIBLE_ENTRY_LEN).contains(&entry_len) {
        offset + 4 + entry_len + 4
    } else {
        offset + 4
    };
    (offset / SECTOR_LEN..entry_end.min(data.len()).div_ceil(SECTOR_LEN)).any(|sector| {
        let start = offset.max(sector * SECTOR_LEN);
        let end = data.len().min((sector + 1) * SECTOR_LEN);
        data[start..end].iter().all(|&b| b == 0)
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    /// Build a simple entry for testing.
    fn test_entry(seq: u64) -> CommitIndexEntry {
        let mut device_hash = [0u8; 16];
        device_hash[0] = 0xAB;
        let mut cmd_hash = [0u8; 16];
        cmd_hash[0] = 0xCD;
        CommitIndexEntry {
            commit_seq: seq,
            timestamp_micros: (seq as i64) * 1_000_000,
            caller_user_id: 42,
            caller_device_id_hash: device_hash,
            command_name_hash: cmd_hash,
            has_idempotency_key: false,
            idempotency_key_hash: None,
            event_refs: vec![],
            payload_hashes: vec![],
        }
    }

    /// Read the index until it holds `expected` entries, or for ten seconds.
    /// Returns what was last read, so a caller's assertion reports the count.
    /// A fixed sleep here failed on a loaded machine: the flush includes an
    /// fsync, and 100 ms was not always enough.
    async fn entries_once_flushed(dir: &std::path::Path, expected: usize) -> Vec<CommitIndexEntry> {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let entries = read_all_entries(&dir.to_path_buf()).unwrap_or_default();
            if entries.len() >= expected || std::time::Instant::now() >= deadline {
                return entries;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    // -----------------------------------------------------------------------
    // batch_size triggers flush
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn batch_size_triggers_flush() {
        let dir = tempdir().unwrap();
        let (handle, fut) = new_batcher(
            dir.path().to_path_buf(),
            Some(3),
            Some(Duration::from_secs(60)),
        );
        tokio::spawn(fut);

        for seq in 1..=3 {
            handle.submit(test_entry(seq)).unwrap();
        }

        // The batch size is 3, so the batcher flushes without waiting for the
        // 60 s max_age. The flush fsyncs, so how long it takes depends on the
        // machine: wait for it instead of assuming a duration.
        let entries = entries_once_flushed(dir.path(), 3).await;
        assert_eq!(entries.len(), 3, "expected 3 entries after batch flush");
        assert_eq!(entries[0].commit_seq, 1);
        assert_eq!(entries[2].commit_seq, 3);
    }

    // -----------------------------------------------------------------------
    // max_age triggers flush
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn max_age_triggers_flush() {
        let dir = tempdir().unwrap();
        let (handle, fut) = new_batcher(
            dir.path().to_path_buf(),
            Some(100),
            Some(Duration::from_millis(10)),
        );
        tokio::spawn(fut);

        handle.submit(test_entry(1)).unwrap();

        // One entry is far below the batch size of 100, so only the 10 ms
        // max_age can flush it.
        let entries = entries_once_flushed(dir.path(), 1).await;
        assert_eq!(entries.len(), 1, "expected 1 entry after max_age flush");
        assert_eq!(entries[0].commit_seq, 1);
    }

    // -----------------------------------------------------------------------
    // explicit flush_now works
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn explicit_flush_now_works() {
        let dir = tempdir().unwrap();
        let (handle, fut) = new_batcher(
            dir.path().to_path_buf(),
            Some(100),
            Some(Duration::from_secs(60)),
        );
        tokio::spawn(fut);

        for seq in 1..=5 {
            handle.submit(test_entry(seq)).unwrap();
        }

        // Call flush_now — it should flush the 5 buffered entries synchronously.
        handle.flush_now().await.unwrap();

        let entries = read_all_entries(&dir.path().to_path_buf()).unwrap();
        assert_eq!(entries.len(), 5, "expected 5 entries after flush_now");
    }

    // -----------------------------------------------------------------------
    // creating a .widx file fsyncs its directory before any seal
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn new_widx_file_fsyncs_its_directory_on_creation() {
        use crate::storage::fsync::call_log;
        let dir = tempdir().unwrap();
        let dir_path = dir.path().to_path_buf();
        let (handle, fut) = new_batcher(dir_path.clone(), Some(100), Some(Duration::from_secs(60)));
        tokio::spawn(fut);

        // One entry plus flush_now creates the file without rotating or
        // sealing it, so seal_file's own fsync_dir cannot be the one counted.
        handle.submit(test_entry(1)).unwrap();
        handle.flush_now().await.unwrap();

        assert!(dir_path.join("00000000.widx").is_file());
        assert_eq!(
            call_log::count(&dir_path),
            1,
            "creating a .widx file must fsync its parent directory before any seal"
        );
    }

    // -----------------------------------------------------------------------
    // file rotation at 10,000 entries
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn file_rotation_at_10000_entries() {
        let dir = tempdir().unwrap();
        let (handle, fut) = new_batcher(
            dir.path().to_path_buf(),
            Some(5000),
            Some(Duration::from_secs(60)),
        );
        tokio::spawn(fut);

        for seq in 1..=10_001u64 {
            handle.submit(test_entry(seq)).unwrap();
        }

        // Flush everything synchronously.
        handle.flush_now().await.unwrap();

        // Two files should exist.
        let f0 = dir.path().join("00000000.widx");
        let f1 = dir.path().join("00000001.widx");
        assert!(f0.exists(), "first widx file should exist");
        assert!(f1.exists(), "second widx file (rotated) should exist");

        // A third file should NOT exist.
        let f2 = dir.path().join("00000002.widx");
        assert!(!f2.exists(), "third widx file should not exist");

        // Verify all 10,001 entries are readable in order.
        let all = read_all_entries(&dir.path().to_path_buf()).unwrap();
        assert_eq!(all.len(), 10_001);
        assert_eq!(all[0].commit_seq, 1);
        assert_eq!(all[10_000].commit_seq, 10_001);
    }

    // -----------------------------------------------------------------------
    // graceful shutdown flushes remaining
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn graceful_shutdown_flushes_remaining() {
        let dir = tempdir().unwrap();
        let (handle, fut) = new_batcher(
            dir.path().to_path_buf(),
            Some(100),
            Some(Duration::from_secs(60)),
        );
        let join = tokio::spawn(fut);

        for seq in 1..=7u64 {
            handle.submit(test_entry(seq)).unwrap();
        }

        // Drop the handle — this closes the channel and triggers graceful shutdown.
        drop(handle);

        // The batcher future should complete after flushing remaining entries.
        join.await.unwrap().unwrap();

        let entries = read_all_entries(&dir.path().to_path_buf()).unwrap();
        assert_eq!(
            entries.len(),
            7,
            "expected 7 entries after graceful shutdown"
        );
    }

    // -----------------------------------------------------------------------
    // entries in order
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn entries_in_order() {
        let dir = tempdir().unwrap();
        let (handle, fut) = new_batcher(
            dir.path().to_path_buf(),
            Some(4),
            Some(Duration::from_secs(60)),
        );
        tokio::spawn(fut);

        for seq in 1..=20u64 {
            handle.submit(test_entry(seq)).unwrap();
        }

        handle.flush_now().await.unwrap();

        let entries = read_all_entries(&dir.path().to_path_buf()).unwrap();
        assert_eq!(entries.len(), 20);
        for (i, e) in entries.iter().enumerate() {
            assert_eq!(e.commit_seq, (i + 1) as u64);
        }
    }

    // -----------------------------------------------------------------------
    // encode / decode round-trip for the test entry itself
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn batcher_handles_render_roundtrip() {
        let entry = CommitIndexEntry {
            commit_seq: 12345,
            timestamp_micros: 1_700_000_000_000_000,
            caller_user_id: 999,
            caller_device_id_hash: {
                let mut h = [0u8; 16];
                h[0] = 0xAA;
                h
            },
            command_name_hash: {
                let mut h = [0u8; 16];
                h[0] = 0xBB;
                h
            },
            has_idempotency_key: false,
            idempotency_key_hash: None,
            event_refs: vec![],
            payload_hashes: vec![],
        };

        let dir = tempdir().unwrap();
        let (handle, fut) = new_batcher(
            dir.path().to_path_buf(),
            Some(1),
            Some(Duration::from_secs(60)),
        );
        let _join = tokio::spawn(fut);

        handle.submit(entry.clone()).unwrap();
        handle.flush_now().await.unwrap();

        let loaded = read_all_entries(&dir.path().to_path_buf()).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0], entry);
    }

    // -----------------------------------------------------------------------
    // Power-loss tails are tolerated; other corruption refuses to open
    // -----------------------------------------------------------------------

    /// Size of one encoded `test_entry`: 4 (len) + 65 (body) + 4 (CRC).
    const TEST_ENTRY_LEN: usize = 73;

    /// Write `n` entries through the real batcher, fsync them, then kill the
    /// batcher without sealing — the on-disk state a power loss leaves behind.
    async fn write_unsealed(index_dir: &std::path::Path, n: u64) -> PathBuf {
        std::fs::create_dir_all(index_dir).unwrap();
        let (handle, fut) = new_batcher(
            index_dir.to_path_buf(),
            Some(100),
            Some(Duration::from_secs(60)),
        );
        let join = tokio::spawn(fut);
        for seq in 1..=n {
            handle.submit(test_entry(seq)).unwrap();
        }
        handle.flush_now().await.unwrap();
        join.abort();
        let _ = join.await;
        index_dir.join("00000000.widx")
    }

    fn engine_config(data_dir: &std::path::Path) -> crate::engine::WabiDbConfig {
        let mut config = crate::engine::WabiDbConfig::new(
            data_dir.to_path_buf(),
            crate::crypto::bootstrap::BootstrapSource::Provided([0x5c; 32]),
        );
        config.allow_init = true;
        config
    }

    async fn open_engine(data_dir: &std::path::Path) -> Result<crate::engine::WabiDbEngine> {
        crate::engine::WabiDbEngine::open(engine_config(data_dir)).await
    }

    /// Append the first 100 bytes of a 205-byte entry (4 event refs): a
    /// partially written final entry long enough to reach the entry checks.
    fn append_partial_entry(widx: &std::path::Path) {
        let mut entry = test_entry(4);
        entry.event_refs = (0..4)
            .map(|i| crate::commit_index::record::StreamRef {
                stream_id_hash: [i; 16],
                stream_kind: 1,
                segment_id: 0,
                offset: 0,
                length: 0,
            })
            .collect();
        let encoded = entry.encode();
        assert_eq!(encoded.len(), 205);
        let mut f = std::fs::OpenOptions::new().append(true).open(widx).unwrap();
        std::io::Write::write_all(&mut f, &encoded[..100]).unwrap();
    }

    fn indexed_seqs(index_dir: &std::path::Path) -> Vec<u64> {
        read_all_entries(&index_dir.to_path_buf())
            .unwrap()
            .iter()
            .map(|e| e.commit_seq)
            .collect()
    }

    #[tokio::test]
    async fn zero_filled_tail_keeps_entries_and_engine_opens() {
        let dir = tempdir().unwrap();
        let index_dir = dir.path().join("global").join("commit-index");
        let widx = write_unsealed(&index_dir, 3).await;

        // Delayed allocation after power loss: the file grows but the new
        // blocks read back as zeros.
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&widx)
            .unwrap();
        std::io::Write::write_all(&mut f, &[0u8; 200]).unwrap();
        drop(f);

        let engine = open_engine(dir.path()).await.unwrap();
        assert_eq!(engine.barrier().current(), 3);

        let entries = read_all_entries(&index_dir).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[2].commit_seq, 3);
    }

    #[tokio::test]
    async fn truncated_third_entry_keeps_first_two_and_engine_opens() {
        let dir = tempdir().unwrap();
        let index_dir = dir.path().join("global").join("commit-index");
        let widx = write_unsealed(&index_dir, 3).await;

        let cut = FILE_HEADER_LEN + 2 * TEST_ENTRY_LEN + TEST_ENTRY_LEN / 2;
        let f = std::fs::OpenOptions::new().write(true).open(&widx).unwrap();
        f.set_len(cut as u64).unwrap();
        drop(f);

        let entries = read_all_entries(&index_dir).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1].commit_seq, 2);

        let engine = open_engine(dir.path()).await.unwrap();
        assert_eq!(engine.barrier().current(), 2);
    }

    /// Case (b): an unsealed file ending in a partially written entry.
    #[tokio::test]
    async fn partial_final_entry_in_unsealed_file_keeps_prior_entries_and_engine_opens() {
        let dir = tempdir().unwrap();
        let index_dir = dir.path().join("global").join("commit-index");
        let widx = write_unsealed(&index_dir, 3).await;
        append_partial_entry(&widx);

        let engine = open_engine(dir.path()).await.unwrap();
        assert_eq!(engine.barrier().current(), 3);
        assert_eq!(indexed_seqs(&index_dir), vec![1, 2, 3]);
    }

    /// After recovering from a partial entry in file 0, the next commit goes to
    /// file 1. File 0 is no longer the newest, but it is still unsealed, so the
    /// following restart must accept the same tail.
    #[tokio::test]
    async fn partial_final_entry_survives_a_second_restart_after_new_commits() {
        use crate::format::record::RecordKind;
        use crate::projections::room_placement::{self, RoomPlacementRecord};
        use crate::sequencer::types::{CommandCommit, EventToWrite};

        let dir = tempdir().unwrap();
        let index_dir = dir.path().join("global").join("commit-index");
        let widx = write_unsealed(&index_dir, 3).await;
        append_partial_entry(&widx);

        // Restart 1: recover, then commit through the engine's own batcher.
        let engine = open_engine(dir.path()).await.unwrap();
        let stream = room_placement::stream_id("ch_restart");
        engine.get_or_create_stream_key(&stream).await.unwrap();
        engine
            .run_command(CommandCommit {
                caller_user_id: 0,
                caller_device_id: "widx-restart-test".into(),
                command_name: "test_placement".into(),
                idempotency_key: None,
                room_owner_precondition: None,
                events: vec![EventToWrite {
                    stream_id: stream,
                    event_type: room_placement::EVENT.into(),
                    stream_kind: 6,
                    record_kind: RecordKind::Event,
                    plaintext: serde_json::to_vec(&RoomPlacementRecord {
                        schema_version: 1,
                        channel_id: "ch_restart".into(),
                        epoch: 1,
                        owner_node_id: "local".into(),
                        replica_node_ids: vec![],
                    })
                    .unwrap(),
                }],
                essential: true,
                response_tx: tokio::sync::oneshot::channel().0,
            })
            .await
            .unwrap();
        assert!(index_dir.join("00000001.widx").exists());
        let committed = engine.barrier().current();
        assert_eq!(committed, 4);
        drop(engine);
        drop(crate::tests::wait_for_stopped_engine(dir.path()).await);

        // Restart 2: the tail in file 0 is still accepted; every commit is present.
        let engine = crate::tests::reopen_after_drop(engine_config(dir.path()), None)
            .await
            .unwrap();
        assert_eq!(engine.barrier().current(), committed);
        assert_eq!(indexed_seqs(&index_dir), vec![1, 2, 3, 4]);
    }

    /// Open must fail, and the error must name the file and the bad offset.
    async fn assert_open_refused(data_dir: &std::path::Path, offset: usize) {
        let error = match open_engine(data_dir).await {
            Ok(_) => panic!("engine opened over a corrupt commit index"),
            Err(error) => error.to_string(),
        };
        assert!(error.contains("00000000.widx"), "{error}");
        assert!(error.contains(&format!("offset={offset}")), "{error}");
        assert!(error.contains("refusing to start"), "{error}");
    }

    /// A bad entry followed by non-zero bytes in a sealed file is corruption
    /// of an acknowledged commit, not a power-loss tail.
    #[tokio::test]
    async fn corrupt_middle_entry_in_sealed_file_refuses_to_open() {
        let dir = tempdir().unwrap();
        let index_dir = dir.path().join("global").join("commit-index");
        std::fs::create_dir_all(&index_dir).unwrap();
        let (handle, fut) =
            new_batcher(index_dir.clone(), Some(100), Some(Duration::from_secs(60)));
        let join = tokio::spawn(fut);
        for seq in 1..=3 {
            handle.submit(test_entry(seq)).unwrap();
        }
        drop(handle); // graceful shutdown seals the file
        join.await.unwrap().unwrap();

        let widx = index_dir.join("00000000.widx");
        let mut bytes = std::fs::read(&widx).unwrap();
        assert_eq!(bytes[6..8], 0x0001u16.to_le_bytes(), "file must be sealed");
        let entry2 = FILE_HEADER_LEN + TEST_ENTRY_LEN;
        assert_eq!(entry2, 89);
        bytes[entry2 + 4 + 10] ^= 0xFF; // flip one byte in entry 2's body
        std::fs::write(&widx, &bytes).unwrap();

        assert_open_refused(dir.path(), entry2).await;
    }

    /// Size of one entry of `write_two_flushes`, which has one payload hash.
    const HASHED_ENTRY_LEN: usize = TEST_ENTRY_LEN + 32;

    /// Ten entries in two flushes of five: 1-5 were acknowledged before 6-10
    /// were written. The second flush is bytes 541 to 1,065 of the file.
    async fn write_two_flushes(index_dir: &std::path::Path) -> PathBuf {
        std::fs::create_dir_all(index_dir).unwrap();
        let (handle, fut) = new_batcher(
            index_dir.to_path_buf(),
            Some(100),
            Some(Duration::from_secs(60)),
        );
        let join = tokio::spawn(fut);
        for flush in [1..=5, 6..=10] {
            for seq in flush {
                let mut entry = test_entry(seq);
                entry.payload_hashes = vec![[0xEE; 32]];
                handle.submit(entry).unwrap();
            }
            handle.flush_now().await.unwrap();
        }
        join.abort();
        let _ = join.await;
        index_dir.join("00000000.widx")
    }

    /// Set `range` of the file to zeros, as if those bytes were never written.
    fn blank(widx: &std::path::Path, range: std::ops::Range<usize>) {
        let mut bytes = std::fs::read(widx).unwrap();
        bytes[range].fill(0);
        std::fs::write(widx, &bytes).unwrap();
    }

    /// Case (c): the power went during the second flush. Its last bytes are on
    /// the disk, the sector before them is not.
    #[tokio::test]
    async fn gap_in_the_unfinished_last_flush_keeps_earlier_flushes_and_engine_opens() {
        let dir = tempdir().unwrap();
        let index_dir = dir.path().join("global").join("commit-index");
        let widx = write_two_flushes(&index_dir).await;
        let entry6 = FILE_HEADER_LEN + 5 * HASHED_ENTRY_LEN;
        assert_eq!(entry6, 541);
        blank(&widx, entry6..1024);
        let bytes = std::fs::read(&widx).unwrap();
        assert_eq!(bytes.len(), 1066);
        assert_ne!(bytes[1024..], [0; 42]);

        let engine = open_engine(dir.path()).await.unwrap();
        assert_eq!(engine.barrier().current(), 5);
        assert_eq!(indexed_seqs(&index_dir), vec![1, 2, 3, 4, 5]);
    }

    /// The same kind of gap, but in entries that an earlier flush had saved:
    /// acknowledged commits are missing, so this is not an unfinished flush.
    #[tokio::test]
    async fn gap_in_an_earlier_flush_refuses_to_open() {
        let dir = tempdir().unwrap();
        let index_dir = dir.path().join("global").join("commit-index");
        let widx = write_two_flushes(&index_dir).await;
        let entry4 = FILE_HEADER_LEN + 3 * HASHED_ENTRY_LEN;
        blank(&widx, entry4..SECTOR_LEN);
        assert_open_refused(dir.path(), entry4).await;
    }

    /// Damage in the last flush that is not a missing sector.
    #[tokio::test]
    async fn changed_bytes_in_the_last_flush_refuse_to_open() {
        let dir = tempdir().unwrap();
        let index_dir = dir.path().join("global").join("commit-index");
        let widx = write_two_flushes(&index_dir).await;
        let entry7 = FILE_HEADER_LEN + 6 * HASHED_ENTRY_LEN;
        blank(&widx, entry7 + 20..entry7 + 60);
        assert_open_refused(dir.path(), entry7).await;
    }

    /// A file from a build that did not record the count cannot say which
    /// entries were acknowledged, so a gap in it still refuses.
    #[tokio::test]
    async fn gap_in_a_file_without_a_flushed_count_refuses_to_open() {
        let dir = tempdir().unwrap();
        let index_dir = dir.path().join("global").join("commit-index");
        let widx = write_two_flushes(&index_dir).await;
        let mut bytes = std::fs::read(&widx).unwrap();
        assert_eq!(bytes[..FILE_HEADER_LEN], make_file_header(FLAG_COUNTS_FLUSHED, 5));
        bytes[..FILE_HEADER_LEN].copy_from_slice(&make_file_header(0, 0));
        std::fs::write(&widx, &bytes).unwrap();
        let entry6 = FILE_HEADER_LEN + 5 * HASHED_ENTRY_LEN;
        blank(&widx, entry6..1024);
        assert_open_refused(dir.path(), entry6).await;
    }

    /// Same rule in the current (last, unsealed) file: entry 3 follows the
    /// bad CRC, so the bytes after it are not a tail.
    #[tokio::test]
    async fn bad_crc_in_current_file_refuses_to_open() {
        let dir = tempdir().unwrap();
        let index_dir = dir.path().join("global").join("commit-index");
        let widx = write_unsealed(&index_dir, 3).await;

        let mut bytes = std::fs::read(&widx).unwrap();
        let entry2 = FILE_HEADER_LEN + TEST_ENTRY_LEN;
        let crc = entry2 + TEST_ENTRY_LEN - 4..entry2 + TEST_ENTRY_LEN;
        assert_ne!(bytes[crc.clone()], [0xDE, 0xAD, 0xBE, 0xEF]);
        bytes[crc].copy_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF]);
        std::fs::write(&widx, &bytes).unwrap();

        assert_open_refused(dir.path(), entry2).await;
    }
}
