//! A start with the wrong root key is refused before anything is written, and
//! a server whose key is right, or cannot be judged, always starts.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::key_check::{check, try_root_key, KeyVerdict};
use crate::crypto::bootstrap::BootstrapSource;
use crate::engine::{WabiDbConfig, WabiDbEngine};
use crate::error::WabiError;
use crate::format::record::RecordKind;
use crate::sequencer::types::{CommandCommit, EventToWrite};

const RIGHT: [u8; 32] = [0x11; 32];
const OTHER: [u8; 32] = [0x22; 32];

fn config(path: &Path, key: [u8; 32]) -> WabiDbConfig {
    let mut config = WabiDbConfig::new(path.to_path_buf(), BootstrapSource::Provided(key));
    config.allow_init = true;
    config
}

async fn write(engine: &WabiDbEngine, stream: &str, count: usize) {
    for number in 0..count {
        try_write(engine, stream, number).await.unwrap();
    }
}

async fn try_write(engine: &WabiDbEngine, stream: &str, number: usize) -> crate::error::Result<()> {
    engine.get_or_create_stream_key(stream).await?;
    {
        let (response_tx, _rx) = tokio::sync::oneshot::channel();
        engine
            .run_command(CommandCommit {
                room_owner_precondition: None,
                caller_user_id: 1,
                caller_device_id: "key-check".into(),
                command_name: "note".into(),
                idempotency_key: None,
                events: vec![EventToWrite {
                    stream_id: stream.into(),
                    event_type: "key_check_note".into(),
                    stream_kind: 1,
                    record_kind: RecordKind::Event,
                    plaintext: format!("note {number}").into_bytes(),
                }],
                essential: true,
                response_tx,
            })
            .await?;
    }
    Ok(())
}

/// A write the full disk cut off half way is refused, and what is written after
/// it, once there is room again, can be read back from the log.
#[tokio::test]
async fn what_is_written_after_a_full_disk_survives_a_rebuild() {
    let dir = tempfile::tempdir().unwrap();
    let engine = WabiDbEngine::open(config(dir.path(), RIGHT)).await.unwrap();
    write(&engine, "ch_notes", 2).await;
    crate::stream_log::segment_writer::test_full_disk::once_below(dir.path(), "wseg");
    assert!(try_write(&engine, "ch_notes", 2).await.is_err());
    write(&engine, "ch_notes", 3).await;
    engine.close_for_tests().await.unwrap();
    crate::engine::ProjectionState::remove_saved_projections_for_tests(dir.path());
    let engine = WabiDbEngine::open(config(dir.path(), RIGHT)).await.unwrap();
    assert_eq!(engine.projection_state().applied_commit_seq(), 6);
    write(&engine, "ch_notes", 1).await;
    engine.close_for_tests().await.unwrap();
}

/// The same for the commit index. The engine then takes no more writes, and a
/// clean stop and a new start bring everything back that was confirmed.
#[tokio::test]
async fn a_full_disk_at_the_commit_index_stops_writing_and_a_restart_repairs_it() {
    let dir = tempfile::tempdir().unwrap();
    let engine = WabiDbEngine::open(config(dir.path(), RIGHT)).await.unwrap();
    write(&engine, "ch_notes", 2).await;
    crate::stream_log::segment_writer::test_full_disk::once_below(dir.path(), "widx");
    assert!(try_write(&engine, "ch_notes", 2).await.is_err());
    assert!(try_write(&engine, "ch_notes", 3).await.is_err());
    assert!(!engine.is_healthy());
    assert!(engine.halt_reason().unwrap().contains("No space left on device"));
    let _ = engine.close_for_tests().await;
    let engine = WabiDbEngine::open(config(dir.path(), RIGHT)).await.unwrap();
    assert_eq!(engine.projection_state().applied_commit_seq(), 2);
    write(&engine, "ch_notes", 1).await;
    engine.close_for_tests().await.unwrap();
    crate::engine::ProjectionState::remove_saved_projections_for_tests(dir.path());
    WabiDbEngine::open(config(dir.path(), RIGHT)).await.unwrap().close_for_tests().await.unwrap();
}

/// Open with `key`, write, close.
async fn session(path: &Path, key: [u8; 32], count: usize) {
    let engine = WabiDbEngine::open(config(path, key)).await.unwrap();
    write(&engine, "ch_notes", count).await;
    engine.close_for_tests().await.unwrap();
}

fn contents(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut found = BTreeMap::new();
    let mut open = vec![root.to_path_buf()];
    while let Some(dir) = open.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                open.push(path);
            } else if path.file_name().unwrap() != ".lock" {
                found.insert(path.clone(), std::fs::read(&path).unwrap());
            }
        }
    }
    found
}

fn segment(root: &Path) -> PathBuf {
    contents(root).into_keys().find(|path| path.extension().is_some_and(|e| e == "wseg")).unwrap()
}

