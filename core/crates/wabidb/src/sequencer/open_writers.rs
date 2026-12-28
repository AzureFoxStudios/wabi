//! The segment files the sequencer has open for writing.
//!
//! Every message with a reaction is a stream of its own, so a busy server
//! writes to more streams than it may have files open. Only the ones used last
//! stay open; an older one is closed and continued at its end when its stream
//! is written to again.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use super::{create_dir_durable, stream_events_dir, EventToWrite};
use crate::error::Result;
use crate::stream_log::segment_writer::SegmentWriter;

/// Far below the usual limit of 1,024 open files, which connections share.
pub(super) const MAX_OPEN: usize = 128;

struct Open {
    writer: SegmentWriter,
    last_used: u64,
}

#[derive(Default)]
pub(super) struct OpenWriters {
    open: HashMap<String, Open>,
    /// Closed only to save a file handle: the segment and its length.
    closed: HashMap<String, (PathBuf, u64)>,
    clock: u64,
}

impl OpenWriters {
    /// The writer of the event's stream: open, reopened, or on a new segment.
    pub(super) async fn for_event(&mut self, data_dir: &Path, event: &EventToWrite) -> Result<&mut SegmentWriter> {
        let stream_id = event.stream_id.as_str();
        self.clock += 1;
        if !self.open.contains_key(stream_id) {
            self.make_room().await?;
            let continued = match self.closed.remove(stream_id) {
                Some((path, length)) => SegmentWriter::reopen(path, length, stream_id.to_string()).await?,
                None => None,
            };
            let writer = match continued {
                Some(writer) => writer,
                None => {
                    // Resolve the directory only when opening a segment: the
                    // raw/encoded choice is made once, not on every append.
                    let events_dir = stream_events_dir(data_dir, event.stream_kind, stream_id)?;
                    create_dir_durable(data_dir, &events_dir).await?;
                    SegmentWriter::open(&events_dir, stream_id.to_string()).await?
                }
            };
            self.open.insert(stream_id.to_string(), Open { writer, last_used: 0 });
        }
        let entry = self.open.get_mut(stream_id).expect("opened above");
        entry.last_used = self.clock;
        Ok(&mut entry.writer)
    }

    /// Closing syncs, so nothing of a command that is being written is lost.
    async fn make_room(&mut self) -> Result<()> {
        while self.open.len() >= MAX_OPEN {
            let oldest = self.open.iter().min_by_key(|(_, entry)| entry.last_used).map(|(id, _)| id.clone());
            let Some(id) = oldest else { break };
            let Some(entry) = self.open.remove(&id) else { break };
            let end = (entry.writer.path().to_path_buf(), entry.writer.cursor());
            entry.writer.close().await?;
            self.closed.insert(id, end);
        }
        Ok(())
    }

    pub(super) fn get_mut(&mut self, stream_id: &str) -> Option<&mut SegmentWriter> {
        self.open.get_mut(stream_id).map(|entry| &mut entry.writer)
    }

    /// The stream's next record begins a new segment.
    pub(super) fn remove(&mut self, stream_id: &str) -> Option<SegmentWriter> {
        self.closed.remove(stream_id);
        self.open.remove(stream_id).map(|entry| entry.writer)
    }

    pub(super) async fn close_all(&mut self) {
        for (_, entry) in self.open.drain() {
            let _ = entry.writer.close().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::format::record::{RecordHeader, RecordKind};
    use crate::stream_log::segment_reader::SegmentReader;

    fn event(stream: usize) -> EventToWrite {
        EventToWrite {
            stream_id: format!("reactions:msg_{stream}"),
            event_type: "reaction_added".into(),
            stream_kind: 1,
            record_kind: RecordKind::Event,
            plaintext: vec![],
        }
    }

    async fn write(writers: &mut OpenWriters, dir: &Path, stream: usize, seq: u64) -> PathBuf {
        let writer = writers.for_event(dir, &event(stream)).await.unwrap();
        writer.append(&RecordHeader::new(RecordKind::Event, seq, [7; 16], 5, 0), b"hello").await.unwrap();
        writer.path().to_path_buf()
    }

    async fn numbers(path: &Path) -> Vec<u64> {
        let records = SegmentReader::open(path).await.unwrap().read_records().await.unwrap();
        records.iter().map(|record| record.header.commit_seq).collect()
    }

    /// 1,000 messages with reactions once meant 1,000 open files, and then no
    /// message could be saved and nobody could connect.
    #[tokio::test]
    async fn more_streams_than_open_files_keep_one_whole_segment_each() {
        let dir = tempfile::tempdir().unwrap();
        let mut writers = OpenWriters::default();
        let streams = MAX_OPEN + 40;
        let mut paths = vec![];
        for stream in 0..streams {
            paths.push(write(&mut writers, dir.path(), stream, stream as u64 + 1).await);
            assert!(writers.open.len() <= MAX_OPEN);
        }
        for stream in 0..streams {
            let again = write(&mut writers, dir.path(), stream, 1000 + stream as u64).await;
            assert_eq!(again, paths[stream], "the same file goes on");
        }
        writers.close_all().await;
        for (stream, path) in paths.iter().enumerate() {
            assert_eq!(numbers(path).await, [stream as u64 + 1, 1000 + stream as u64]);
        }
    }

    #[tokio::test]
    async fn a_closed_segment_that_changed_or_was_let_go_is_not_continued() {
        let dir = tempfile::tempdir().unwrap();
        let mut writers = OpenWriters::default();
        let first = write(&mut writers, dir.path(), 0, 1).await;
        let second = write(&mut writers, dir.path(), 1, 2).await;
        for stream in 2..MAX_OPEN + 2 {
            write(&mut writers, dir.path(), stream, 3).await;
        }
        assert_eq!(writers.closed.len(), 2);
        std::fs::OpenOptions::new().write(true).open(&first).unwrap().set_len(20).unwrap();
        assert!(writers.remove(&event(1).stream_id).is_none());
        assert_ne!(write(&mut writers, dir.path(), 0, 9).await, first);
        assert_ne!(write(&mut writers, dir.path(), 1, 9).await, second);
    }
}