async fn refused(path: &Path, key: [u8; 32]) {
    match WabiDbEngine::open(config(path, key)).await {
        Err(WabiError::WrongRootKey { .. }) => {}
        Err(other) => panic!("refused for another reason: {other}"),
        Ok(_) => panic!("the wrong key was accepted"),
    }
}

#[tokio::test]
async fn another_key_is_refused_and_nothing_is_changed() {
    for entries in [1, 2, 3, 50] {
        let dir = tempfile::tempdir().unwrap();
        session(dir.path(), RIGHT, entries).await;
        let before = contents(dir.path());
        refused(dir.path(), OTHER).await;
        assert_eq!(contents(dir.path()), before, "{entries} entries");
        // A lost manifest is not made anew by a refused start either.
        let manifest = dir.path().join("storage-manifest.json");
        let kept = std::fs::read(&manifest).unwrap();
        std::fs::remove_file(&manifest).unwrap();
        refused(dir.path(), OTHER).await;
        assert!(!manifest.exists());
        std::fs::write(&manifest, kept).unwrap();
        // The right key goes on as if nothing had happened.
        session(dir.path(), RIGHT, 1).await;
        assert_eq!(try_root_key(dir.path(), &RIGHT).await.unwrap(), KeyVerdict::Opens { not_opened: vec![] });
    }
}

/// What the check prevents, seen with the check waved through: after writing
/// with another key, the log can be rebuilt with neither.
#[tokio::test]
async fn writing_with_another_key_ruins_the_rebuild_for_both_keys() {
    let dir = tempfile::tempdir().unwrap();
    session(dir.path(), RIGHT, 5).await;
    let mut accepting = config(dir.path(), OTHER);
    accepting.accept_unmatched_root_key = true;
    // A clean stop leaves a snapshot, so the wrong key goes unnoticed.
    let engine = WabiDbEngine::open(config(dir.path(), RIGHT)).await.unwrap();
    engine.projection_state().save_snapshot(dir.path()).unwrap();
    engine.close_for_tests().await.unwrap();
    let engine = WabiDbEngine::open(accepting).await.unwrap();
    write(&engine, "ch_notes", 1).await;
    engine.projection_state().save_snapshot(dir.path()).unwrap();
    engine.close_for_tests().await.unwrap();
    // Such a server keeps working with either key, as it did before.
    session(dir.path(), OTHER, 0).await;
    session(dir.path(), RIGHT, 0).await;
    std::fs::remove_file(crate::engine::ProjectionState::snapshot_path(dir.path())).unwrap();
    for key in [RIGHT, OTHER] {
        let error = WabiDbEngine::open(config(dir.path(), key)).await.unwrap_err().to_string();
        assert!(error.contains("not all indexed events could be recovered"), "{error}");
    }
}

#[tokio::test]
async fn an_empty_server_takes_any_key() {
    let dir = tempfile::tempdir().unwrap();
    session(dir.path(), RIGHT, 0).await;
    session(dir.path(), OTHER, 0).await;
    assert_eq!(try_root_key(dir.path(), &RIGHT).await.unwrap(), KeyVerdict::Undecided);
    assert_eq!(try_root_key(&dir.path().join("not-there"), &RIGHT).await.unwrap(), KeyVerdict::Undecided);
}

#[tokio::test]
async fn damage_and_quarantine_never_count_against_the_key() {
    let dir = tempfile::tempdir().unwrap();
    session(dir.path(), RIGHT, 1).await;
    let path = segment(dir.path());
    let good = std::fs::read(&path).unwrap();
    let verdict = || async { try_root_key(dir.path(), &OTHER).await.unwrap() };
    assert_eq!(verdict().await, KeyVerdict::OpensNone { tried: 1 });

    let mut flipped = good.clone();
    flipped[60] ^= 1;
    for damaged in [&flipped[..], &good[..50], &[]] {
        std::fs::write(&path, damaged).unwrap();
        assert_eq!(verdict().await, KeyVerdict::Undecided);
    }
    std::fs::remove_file(&path).unwrap();
    assert_eq!(verdict().await, KeyVerdict::Undecided);
    std::fs::write(&path, &good).unwrap();
    super::quarantine::append(dir.path(), 1).unwrap();
    assert_eq!(verdict().await, KeyVerdict::Undecided);
}

/// A record that was stored before records were encrypted.
#[tokio::test]
async fn a_record_from_before_encryption_does_not_count() {
    let dir = tempfile::tempdir().unwrap();
    session(dir.path(), RIGHT, 1).await;
    let path = segment(dir.path());
    let mut entries = crate::commit_index::batcher::read_all_entries(&dir.path().join("global/commit-index")).unwrap();
    let length = entries[0].event_refs[0].length as usize;
    let old = crate::stream_log::segment_reader::record_at_offset(&path, 0).await.unwrap();
    let mut payload = br#"{"old":""#.to_vec();
    payload.resize(old.payload.len() - 2, b'x');
    payload.extend(br#""}"#);
    let header = crate::format::record::RecordHeader::new(
        RecordKind::Event, 1, old.header.stream_id_hash, payload.len() as u32,
        crate::format::record::payload_crc32c(&payload),
    );
    entries[0].payload_hashes = vec![*blake3::hash(&payload).as_bytes()];
    let mut bytes = header.encode().to_vec();
    bytes.extend(payload);
    bytes.resize(length, 0);
    std::fs::write(&path, bytes).unwrap();
    for key in [RIGHT, OTHER] {
        assert_eq!(check(dir.path(), &key, &entries).await, KeyVerdict::Undecided);
    }
}

/// A server that went through a change of key in the past keeps starting,
/// wherever the change lies.
#[tokio::test]
async fn data_with_two_keys_starts_with_either() {
    for (first, second) in [(200, 1), (1, 200), (100, 100)] {
        let dir = tempfile::tempdir().unwrap();
        session(dir.path(), RIGHT, first).await;
        let engine = WabiDbEngine::open(config(dir.path(), RIGHT)).await.unwrap();
        engine.projection_state().save_snapshot(dir.path()).unwrap();
        engine.close_for_tests().await.unwrap();
        let mut accepting = config(dir.path(), OTHER);
        accepting.accept_unmatched_root_key = true;
        let engine = WabiDbEngine::open(accepting).await.unwrap();
        write(&engine, "ch_notes", second).await;
        engine.projection_state().save_snapshot(dir.path()).unwrap();
        engine.close_for_tests().await.unwrap();
        for key in [RIGHT, OTHER] {
            let KeyVerdict::Opens { not_opened } = try_root_key(dir.path(), &key).await.unwrap() else {
                panic!("{first}/{second}");
            };
            assert!(!not_opened.is_empty());
            WabiDbEngine::open(config(dir.path(), key)).await.unwrap().close_for_tests().await.unwrap();
        }
    }
}

#[tokio::test]
async fn many_streams_are_looked_through_quickly() {
    let dir = tempfile::tempdir().unwrap();
    session(dir.path(), RIGHT, 100).await;
    for number in 0..5_000 {
        std::fs::create_dir_all(dir.path().join(format!("streams/channel/ch_{number}/events"))).unwrap();
    }
    let started = std::time::Instant::now();
    assert!(matches!(try_root_key(dir.path(), &OTHER).await.unwrap(), KeyVerdict::OpensNone { tried } if tried > 40));
    println!("5,000 streams, 65 records: {:?}", started.elapsed());
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
}

/// One commit that is damaged, or set aside by the operator, does not switch the
/// check off for all the others. The right key is never refused for it.
#[tokio::test]
async fn one_unreadable_commit_does_not_end_the_check() {
    for quarantined in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        session(dir.path(), RIGHT, 50).await;
        let engine = WabiDbEngine::open(config(dir.path(), RIGHT)).await.unwrap();
        engine.projection_state().save_snapshot(dir.path()).unwrap();
        engine.close_for_tests().await.unwrap();
        if quarantined {
            super::quarantine::append(dir.path(), 1).unwrap();
        } else {
            let path = segment(dir.path());
            let mut bytes = std::fs::read(&path).unwrap();
            bytes[60] ^= 1;
            std::fs::write(&path, bytes).unwrap();
        }
        assert!(matches!(try_root_key(dir.path(), &OTHER).await.unwrap(), KeyVerdict::OpensNone { tried } if tried > 40));
        refused(dir.path(), OTHER).await;
        session(dir.path(), RIGHT, 1).await;
    }
}

/// A number that a file beside the database names is not given out, and one no
/// real server comes near moves nothing.
#[tokio::test]
async fn numbers_in_use_are_skipped_and_wild_ones_are_not_followed() {
    let dir = tempfile::tempdir().unwrap();
    session(dir.path(), RIGHT, 5).await;
    let mut named = config(dir.path(), RIGHT);
    named.numbers_in_use = vec![3, 40, 999_999_999_999];
    let engine = WabiDbEngine::open(named).await.unwrap();
    write(&engine, "ch_notes", 1).await;
    assert_eq!(engine.projection_state().applied_commit_seq(), 41);
    engine.close_for_tests().await.unwrap();
    crate::engine::ProjectionState::remove_saved_projections_for_tests(dir.path());
    let engine = WabiDbEngine::open(config(dir.path(), RIGHT)).await.unwrap();
    write(&engine, "ch_notes", 1).await;
    assert_eq!(engine.projection_state().applied_commit_seq(), 42);
    engine.close_for_tests().await.unwrap();
}
