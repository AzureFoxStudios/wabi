//! Folders that real older versions wrote, in `tests/fixtures`:
//!
//! - `before_sqlite`: the last version with a log. `stopped` is a folder after an
//!   ordinary end, `cut_off` the same one as a power cut leaves it: its saved
//!   tables are older than its messages, and those are older than its log. Both
//!   hold the same changes, and `expected.txt` has every row as that version had
//!   it. `make_fixture.rs.txt` says how they were made.
//! - `pre_versioning_records`: a version from the summer of 2026 ([`old_records`]).

mod old_records;

use super::old_messages::OldMessage;
use super::*;
use crate::command::{EventToWrite, RoomOwnerPrecondition};
use crate::domain_modules::{DomainIndexes, DomainProjection};
use crate::engine::WabiDbEngine;
use crate::projections::messages::{self, MessageRecord, MessagesProjection};
use crate::projections::records::record_of;
use crate::projections::{room_placement, test_poison};
use crate::store::writer::LatestTime;
use crate::store::{ON_A_NETWORK_SHARE, ROOM_FOR_PAGES};
#[cfg(target_os = "linux")]
use crate::tests::fake_disk::FakeDisk;
use crate::tests::{command, config, event, open, ROOT_KEY};
use rusqlite::types::ValueRef;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;

/// How many changes `before_sqlite` holds.
const WRITTEN: u64 = 63;
const FOLDERS: [&str; 2] = ["stopped", "cut_off"];
const SNAPSHOT: &str = "projections/snapshot.json";
const MODEL: &str = "projections/read-model.sqlite3";

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name)
}

fn copy(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), &target).unwrap();
        }
    }
}

/// A copy of one of the folders, to be opened.
fn old(name: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    copy(&fixture("before_sqlite").join(name), dir.path());
    dir
}

/// Every file in a folder. The lock file and the index that SQLite makes while
/// it reads a write-ahead log hold no data.
fn files(folder: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut found = BTreeMap::new();
    let mut folders = vec![folder.to_owned()];
    while let Some(path) = folders.pop() {
        for entry in std::fs::read_dir(path).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if path.is_dir() {
                folders.push(path);
            } else if name != ".lock" && !name.ends_with("-shm") {
                let bytes = std::fs::read(&path).unwrap();
                found.insert(path.strip_prefix(folder).unwrap().to_owned(), bytes);
            }
        }
    }
    found
}

/// What is in the folder with the older files. The note is not from them, and is always there.
#[track_caller]
fn kept(folder: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut found = files(&folder.join(KEPT));
    assert!(found.remove(Path::new(folder::NOTE)).is_some(), "there is no note: {:?}", found.keys());
    found
}

/// As if the server had run on enough days.
async fn forget(engine: &Arc<WabiDbEngine>) -> Result<OlderFiles> {
    let mut said = OlderFiles::None;
    for day in 1..=DAYS_KEPT as i64 {
        said = engine.forget_older_files_on(day).await?;
    }
    Ok(said)
}

/// Why the older files stay.
#[track_caller]
fn why(said: OlderFiles) -> String {
    let OlderFiles::Stay(why) = said else { panic!("they do not stay: {said:?}") };
    why
}

/// Every row: its table, then the columns in hex, as in `expected.txt`.
fn rows(state: &ProjectionState) -> BTreeSet<String> {
    // What the older version wrote for a table with columns of its own.
    const COLUMNS: [(&str, &str); 3] = [
        ("channels", "key, record"),
        ("channel_members", "key, user_id, record"),
        ("channel_membership_versions", "key, record"),
    ];
    let mut found = BTreeSet::new();
    state
        .for_each_index_row(|table, key, value| {
            found.insert(format!("{table} {} {}", hex::encode(key), hex::encode(value)));
            Ok(true)
        })
        .unwrap();
    for (table, columns) in COLUMNS {
        state
            .read(|sql| {
                let mut query = sql.prepare(&format!("SELECT {columns} FROM {table}")).unwrap();
                let width = query.column_count();
                let mut rows = query.query([]).unwrap();
                while let Some(row) = rows.next().unwrap() {
                    let columns = (0..width).map(|column| match row.get_ref(column).unwrap() {
                        ValueRef::Integer(number) => hex::encode(number.to_le_bytes()),
                        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => hex::encode(bytes),
                        other => panic!("{other:?} in {table}"),
                    });
                    found.insert(format!("{table} {}", columns.collect::<Vec<_>>().join(" ")));
                }
                Ok(())
            })
            .unwrap();
    }
    let each = |room, message| {
        found.insert(message_row(MessageRecord::of(room, message)?));
        Ok(())
    };
    state.read(|sql| store::messages::each(sql, each)).unwrap();
    found
}

/// A message as the older version had it, but for what is not kept any more.
fn message_row(message: MessageRecord) -> String {
    let message = OldMessage::from(message);
    let columns = [
        old_messages::key(&message.channel_id, &message.message_id),
        message.channel_id.clone().into(),
        message.message_id.clone().into(),
        message.author_user_id.to_le_bytes().into(),
        old_messages::encode(&message),
    ];
    format!("messages {}", columns.map(hex::encode).join(" "))
}

fn expected() -> BTreeSet<String> {
    let text = std::fs::read_to_string(fixture("before_sqlite/expected.txt")).unwrap();
    let rows = text.lines().filter(|row| !row.starts_with("message_versions "));
    rows.map(|row| match row.strip_prefix("messages ") {
        Some(columns) => {
            let record = hex::decode(columns.rsplit(' ').next().unwrap()).unwrap();
            message_row(old_messages::decode(&record).unwrap().into())
        }
        None => row.to_owned(),
    })
    .collect()
}

#[track_caller]
fn assert_same(found: &BTreeSet<String>, expected: &BTreeSet<String>, what: &str) {
    let missing: Vec<_> = expected.difference(found).collect();
    let more: Vec<_> = found.difference(expected).collect();
    assert!(missing.is_empty() && more.is_empty(), "{what}\nmissing: {missing:#?}\nnot expected: {more:#?}");
}

async fn send(engine: &WabiDbEngine, id: &str) -> Result<u64> {
    let sent = messages::created(&crate::projections::message_lookup::tests::record("ch_general", id));
    engine.run_command(command(vec![sent])).await.map(|done| done.commit_seq)
}

/// The numbers of the changes in the log of a folder that `wanted` picks.
fn changes(folder: &Path, wanted: impl Fn(&DurableEvent) -> bool) -> Vec<u64> {
    let mut found = Vec::new();
    let mut log = Log::open(folder, &ROOT_KEY).unwrap();
    log.each_commit(0, |seq, events| {
        found.extend(events?.iter().any(&wanted).then_some(seq));
        Ok(())
    })
    .unwrap();
    found
}

/// Change `projections/snapshot.json` as a value.
fn change_snapshot(folder: &Path, change: impl FnOnce(&mut serde_json::Value)) {
    let path = folder.join(SNAPSHOT);
    let mut json = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    change(&mut json);
    std::fs::write(path, serde_json::to_vec(&json).unwrap()).unwrap();
}

/// The rows of one table in it.
fn rows_of<'a>(json: &'a mut serde_json::Value, table: &str) -> &'a mut Vec<serde_json::Value> {
    let tables = json["indexes"].as_array_mut().unwrap();
    let found = tables.iter_mut().find(|entry| entry[0] == table).unwrap();
    found[1].as_array_mut().unwrap()
}

fn remove_model(folder: &Path) {
    std::fs::remove_file(folder.join(MODEL)).unwrap();
    std::fs::remove_file(folder.join(format!("{MODEL}-wal"))).unwrap();
}

fn change_model(folder: &Path, sql: &str) {
    let model = rusqlite::Connection::open(folder.join(MODEL)).unwrap();
    model.execute_batch(sql).unwrap();
}

/// The events of one stream of a folder.
fn segment(folder: &Path, stream: &str) -> PathBuf {
    let found = files(folder).into_keys().find(|path| {
        path.starts_with("streams") && path.iter().nth(2).is_some_and(|name| name == stream)
    });
    folder.join(found.unwrap())
}

/// A file of the index of the log. The two folders have four, with 36, 12, 3 and 12 entries.
/// In `cut_off` the saved tables end with the first of them, and the messages with the third.
fn index(folder: &Path, number: u32) -> PathBuf {
    folder.join(format!("global/commit-index/{number:08}.widx"))
}

/// Where the records of a file with events end, with the number of each one's change.
fn records(events: &[u8]) -> Vec<(u64, usize)> {
    let (mut found, mut at) = (Vec::new(), 0);
    while at < events.len() {
        let number = u64::from_le_bytes(events[at + 12..at + 20].try_into().unwrap());
        let length = u32::from_le_bytes(events[at + 36..at + 40].try_into().unwrap()) as usize;
        at += 48 + length.next_multiple_of(16);
        found.push((number, at));
    }
    found
}

/// The log of a folder begins with the second file of its index, as if it had always been
/// the first.
fn lose_the_beginning(folder: &Path) {
    for number in 0..3 {
        std::fs::rename(index(folder, number + 1), index(folder, number)).unwrap();
    }
    let streams = folder.join("streams");
    for (name, events) in files(&streams) {
        let early = records(&events).iter().filter(|(number, _)| *number <= 36).count();
        if early > 0 {
            assert_eq!(early, records(&events).len());
            std::fs::remove_file(streams.join(name)).unwrap();
        }
    }
}

fn without_saved_tables(folder: &Path) {
    std::fs::remove_dir_all(folder.join("projections")).unwrap();
}

/// A start of an operator who says that there is no other copy.
async fn open_with_less(folder: &Path) -> Result<WabiDbEngine> {
    let mut config = config(folder);
    config.accept_missing_changes = true;
    WabiDbEngine::open(config).await
}

/// The rows of some tables only.
fn of_tables(rows: &BTreeSet<String>, wanted: impl Fn(&str) -> bool) -> BTreeSet<String> {
    rows.iter().filter(|row| wanted(row.split(' ').next().unwrap())).cloned().collect()
}

/// Messages, channels and channel members: what the older version kept in a file of its own.
fn is_own(table: &str) -> bool {
    table == "messages" || read_model::SAME_TABLES.iter().any(|(own, _)| *own == table)
}

/// Leave only the first entries in a file of the index.
fn cut(index: &Path, entries: usize) {
    let bytes = std::fs::read(index).unwrap();
    let mut end = 16;
    for _ in 0..entries {
        end += 8 + u32::from_le_bytes(bytes[end..end + 4].try_into().unwrap()) as usize;
    }
    std::fs::write(index, &bytes[..end]).unwrap();
}

/// Let a file of the index say no more how many entries it had. Until the end of December
/// 2026 none did, unless the server came to an ordinary end.
fn forget_count(index: &Path) {
    let mut bytes = std::fs::read(index).unwrap();
    bytes[6..12].fill(0);
    let sum = crc32c::crc32c(&bytes[..12]).to_le_bytes();
    bytes[12..16].copy_from_slice(&sum);
    std::fs::write(index, bytes).unwrap();
}

/// Change one byte in the middle of a file.
fn damage(file: PathBuf) {
    let mut bytes = std::fs::read(&file).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 0xff;
    std::fs::write(file, bytes).unwrap();
}

/// Adds one more change to the log of a folder, as the older version wrote it.
fn add_change(folder: &Path, seq: u64, stream: &str, event_type: &str, payload: &[u8]) {
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    let event = serde_json::json!({ "event_type": event_type, "stream_id": stream, "payload": payload });
    let event = serde_json::to_vec(&event).unwrap();
    let hash = crate::stream_identity::stream_id_hash(stream);

    let mut record = b"WABI".to_vec();
    record.extend([1, 0, 48, 0, 1, 0, 0, 0]);
    record.extend(seq.to_le_bytes());
    record.extend(hash);
    record.extend((event.len() as u32 + 16).to_le_bytes());
    record.extend(crc32c::crc32c(&record).to_le_bytes());
    record.extend([0; 4]);
    let key = [b"wabi-stream-key-v1", stream.as_bytes(), &ROOT_KEY].concat();
    let cipher = aes_gcm::Aes256Gcm::new(blake3::hash(&key).as_bytes().into());
    let mut nonce = [0; 12];
    nonce[..8].copy_from_slice(&seq.to_le_bytes());
    let locked = cipher.encrypt(&nonce.into(), Payload { msg: &event, aad: &record }).unwrap();
    record.extend(&locked);
    record.resize(record.len().next_multiple_of(16), 0);
    let events = folder.join("streams/other").join(stream).join("events");
    std::fs::create_dir_all(&events).unwrap();
    std::fs::write(events.join("00000001.wseg"), &record).unwrap();

    let mut entry = [seq.to_le_bytes(), 1_798_000_000_000_000i64.to_le_bytes(), 1u64.to_le_bytes()].concat();
    entry.extend([0; 16 + 16 + 1]);
    entry.extend(1u32.to_le_bytes());
    entry.extend(hash);
    entry.push(6);
    entry.extend(1u64.to_le_bytes());
    entry.extend(0u32.to_le_bytes());
    entry.extend((record.len() as u32).to_le_bytes());
    entry.extend(1u32.to_le_bytes());
    entry.extend(blake3::hash(&locked).as_bytes());
    let mut index = [0; 12].to_vec();
    index.extend(crc32c::crc32c(&index).to_le_bytes());
    index.extend((entry.len() as u32).to_le_bytes());
    index.extend(&entry);
    index.extend(crc32c::crc32c(&entry).to_le_bytes());
    let indexes = folder.join("global/commit-index");
    let number = std::fs::read_dir(&indexes).unwrap().count();
    std::fs::write(indexes.join(format!("{number:08}.widx")), index).unwrap();
}

type Change = fn(&Path);

fn only_the_manifest(folder: &Path) {
    for part in ["projections", "global", "streams"] {
        std::fs::remove_dir_all(folder.join(part)).unwrap();
    }
}

/// Such a server did not start any more with the older version.
#[tokio::test]
async fn a_shared_file_too_large_for_the_older_version_comes_along() {
    use crate::projections::workspace;
    let folder = old("stopped");
    let key = "artifact:large";
    // A `w` is `119,` in the log.
    let file = serde_json::json!({
        "schema": 1, "key": key, "revision": 1, "ownerUserId": 1,
        "value": { "checkpoint": "w".repeat(4_300_000) },
    });
    let payload = serde_json::to_vec(&file).unwrap();
    add_change(folder.path(), WRITTEN + 1, "workspace-large", workspace::EVENT, &payload);
    let record = std::fs::metadata(segment(folder.path(), "workspace-large")).unwrap().len();
    assert!(record > 16 << 20, "{record} bytes are not above the old limit");

    let engine = open(folder.path()).await;
    assert_eq!(engine.applied_commit_seq(), WRITTEN + 1);
    let row = engine.projection_state().get(workspace::INDEX, key.as_bytes()).unwrap().unwrap();
    let row = serde_json::from_slice::<serde_json::Value>(&row).unwrap();
    assert!(row == file, "the file is not what was saved");
}

#[tokio::test]
async fn every_row_arrives_whatever_is_left_of_the_older_files() {
    let shapes: [(&str, Change); 12] = [
        ("all files", |_| {}),
        ("without the saved tables", |folder| std::fs::remove_file(folder.join(SNAPSHOT)).unwrap()),
        ("without the messages", remove_model),
        // A backup that was made while the server ran.
        ("the log alone", |folder| std::fs::remove_dir_all(folder.join("projections")).unwrap()),
        ("the messages are damaged", |folder| {
            // Not in one page, so that it does not matter which one is in use.
            let mut bytes = std::fs::read(folder.join(MODEL)).unwrap();
            bytes[4096..].iter_mut().for_each(|byte| *byte = !*byte);
            std::fs::write(folder.join(MODEL), bytes).unwrap();
            std::fs::remove_file(folder.join(format!("{MODEL}-wal"))).unwrap();
        }),
        ("the messages are in the layout of another version", |folder| {
            change_model(folder, "UPDATE read_model_meta SET generation = 5; DELETE FROM messages");
        }),
        ("the older version wanted to build the messages again", |folder| {
            change_model(folder, "DELETE FROM messages");
            std::fs::write(folder.join("projections/read-model.rebuild"), "").unwrap();
        }),
        ("without the manifest", |folder| std::fs::remove_file(folder.join(folder::MANIFEST)).unwrap()),
        // `Value` sorts them: the number of the last change comes after the rows.
        ("the fields of the saved tables in another order", |folder| change_snapshot(folder, |_| {})),
        ("the last write to the index was cut off", |folder| {
            let index = folder.join("global/commit-index/00000000.widx");
            let mut bytes = std::fs::read(&index).unwrap();
            // An entry of 80 bytes, of which three are there.
            bytes.extend([80, 0, 0, 0, 1, 2, 3]);
            std::fs::write(index, bytes).unwrap();
        }),
        ("a start was cut off while it made the database", |folder| {
            std::fs::write(folder.join(UNFINISHED), "half of it").unwrap();
        }),
        ("folders of streams with the names from before Windows", |folder| {
            for kind in std::fs::read_dir(folder.join("streams")).unwrap() {
                for stream in std::fs::read_dir(kind.unwrap().path()).unwrap() {
                    let stream = stream.unwrap().path();
                    let name = stream.file_name().unwrap().to_str().unwrap().replace("%3A", ":");
                    if cfg!(unix) {
                        std::fs::rename(&stream, stream.with_file_name(name)).unwrap();
                    }
                }
            }
        }),
    ];
    let expected = expected();
    for folder in FOLDERS {
        for (shape, change) in shapes {
            let dir = old(folder);
            change(dir.path());
            let engine = match WabiDbEngine::open(config(dir.path())).await {
                Ok(engine) => engine,
                Err(error) => panic!("{folder}, {shape}: {error}"),
            };
            assert_same(&rows(engine.projection_state()), &expected, &format!("{folder}, {shape}"));
            assert_eq!(send(&engine, "the next one").await.unwrap(), WRITTEN + 1, "{folder}, {shape}");
        }
    }
}

/// The list of what is in which table has every table, and today's version reads
/// what older ones wrote.
#[tokio::test]
async fn every_record_that_came_over_can_be_read() {
    let dir = old(FOLDERS[0]);
    let engine = WabiDbEngine::open(config(dir.path())).await.unwrap();
    assert_eq!(crate::inspect::unreadable(dir.path()).unwrap(), Vec::<String>::new());
    let known = |table: &str, key: &[u8], value: &[u8]| {
        let keys_only = table == crate::projections::albums::ID_INDEX;
        assert!(keys_only || record_of(table, key, value).is_some(), "what is in the table {table}?");
        Ok(true)
    };
    engine.projection_state().for_each_index_row(known).unwrap();
}

/// After an ordinary end the two files hold everything, and damage in the log is
/// no reason not to start.
#[tokio::test]
async fn a_server_that_was_stopped_needs_no_log() {
    let changes: [(&str, Change); 7] = [
        ("a file of the index is missing", |folder| std::fs::remove_file(index(folder, 1)).unwrap()),
        ("a file of the index is shorter than it was", |folder| cut(&index(folder, 0), 5)),
        ("a file of the index is damaged", |folder| damage(index(folder, 0))),
        ("nobody can read what the log has lost", |folder| {
            std::fs::write(folder.join("global/incomplete-log.json"), "{").unwrap();
        }),
        ("without the events", |folder| std::fs::remove_dir_all(folder.join("streams")).unwrap()),
        ("a damaged event", |folder| damage(segment(folder, "ch_general"))),
        ("a log that lost its beginning", |folder| {
            std::fs::write(folder.join("global/incomplete-log.json"), r#"{"incomplete_below": 9}"#).unwrap();
        }),
    ];
    for (what, change) in changes {
        let dir = old("stopped");
        change(dir.path());
        let engine = open(dir.path()).await;
        assert_same(&rows(engine.projection_state()), &expected(), what);
    }
}

/// The saved tables end where they were saved. What came after that is only in the log, and
/// in a file that SQLite keeps beside them. A copy without all of that looks like a server
/// that was stopped in the ordinary way.
#[tokio::test]
async fn saved_tables_without_their_log_come_over_with_a_word() {
    let dir = old("stopped");
    for folder in ["global", "streams"] {
        std::fs::remove_dir_all(dir.path().join(folder)).unwrap();
    }
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "without a log");
    let told = why(forget(&engine).await.unwrap());
    let says = format!("the log ends with change 0, and the tables were saved with change {WRITTEN}");
    assert!(told.contains(&says), "{told}");
    // The older version lost its log, wrote that down and went on.
    let dir = old("stopped");
    std::fs::remove_dir_all(dir.path().join("streams")).unwrap();
    std::fs::remove_dir_all(dir.path().join("global")).unwrap();
    std::fs::create_dir(dir.path().join("global")).unwrap();
    let record = format!(r#"{{"version": 1, "incomplete_below": {WRITTEN}}}"#);
    std::fs::write(dir.path().join("global/incomplete-log.json"), record).unwrap();
    let engine = Arc::new(open(dir.path()).await);
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
}

/// The same changes, written by this version: its projections make the same rows
/// of them.
#[tokio::test]
async fn a_new_server_with_the_same_changes_has_the_same_rows() {
    let mut log = Log::open(&fixture("before_sqlite/stopped"), &ROOT_KEY).unwrap();
    let mut commits = Vec::new();
    log.each_commit(0, |_, events| Ok(commits.push(events?))).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    for events in commits {
        let events: Vec<_> = events.into_iter().flat_map(as_it_is_written_now).collect();
        let mut change = command(events);
        // The one room that says where it lives.
        change.room_owner_precondition = change.events.iter().find_map(|event| {
            let placed = engine.projection_state().get(room_placement::INDEX, event.stream_id.as_bytes()).unwrap();
            placed.map(|_| RoomOwnerPrecondition {
                channel_id: event.stream_id.clone(),
                owner_node_id: engine.local_node_id().to_owned(),
                expected_epoch: Some(1),
            })
        });
        engine.run_command(change).await.unwrap();
    }
    let mut found = rows(engine.projection_state());
    // A new server knows from the beginning that nobody has chosen a keep time or
    // deleted a chat. After a move the server says so, when it has read the older
    // version's files.
    let only_here = [test_poison::INDEX, keep_times::TABLE, server_notes::TABLE];
    found.retain(|row| !only_here.iter().any(|table| row.starts_with(table)));
    assert_same(&found, &expected(), "a new server");
    assert_eq!(engine.applied_commit_seq(), WRITTEN);
}

fn as_it_is_written_now(written: DurableEvent) -> Vec<EventToWrite> {
    let room = &written.stream_id;
    let message = || {
        let mut message = MessageRecord::from(old_messages::decode(&written.payload).unwrap());
        if message.message_id.is_empty() {
            message.message_id = format!("msg_{:x}", written.commit_seq);
        }
        message
    };
    match written.event_type.as_str() {
        // A type this version does not know is refused. The change still has a
        // number there.
        "tally.added" => vec![event(test_poison::EVENT_TYPE, "tally", b"a number".to_vec())],
        messages::CREATED => vec![messages::created(&message())],
        messages::EDITED => {
            let now = message();
            vec![messages::edited(room, &now.message_id, &now.encrypted_body_ref, now.edited_at_micros.unwrap())]
        }
        messages::DELETED => {
            let gone = message();
            vec![messages::deleted(room, &[gone.message_id], gone.edited_at_micros.unwrap(), gone.author_user_id)]
        }
        messages::CLEARED => {
            let clear: serde_json::Value = serde_json::from_slice(&written.payload).unwrap();
            vec![messages::cleared(room, clear["clearedAtMicros"].as_i64().unwrap())]
        }
        _ => vec![event(&written.event_type, room, written.payload.clone())],
    }
}

#[tokio::test]
async fn the_older_files_stay_for_a_while() {
    for folder in FOLDERS {
        let dir = old(folder);
        let engine = Arc::new(open(dir.path()).await);
        send(&engine, "later").await.unwrap();
        let before = files(&fixture("before_sqlite").join(folder));
        assert_eq!(kept(dir.path()), before, "{folder}: as they were");
        let mut names: Vec<_> =
            std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().file_name()).collect();
        names.sort();
        assert_eq!(names[..3], [".lock", KEPT, "projections"], "{folder}");
        assert!(names[3..].iter().all(|name| name.to_string_lossy().starts_with("wabi.sqlite3")), "{names:?}");
        // An older version finds a file where it looks for a folder.
        assert!(std::fs::read_to_string(dir.path().join("projections")).unwrap().contains("wabi.sqlite3"));

        // The next start does not touch them.
        drop(engine);
        let engine = Arc::new(open(dir.path()).await);
        assert!(MessagesProjection::get_message(engine.projection_state(), "ch_general", "later").unwrap().is_some());
        // It looks every hour. Hours do not count, only days, and the next start knows them.
        for day in 1..DAYS_KEPT as i64 {
            for _hour in 0..2 {
                assert_eq!(engine.forget_older_files_on(day).await.unwrap(), OlderFiles::Later, "day {day}");
            }
        }
        assert_eq!(kept(dir.path()), before);
        drop(engine);
        let engine = Arc::new(open(dir.path()).await);
        assert_eq!(engine.forget_older_files_on(1).await.unwrap(), OlderFiles::Later);
        // It does not have to be a later one: the clock may have been wrong before.
        assert_eq!(engine.forget_older_files_on(0).await.unwrap(), OlderFiles::Deleted);
        assert!(!dir.path().join(KEPT).exists());
        assert_eq!(engine.forget_older_files().await.unwrap(), OlderFiles::None);
        drop(engine);
        assert_eq!(open(dir.path()).await.applied_commit_seq(), WRITTEN + 1);
    }
}

#[tokio::test]
async fn ten_days_with_the_same_things_beside_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = open(dir.path()).await;
    for day in 1..DAYS_KEPT as i64 {
        assert!(!engine.ran_ten_days_with("one 5".into(), day).await.unwrap(), "day {day}");
        assert!(!engine.ran_ten_days_with("one 5".into(), day).await.unwrap(), "day {day} again");
    }
    drop(engine);
    engine = open(dir.path()).await;
    assert!(engine.ran_ten_days_with("one 5".into(), 0).await.unwrap(), "any other day, and a start in between");
    // Something is not the same any more.
    for day in 11..10 + DAYS_KEPT as i64 {
        assert!(!engine.ran_ten_days_with("one 6".into(), day).await.unwrap(), "day {day}");
    }
    assert!(engine.ran_ten_days_with("one 6".into(), 30).await.unwrap());
}

/// Somebody put a backup there, or something of their own.
#[tokio::test]
async fn only_the_files_this_database_was_made_from_are_deleted() {
    let note = |dir: &tempfile::TempDir| dir.path().join(KEPT).join(folder::NOTE);
    let changes: [(&str, fn(PathBuf)); 3] = [
        ("without a note", |note| std::fs::remove_file(note).unwrap()),
        ("with the note of another move", |note| {
            let text = std::fs::read_to_string(&note).unwrap();
            let (rest, _) = text.trim_end().rsplit_once(' ').unwrap();
            std::fs::write(note, format!("{rest} 1\n")).unwrap();
        }),
        ("with an empty note", |note| std::fs::write(note, "").unwrap()),
    ];
    for (what, change) in changes {
        let dir = old("stopped");
        let engine = Arc::new(open(dir.path()).await);
        change(note(&dir));
        let said = why(forget(&engine).await.unwrap());
        assert!(said.contains("does not say that this database was made from them"), "{what}: {said}");
        assert!(segment(&dir.path().join(KEPT), "ch_general").is_file(), "{what}");
    }

    let dir = old("stopped");
    let engine = Arc::new(open(dir.path()).await);
    // The server gives a name that is taken a number, one after the other from 2 on.
    let own = ["my backup/streams", "streams-2026", "projections-4"];
    for name in own.iter().chain(&["projections-2"]) {
        std::fs::create_dir_all(dir.path().join(KEPT).join(name)).unwrap();
    }
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
    assert!(own.iter().all(|name| dir.path().join(KEPT).join(name).is_dir()));
    assert_eq!(std::fs::read_dir(dir.path().join(KEPT)).unwrap().count(), own.len());
    assert_eq!(engine.forget_older_files().await.unwrap(), OlderFiles::None);
}

/// For a server that has to go back to the older version with what was written
/// since the move. That this is what that version reads, only that version can say:
/// `docs/architecture/STORAGE_FORMAT.md` has how it was tried.
#[tokio::test]
async fn the_older_version_can_have_everything_back() {
    use crate::inspect::older_files_from_database;
    for name in FOLDERS {
        let dir = old(name);
        let engine = open(dir.path()).await;
        send(&engine, "since the move").await.unwrap();
        let expected = rows(engine.projection_state());
        // The server had this in a file beside the database.
        engine.run_command(command(vec![keep_times::take_over(Default::default(), 1)])).await.unwrap();
        engine.run_command(command(vec![keep_times::set("ch_general", "7d", 2)])).await.unwrap();
        let written = WRITTEN + 3;
        let elsewhere = tempfile::tempdir().unwrap();
        let target = elsewhere.path().join("older");
        let refused = older_files_from_database(dir.path(), &target).unwrap_err();
        assert!(matches!(refused, WabiError::AlreadyRunning), "{refused}");
        assert!(!target.exists());
        drop(engine);

        let before = files(dir.path());
        // The server deletes some folders there by itself. And who goes back puts the new one
        // into it, and then moves everything of ours away.
        for (folder, name, says) in [
            (dir.path(), "older", "choose a place outside of"),
            (dir.path(), "not/there", "there is no folder for it"),
            (elsewhere.path(), KEPT, "choose another name"),
            (elsewhere.path(), "projections", "choose another name"),
        ] {
            let refused = older_files_from_database(dir.path(), &folder.join(name)).unwrap_err().to_string();
            assert!(refused.contains(says) && !folder.join(name).exists(), "{refused}");
        }
        assert_eq!(older_files_from_database(dir.path(), &target).unwrap(), written);
        assert_eq!(files(dir.path()), before, "{name}: the database stays as it was");
        let names: Vec<_> = files(&target).into_keys().collect();
        assert_eq!(names, [MODEL, SNAPSHOT, "storage-manifest.json"].map(PathBuf::from));
        assert!(older_files_from_database(dir.path(), &target).is_err(), "it never writes over anything");
        let half = elsewhere.path().join("half");
        ROOM_FOR_PAGES.set(Some(2));
        older_files_from_database(dir.path(), &half).expect_err("the disk is full");
        ROOM_FOR_PAGES.set(None);
        assert!(!half.exists(), "nothing readable is left behind");

        let header = snapshot::read_header(&target.join(SNAPSHOT)).unwrap().unwrap();
        assert_eq!((header.watermark, header.forum_version), (written, Some(FORUM_VERSION)));
        let engine = open(&target).await;
        assert_same(&rows(engine.projection_state()), &expected, name);
        assert!(!keep_times::are_here(engine.projection_state()).unwrap());
        assert_eq!(send(&engine, "after that").await.unwrap(), written + 1);
    }
}

/// Gives the database of a folder that was moved the form it had under layout 1,
/// with the rows that the older version wrote.
fn go_back_to_layout_1(folder: &Path) {
    let sql = rusqlite::Connection::open(store::path_in(folder)).unwrap();
    let model = folder.join(KEPT).join(MODEL);
    sql.execute("ATTACH DATABASE ?1 AS model", [model.to_str().unwrap()]).unwrap();
    sql.execute_batch(
        "DROP TABLE messages; DROP TABLE message_rooms; DROP TABLE deleted_messages;
         CREATE TABLE messages (
             key BLOB PRIMARY KEY,
             channel_id TEXT NOT NULL,
             message_id TEXT NOT NULL,
             author_user_id INTEGER NOT NULL,
             record BLOB NOT NULL
         ) WITHOUT ROWID;
         CREATE INDEX messages_by_id ON messages (message_id);
         CREATE INDEX messages_by_author ON messages (author_user_id);
         CREATE TABLE message_versions (
             key BLOB PRIMARY KEY,
             channel_id TEXT NOT NULL,
             message_id TEXT NOT NULL,
             record BLOB NOT NULL
         ) WITHOUT ROWID;
         CREATE INDEX message_versions_by_message ON message_versions (channel_id, message_id);
         INSERT INTO main.messages SELECT * FROM model.messages;
         INSERT INTO main.message_versions SELECT * FROM model.message_versions;
         PRAGMA user_version = 1;",
    )
    .unwrap();
}

/// The first version with a database stored messages in two tables, as the ones
/// with a log did.
#[tokio::test]
async fn messages_of_the_first_layout_get_the_new_form_at_the_next_start() {
    let elsewhere = tempfile::tempdir().unwrap();
    let older_files = |folder: &Path| crate::inspect::older_files_from_database(folder, &elsewhere.path().join("older"));
    let dir = old("stopped");
    drop(open(dir.path()).await);
    go_back_to_layout_1(dir.path());
    assert_eq!(crate::inspect::unreadable(dir.path()).unwrap(), Vec::<String>::new());
    let told = older_files(dir.path()).unwrap_err().to_string();
    assert!(told.contains("Start this version once"), "{told}");

    let engine = open(dir.path()).await;
    assert_same(&rows(engine.projection_state()), &expected(), "layout 1");
    assert_eq!(engine.applied_commit_seq(), WRITTEN);
    assert_eq!(send(&engine, "the next one").await.unwrap(), WRITTEN + 1);
    drop(engine);
    let left: i64 = store::look_at_rest(&store::path_in(dir.path()), |sql| {
        assert_eq!(schema::layout_of(sql)?, schema::SCHEMA_VERSION);
        let of_layout_1 = "SELECT count(*) FROM sqlite_schema
             WHERE name GLOB 'old_*' OR name IN ('message_versions', 'messages_by_id', 'messages_by_author', 'message_versions_by_message')";
        sql.query_row(of_layout_1, [], |row| row.get(0)).map_err(sql_error)
    })
    .unwrap();
    assert_eq!(left, 0);
    older_files(dir.path()).unwrap();
}

/// Nobody could read it before either, and no other version of the server would help. So it
/// is no reason not to start.
#[tokio::test]
async fn a_message_that_cannot_be_read_gets_the_new_form_and_goes_back_as_it_was() {
    let dir = old("stopped");
    drop(open(dir.path()).await);
    go_back_to_layout_1(dir.path());
    let sql = rusqlite::Connection::open(store::path_in(dir.path())).unwrap();
    for table in ["messages", "message_versions"] {
        let damage = format!("UPDATE {table} SET record = x'ff01' WHERE message_id = 'm-edited'");
        assert_eq!(sql.execute(&damage, []).unwrap(), 1);
    }
    drop(sql);
    let engine = Arc::new(open(dir.path()).await);
    let unreadable = crate::inspect::unreadable(dir.path()).unwrap();
    assert!(matches!(&unreadable[..], [one] if one.starts_with("messages: 1 row(s)") && one.contains("m-edited")), "{unreadable:?}");
    // Perhaps it can still be read there.
    assert!(why(forget(&engine).await.unwrap()).contains("cannot be read, the first ones in messages"));
    assert!(kept(dir.path()).contains_key(Path::new(SNAPSHOT)));
    drop(engine);

    let elsewhere = tempfile::tempdir().unwrap();
    let target = elsewhere.path().join("older");
    crate::inspect::older_files_from_database(dir.path(), &target).unwrap();
    let sql = rusqlite::Connection::open(target.join(MODEL)).unwrap();
    for table in ["messages", "message_versions"] {
        let record = format!("SELECT record FROM {table} WHERE message_id = 'm-edited'");
        assert_eq!(sql.query_row(&record, [], |row| row.get::<_, Vec<u8>>(0)).unwrap(), [0xff, 0x01], "{table}");
    }
}

#[tokio::test]
async fn a_message_that_is_only_half_there_stops_the_new_form_and_changes_nothing() {
    for (damage, says) in [
        ("DELETE FROM messages WHERE message_id = 'm-edited'", "only in one of its two tables"),
        ("DELETE FROM message_versions WHERE message_id = 'm-edited'", "message m-edited is not the same"),
    ] {
        let dir = old("stopped");
        drop(open(dir.path()).await);
        go_back_to_layout_1(dir.path());
        rusqlite::Connection::open(store::path_in(dir.path())).unwrap().execute_batch(damage).unwrap();
        let content = crate::inspect::fingerprint(&store::path_in(dir.path())).unwrap();
        let told = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
        assert!(told.contains(says) && told.contains("Nothing was changed"), "{damage}: {told}");
        assert_eq!(crate::inspect::fingerprint(&store::path_in(dir.path())).unwrap(), content, "{damage}");
    }
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_power_cut_while_messages_get_their_new_form_loses_nothing() {
    let disk = FakeDisk::new();
    copy(&fixture("before_sqlite/stopped"), disk.path());
    drop(open(disk.path()).await);
    go_back_to_layout_1(disk.path());
    disk.save_everything();
    let before = disk.fsyncs();
    drop(open(disk.path()).await);
    assert!(disk.fsyncs() > before);
    for cut in before..=disk.fsyncs() {
        let left = disk.after_power_cut(cut);
        assert_same(&rows(open(left.path()).await.projection_state()), &expected(), &disk.moment(cut));
    }
}

/// The rows of a module go back too, and they are compared like all others.
#[tokio::test]
async fn what_a_module_keeps_goes_back_too() {
    let dir = old("stopped");
    let tally = DomainModule { id: "tally", version: 1, event_types: &["tally.added"], projection: Arc::new(Tally) };
    drop(WabiDbEngine::open_with_modules(config(dir.path()), "node-1".into(), vec![tally]).await.unwrap());
    let elsewhere = tempfile::tempdir().unwrap();
    let target = elsewhere.path().join("older");
    crate::inspect::older_files_from_database(dir.path(), &target).unwrap();

    let snapshot = target.join(SNAPSHOT);
    assert_eq!(snapshot::read_header(&snapshot).unwrap().unwrap().domains, [("tally".to_owned(), 1)].into());
    let state = store::read_only(&store::path_in(dir.path())).unwrap();
    assert_eq!(tables_differ(&state, &snapshot, |_| true).unwrap(), None);
    change_snapshot(&target, |json| {
        let tables = json["indexes"].as_array_mut().unwrap();
        let of_the_module = |table: &&mut serde_json::Value| table[0].as_str().unwrap().ends_with("totals");
        tables.iter_mut().find(of_the_module).unwrap()[1][0]["value"] = "00".into();
    });
    assert!(tables_differ(&state, &snapshot, |_| true).unwrap().is_some());
}

/// What a restore asks before the first start on an older folder.
#[tokio::test]
async fn a_folder_can_be_looked_at_without_moving_it() {
    use crate::inspect;
    for name in FOLDERS {
        let dir = old(name);
        let before = files(dir.path());
        assert!(!inspect::has_database(dir.path()));
        assert_eq!(inspect::newest_change(dir.path()).unwrap(), WRITTEN);
        let latest = inspect::latest_change_time(dir.path()).unwrap().unwrap();
        assert!(LatestTime::PLAUSIBLE.contains(&latest), "{latest}");
        assert_eq!(inspect::root_key_fits(dir.path(), &ROOT_KEY).unwrap(), Some(true));
        assert_eq!(inspect::root_key_fits(dir.path(), &[7; 32]).unwrap(), Some(false));

        let elsewhere = tempfile::tempdir().unwrap();
        let target = elsewhere.path().join("made.sqlite3");
        inspect::database_from_older_files(dir.path(), &ROOT_KEY, &target).unwrap();
        assert_same(&rows(&inspect::tables(&target).unwrap()), &expected(), name);
        assert_eq!(files(dir.path()), before, "{name} stays as it was");

        // After the move the database says the same.
        drop(open(dir.path()).await);
        assert!(inspect::has_database(dir.path()));
        assert_eq!(inspect::newest_change(dir.path()).unwrap(), WRITTEN);
        assert_eq!(inspect::latest_change_time(dir.path()).unwrap(), Some(latest));
    }
    let empty = tempfile::tempdir().unwrap();
    assert_eq!(inspect::newest_change(empty.path()).unwrap(), 0);
    assert_eq!(inspect::latest_change_time(empty.path()).unwrap(), None);
    assert_eq!(inspect::root_key_fits(empty.path(), &ROOT_KEY).unwrap(), None);
    inspect::database_from_older_files(empty.path(), &ROOT_KEY, &empty.path().join("new"))
        .expect_err("there is nothing to make it from");
}

/// A new server has nothing to forget.
#[tokio::test]
async fn a_new_server_has_no_older_files() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Arc::new(open(dir.path()).await);
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::None);
    assert!(!dir.path().join(KEPT).exists());
    assert!(dir.path().join("projections").is_file(), "an older version does not begin beside the database");
}

/// The power goes after any fsync there is, from the first look at the older
/// files to the first change that the new version saves. A folder that a newer
/// version wrote for the older one has no log, and nobody can tell it from a copy that
/// lost it: its files stay.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_power_cut_at_any_moment_of_the_move_loses_nothing() {
    let expected = expected();
    let without_a_log: Change = |folder| {
        for part in ["streams", "global"] {
            std::fs::remove_dir_all(folder.join(part)).unwrap();
        }
    };
    let shapes: [(&str, Change); 3] = [("stopped", |_| {}), ("cut_off", |_| {}), ("stopped", without_a_log)];
    for (folder, change) in shapes {
        let disk = FakeDisk::new();
        copy(&fixture("before_sqlite").join(folder), disk.path());
        change(disk.path());
        let older_files = files(disk.path());
        let have_a_log = disk.path().join("global").exists();
        disk.save_everything();
        let before = disk.fsyncs();
        drop(open(disk.path()).await);
        assert!(disk.fsyncs() > before + 10);
        for cut in before..=disk.fsyncs() {
            let left = disk.after_power_cut(cut);
            let what = format!("{folder}, {}", disk.moment(cut));
            let some_are_away = !folder::in_the_way(left.path()).is_empty();
            assert!(!some_are_away || folder::note(left.path()).is_some(), "{what}: nobody knows what these are");
            let engine = match WabiDbEngine::open(config(left.path())).await {
                Ok(engine) => engine,
                Err(error) => panic!("{what}: {error}"),
            };
            assert_same(&rows(engine.projection_state()), &expected, &what);
            assert_eq!(send(&engine, "the next one").await.unwrap(), WRITTEN + 1, "{what}");
            assert!(!left.path().join("streams").exists() && !left.path().join("global").exists(), "{what}");
            let kept = kept(left.path());
            assert!(older_files.iter().all(|(path, bytes)| kept.get(path) == Some(bytes)), "{what}: {:?}", kept.keys());
            drop(engine);
            let engine = Arc::new(open(left.path()).await);
            assert_eq!(engine.applied_commit_seq(), WRITTEN + 1, "{what}");
            let said = forget(&engine).await.unwrap();
            if have_a_log {
                assert_eq!(said, OlderFiles::Deleted, "{what}");
            } else {
                assert!(why(said).contains("--write-older-files"), "{what}");
            }
            assert_eq!(left.path().join(KEPT).exists(), !have_a_log, "{what}");
        }
    }
}

/// The power goes while the older files are deleted. The next start goes on with it.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_power_cut_while_the_older_files_are_deleted_leaves_none_for_good() {
    let disk = FakeDisk::new();
    copy(&fixture("before_sqlite/stopped"), disk.path());
    disk.save_everything();
    let engine = Arc::new(open(disk.path()).await);
    let before = disk.fsyncs();
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
    let after = disk.fsyncs();
    drop(engine);
    for cut in before..=after {
        let left = disk.after_power_cut(cut);
        let what = disk.moment(cut);
        let engine = Arc::new(open(left.path()).await);
        assert_same(&rows(engine.projection_state()), &expected(), &what);
        let said = forget(&engine).await.unwrap();
        assert!(matches!(said, OlderFiles::Deleted | OlderFiles::None), "{what}: {said:?}");
        assert!(!left.path().join(KEPT).exists(), "{what}");
    }
}

/// The same with a disk that is full, after any number of pages.
#[test]
fn a_full_disk_leaves_the_older_files_as_they_were() {
    let handlers = crate::engine::handlers::all(&[]).unwrap();
    for folder in FOLDERS {
        let dir = old(folder);
        let before = files(dir.path());
        let start = Start {
            data_dir: dir.path(),
            root_key: &ROOT_KEY,
            accept_unmatched_root_key: false,
            accept_missing_changes: false,
            modules: &[],
            handlers: &handlers,
        };
        let mut pages = 1;
        loop {
            ROOM_FOR_PAGES.set(Some(pages));
            let moved = run(&start);
            ROOM_FOR_PAGES.set(None);
            let Err(error) = moved else { break };
            assert!(
                matches!(error, WabiError::Database { fault: DatabaseFault::Full, .. })
                    && error.to_string().contains("MB more are needed. Nothing was changed"),
                "{folder}, {pages} pages: {error}"
            );
            assert_eq!(files(dir.path()), before, "{folder}, {pages} pages");
            pages += 1;
        }
        assert!(pages > 30, "{folder}: it was full at {pages} different moments only");
        let database = store::open(dir.path(), || Ok(())).unwrap();
        assert_same(&rows(&database.readers), &expected(), folder);
    }
}

/// It has to show before the older files are put away: neither version could
/// start there then.
#[test]
fn a_disk_on_which_sqlite_cannot_work_is_found_out_first() {
    let handlers = crate::engine::handlers::all(&[]).unwrap();
    for folder in FOLDERS {
        let dir = old(folder);
        let before = files(dir.path());
        let start = Start {
            data_dir: dir.path(),
            root_key: &ROOT_KEY,
            accept_unmatched_root_key: false,
            accept_missing_changes: false,
            modules: &[],
            handlers: &handlers,
        };
        ON_A_NETWORK_SHARE.set(true);
        let error = run(&start).unwrap_err().to_string();
        ON_A_NETWORK_SHARE.set(false);
        assert!(error.contains("not on a network share"), "{folder}: {error}");
        assert_eq!(files(dir.path()), before, "{folder}");
        run(&start).unwrap();
    }
}

/// Somebody went back to the older version, left the write-ahead log of the
/// database where it was, and updates again. SQLite takes any log that has the
/// right name. The empty file is from the program `sqlite3`, with which they
/// looked for the database.
#[tokio::test]
async fn the_log_of_another_database_stays_out_of_the_new_one() {
    let another = tempfile::tempdir().unwrap();
    let engine = open(another.path()).await;
    send(&engine, "in another database").await.unwrap();
    let log = std::fs::read(store::log_of(&store::path_in(another.path()))).unwrap();
    assert!(!log.is_empty());
    for folder in FOLDERS {
        let dir = old(folder);
        std::fs::write(store::log_of(&store::path_in(dir.path())), &log).unwrap();
        std::fs::write(store::path_in(dir.path()), "").unwrap();
        let engine = open(dir.path()).await;
        assert_same(&rows(engine.projection_state()), &expected(), folder);
        assert_eq!(crate::inspect::problems(dir.path()).unwrap(), Vec::<String>::new(), "{folder}");
        assert!(std::fs::read(dir.path().join(KEPT).join("wabi.sqlite3-wal")).unwrap() == log, "{folder}: it is kept");
        assert_eq!(forget(&Arc::new(engine)).await.unwrap(), OlderFiles::Deleted, "{folder}");
        assert!(!dir.path().join(KEPT).exists(), "{folder}: it goes with the older files");
    }
}

/// A database that turned out to be damaged, some days after the move: the older
/// files are the only other copy.
#[tokio::test]
async fn the_older_files_stay_when_the_database_is_damaged() {
    let dir = old("stopped");
    drop(open(dir.path()).await);
    let database = store::path_in(dir.path());
    let page: i64 = rusqlite::Connection::open(&database)
        .unwrap()
        .query_row("SELECT rootpage FROM sqlite_schema WHERE name = 'wiki_pages'", [], |row| row.get(0))
        .unwrap();
    let mut bytes = std::fs::read(&database).unwrap();
    bytes[(page as usize - 1) * 4096..page as usize * 4096].fill(0xA5);
    std::fs::write(&database, bytes).unwrap();
    let engine = Arc::new(open(dir.path()).await);
    let said = why(forget(&engine).await.unwrap());
    assert!(said.contains("the database is damaged"), "{said}");
    assert!(!engine.is_healthy());
    assert_eq!(engine.forget_older_files().await.unwrap(), OlderFiles::Later);
    assert_eq!(kept(dir.path()), files(&fixture("before_sqlite/stopped")));
}

/// Nothing is wrong with the file, but a page of the wiki in it cannot be read. Also when
/// it was so before the move already: a later version may read it, there or here.
#[tokio::test]
async fn the_older_files_stay_when_a_row_cannot_be_read() {
    const NONSENSE: &str = "UPDATE wiki_pages SET v = x'00' WHERE rowid = (SELECT min(rowid) FROM wiki_pages)";
    let dir = old("stopped");
    drop(open(dir.path()).await);
    let sql = rusqlite::Connection::open(store::path_in(dir.path())).unwrap();
    assert_eq!(sql.execute(NONSENSE, []).unwrap(), 1);
    drop(sql);
    let engine = Arc::new(open(dir.path()).await);
    let said = why(forget(&engine).await.unwrap());
    assert!(said.contains("1 row(s) of the database cannot be read, the first ones in wiki_pages"), "{said}");
    assert!(engine.is_healthy());
    assert_eq!(kept(dir.path()), files(&fixture("before_sqlite/stopped")));

    let dir = old("stopped");
    change_snapshot(dir.path(), |json| rows_of(json, "wiki_pages")[0]["value"] = "00".into());
    let engine = Arc::new(open(dir.path()).await);
    assert_eq!(crate::inspect::unreadable(dir.path()).unwrap().len(), 1);
    assert!(why(forget(&engine).await.unwrap()).contains("cannot be read"));
}

/// They belong to somebody else, or the disk does not let go of them.
#[cfg(unix)]
#[tokio::test]
async fn older_files_that_cannot_be_moved_are_named() {
    use std::os::unix::fs::PermissionsExt;
    let dir = old("stopped");
    let global = dir.path().join("global");
    let may = |mode| std::fs::set_permissions(&global, std::fs::Permissions::from_mode(mode));
    may(0o500).unwrap();
    for _start in 0..2 {
        // An administrator may do everything.
        let Err(error) = WabiDbEngine::open(config(dir.path())).await else { return };
        let error = error.to_string();
        assert!(error.contains("the data is in wabi.sqlite3 now, but global from the older version could not"), "{error}");
    }
    may(0o700).unwrap();
    assert_same(&rows(open(dir.path()).await.projection_state()), &expected(), "after somebody helped");
    assert!(!global.exists());
}

#[tokio::test]
async fn what_cannot_come_over_whole_is_refused_and_stays_as_it_was() {
    /// The folder, what is wrong with it, how that is made, and what the operator is
    /// told: what is wrong, and what helps. The older version does not notice when a part
    /// of the folder is missing. It starts, and the messages are gone.
    type Case = (&'static str, &'static str, Change, &'static str, &'static str);
    const A_BACKUP: &str = "Put the complete folder back from a backup";
    /// The older version would start, and the messages after the hole would be gone.
    const NO_OTHER_COPY: &str = "Put the complete folder back from a backup, or from the original. Do not go back to \
        the older version with this one: it can leave out messages without a word. When there is no other copy, or \
        when that one says the same, start once with WABIDB_ACCEPT_MISSING_CHANGES=yes";
    const THE_OLDER_VERSION: &str = "Start the older version once more";
    let cases: [Case; 29] = [
        // A copy that broke off, and the tables that would know better are not there.
        (
            "cut_off",
            "a file of the index is missing",
            |folder| {
                without_saved_tables(folder);
                std::fs::remove_file(index(folder, 1)).unwrap();
            },
            "(global/commit-index/00000001.widx is missing, and later files are there)",
            NO_OTHER_COPY,
        ),
        (
            "cut_off",
            "a file of the index is shorter than it was",
            |folder| {
                without_saved_tables(folder);
                cut(&index(folder, 3), 5);
            },
            "(global/commit-index/00000003.widx had 11 entries and has 5)",
            NO_OTHER_COPY,
        ),
        // More than a power cut can have kept from the index.
        (
            "cut_off",
            "the first file of the index is empty",
            |folder| {
                without_saved_tables(folder);
                std::fs::write(index(folder, 0), "").unwrap();
            },
            "does not name 36 change(s) from 1 to 36",
            NO_OTHER_COPY,
        ),
        (
            "cut_off",
            "a file of the index was cut off, and did not say how much was in it",
            |folder| {
                without_saved_tables(folder);
                cut(&index(folder, 0), 3);
                forget_count(&index(folder, 0));
            },
            "does not name 33 change(s) from 4 to 36",
            NO_OTHER_COPY,
        ),
        (
            "cut_off",
            "the index ends early",
            |folder| {
                without_saved_tables(folder);
                cut(&index(folder, 0), 20);
                forget_count(&index(folder, 0));
                (1..4).for_each(|number| std::fs::remove_file(index(folder, number)).unwrap());
            },
            "does not name 43 change(s) from 21 to 63",
            NO_OTHER_COPY,
        ),
        (
            "cut_off",
            "the index is damaged",
            |folder| {
                without_saved_tables(folder);
                damage(index(folder, 0));
            },
            "of global/commit-index/00000000.widx is damaged)",
            NO_OTHER_COPY,
        ),
        // Here the saved tables are there, but they end before.
        (
            "cut_off",
            "a file of the index is missing behind the saved tables",
            |folder| std::fs::remove_file(index(folder, 1)).unwrap(),
            "(global/commit-index/00000001.widx is missing, and later files are there)",
            NO_OTHER_COPY,
        ),
        (
            "cut_off",
            "two holes, and only the second one is behind the saved tables",
            |folder| {
                damage(index(folder, 0));
                std::fs::remove_file(index(folder, 2)).unwrap();
            },
            "(global/commit-index/00000002.widx is missing, and later files are there)",
            NO_OTHER_COPY,
        ),
        (
            "cut_off",
            "the log lost its beginning",
            |folder| {
                without_saved_tables(folder);
                lose_the_beginning(folder);
            },
            "the log began with change 1, and now begins with change 37",
            NO_OTHER_COPY,
        ),
        (
            "cut_off",
            "the log lost more than the saved tables have",
            |folder| std::fs::write(folder.join("global/incomplete-log.json"), r#"{"incomplete_below": 45}"#).unwrap(),
            "the changes up to 45 are missing",
            NO_OTHER_COPY,
        ),
        (
            "cut_off",
            "nobody can read what the log has lost",
            |folder| std::fs::write(folder.join("global/incomplete-log.json"), "{").unwrap(),
            "global/incomplete-log.json says what the log has lost, and cannot be read",
            NO_OTHER_COPY,
        ),
        (
            "cut_off",
            "the log lost its end",
            |folder| {
                // More was saved in the tables than the index names.
                change_snapshot(folder, |json| json["watermark"] = (WRITTEN + 5).into());
            },
            "the log ends with change 63, and the tables were saved with change 68",
            NO_OTHER_COPY,
        ),
        (
            "cut_off",
            "an event is missing",
            |folder| std::fs::remove_file(segment(folder, "ch_general")).unwrap(),
            "one of its events is missing",
            THE_OLDER_VERSION,
        ),
        (
            "cut_off",
            "an event is damaged",
            |folder| damage(segment(folder, "ch_general")),
            "one of its events",
            "Only when there is none, start once with WABIDB_ACCEPT_MISSING_CHANGES=yes",
        ),
        (
            "cut_off",
            "nobody owns the server in what is left",
            |folder| {
                change_snapshot(folder, |json| rows_of(json, "server_meta").clear());
                damage(index(folder, 0));
            },
            "nobody owns this server in what is there",
            "If this server never got as far as a first member, delete storage-manifest.json, projections, streams, \
             global there and start again",
        ),
        (
            "cut_off",
            "the list of changes to leave out cannot be read",
            |folder| std::fs::write(folder.join("global/quarantine.json"), "[4]").unwrap(),
            "quarantine.json",
            A_BACKUP,
        ),
        (
            "stopped",
            "the saved tables are cut off",
            |folder| {
                let text = std::fs::read(folder.join(SNAPSHOT)).unwrap();
                std::fs::write(folder.join(SNAPSHOT), &text[..text.len() / 2]).unwrap();
            },
            "snapshot.json: it cannot be read",
            "Only when there is none, move this file away: then everything comes from the log",
        ),
        (
            "stopped",
            "the saved tables do not say which change was their last",
            |folder| change_snapshot(folder, |json| drop(json.as_object_mut().unwrap().remove("watermark"))),
            "missing field `watermark`",
            A_BACKUP,
        ),
        (
            "stopped",
            "records of a module this version does not have",
            |folder| change_snapshot(folder, |json| json["domains"] = serde_json::json!({"tally": 1})),
            "the module \"tally\", which this build does not have",
            "Start a build that has it",
        ),
        (
            "stopped",
            "mutes from a version that did not know them",
            |folder| {
                change_snapshot(folder, |json| {
                    let row = serde_json::json!({"key": hex::encode("user_muted"), "value": "7b7d"});
                    json["indexes"].as_array_mut().unwrap().push(serde_json::json!(["events", [row]]));
                });
            },
            "it holds mutes from a version that did not know them yet",
            THE_OLDER_VERSION,
        ),
        (
            "stopped",
            "a number that cannot be",
            |folder| std::fs::write(folder.join(folder::MANIFEST), r#"{"highest_commit_seq": 9223372036854775807}"#).unwrap(),
            "which cannot be",
            A_BACKUP,
        ),
        (
            "stopped",
            "the place for the older files is taken",
            |folder| std::fs::create_dir_all(folder.join(KEPT).join("streams")).unwrap(),
            "still holds files from an earlier move (streams)",
            "move them somewhere else",
        ),
        (
            "cut_off",
            "only the events are left",
            |folder| {
                std::fs::remove_dir_all(folder.join("projections")).unwrap();
                std::fs::remove_dir_all(folder.join("global")).unwrap();
                std::fs::remove_file(folder.join(folder::MANIFEST)).unwrap();
            },
            "a part of the folder is missing",
            A_BACKUP,
        ),
        (
            "stopped",
            "only the manifest is left",
            only_the_manifest,
            "a part of the folder is missing",
            A_BACKUP,
        ),
        (
            "stopped",
            "only a manifest that cannot be read is left",
            |folder| {
                only_the_manifest(folder);
                std::fs::write(folder.join(folder::MANIFEST), "{").unwrap();
            },
            "a part of the folder is missing",
            A_BACKUP,
        ),
        (
            "stopped",
            "only the manifest of a first run is left, which says that there was no change",
            |folder| {
                only_the_manifest(folder);
                std::fs::write(folder.join(folder::MANIFEST), r#"{"highest_commit_seq": 0}"#).unwrap();
            },
            "a part of the folder is missing",
            "delete storage-manifest.json there and start again",
        ),
        (
            "stopped",
            "only a manifest that says nothing is left",
            |folder| {
                only_the_manifest(folder);
                std::fs::write(folder.join(folder::MANIFEST), "{}").unwrap();
            },
            "a part of the folder is missing",
            "delete storage-manifest.json there and start again",
        ),
        (
            "stopped",
            "the folders are there, but empty, and the manifest cannot be read",
            |folder| {
                only_the_manifest(folder);
                std::fs::create_dir(folder.join("streams")).unwrap();
                std::fs::write(folder.join(folder::MANIFEST), "").unwrap();
            },
            "a part of the folder is missing",
            A_BACKUP,
        ),
        (
            "stopped",
            "the older files have no place to go",
            |folder| std::fs::write(folder.join(KEPT), "a note").unwrap(),
            "before-sqlite is not a folder",
            "move it away",
        ),
    ];
    for (folder, what, change, says, advice) in cases {
        let dir = old(folder);
        change(dir.path());
        let before = files(dir.path());
        let error = WabiDbEngine::open(config(dir.path())).await.expect_err(what).to_string();
        assert!(error.contains(says), "{what}: {error}");
        assert!(error.contains(advice) && error.contains("Nothing was changed"), "{what}: {error}");
        assert_eq!(files(dir.path()), before, "{what}");
    }
}

/// Somebody looked for the database with the program `sqlite3`, which made a file
/// without tables, and all that is left of the older version says how much there
/// was.
#[tokio::test]
async fn a_file_without_tables_does_not_hide_that_there_was_data() {
    let dir = old("stopped");
    only_the_manifest(dir.path());
    let sql = rusqlite::Connection::open(store::path_in(dir.path())).unwrap();
    sql.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(())).unwrap();
    drop(sql);
    assert!(store::path_in(dir.path()).metadata().unwrap().len() > 0);
    for _start in 0..2 {
        let error = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
        assert!(error.contains("a part of the folder is missing"), "{error}");
        assert!(dir.path().join(folder::MANIFEST).exists());
    }
}

/// With another root key nothing would be readable that the old one sealed.
#[tokio::test]
async fn another_root_key_is_refused_unless_the_operator_insists() {
    for folder in FOLDERS {
        let dir = old(folder);
        let before = files(dir.path());
        let mut other = config(dir.path());
        other.root_key = [7; 32];
        let refused = WabiDbEngine::open(other.clone()).await;
        assert!(matches!(refused, Err(WabiError::WrongRootKey { .. })), "{folder}: {refused:?}");
        assert_eq!(files(dir.path()), before, "{folder}");

        // The two files are readable without a key, the log is not.
        other.accept_unmatched_root_key = true;
        match WabiDbEngine::open(other).await {
            Ok(engine) => {
                assert_eq!(folder, "stopped");
                assert_same(&rows(engine.projection_state()), &expected(), "with another key");
            }
            Err(error) => {
                assert_eq!(folder, "cut_off", "{error}");
                assert!(error.to_string().contains("does not open with the root key"), "{error}");
                assert_eq!(files(dir.path()), before);
                assert_same(&rows(open(dir.path()).await.projection_state()), &expected(), "with its own key");
            }
        }
    }
}

/// The first start is cut off as soon as the database is there, and the next one
/// has another key in its settings.
#[tokio::test]
async fn the_database_belongs_to_its_key_from_the_first_moment() {
    let handlers = crate::engine::handlers::all(&[]).unwrap();
    for folder in FOLDERS {
        let dir = old(folder);
        let start = Start {
            data_dir: dir.path(),
            root_key: &ROOT_KEY,
            accept_unmatched_root_key: false,
            accept_missing_changes: false,
            modules: &[],
            handlers: &handlers,
        };
        run(&start).unwrap();
        let mut other = config(dir.path());
        other.root_key = [7; 32];
        let refused = WabiDbEngine::open(other).await;
        assert!(matches!(refused, Err(WabiError::WrongRootKey { .. })), "{folder}: {refused:?}");
        assert_same(&rows(open(dir.path()).await.projection_state()), &expected(), folder);
    }
}

/// Nobody can tell which of them the server should go on with.
#[tokio::test]
async fn a_database_and_older_files_that_do_not_belong_together_are_refused() {
    let refused = |folder: PathBuf, says: &'static str| async move {
        let before = files(&folder);
        let error = WabiDbEngine::open(config(&folder)).await.expect_err(says).to_string();
        assert!(error.contains(says) && error.contains("Nothing was changed"), "{error}");
        assert_eq!(files(&folder), before);
    };
    let older = fixture("before_sqlite/stopped");

    let dir = tempfile::tempdir().unwrap();
    drop(open(dir.path()).await);
    std::fs::remove_file(dir.path().join("projections")).unwrap();
    copy(&older, dir.path());
    refused(dir.path().to_owned(), "The database was not made from older files").await;

    // The copy from before the update is put back, but the database is still there.
    let dir = old("stopped");
    drop(open(dir.path()).await);
    std::fs::remove_file(dir.path().join("projections")).unwrap();
    copy(&older, dir.path());
    refused(dir.path().to_owned(), "They were put here after the database was made").await;

    // The database is gone. Starting again from the kept files would lose what
    // was written since, so somebody has to say so.
    let dir = old("stopped");
    drop(open(dir.path()).await);
    std::fs::remove_file(store::path_in(dir.path())).unwrap();
    refused(dir.path().to_owned(), "the database wabi.sqlite3 is missing or empty").await;
    // Also when an older version was started here by mistake, and later when the
    // older files are deleted.
    std::fs::write(dir.path().join(folder::MANIFEST), r#"{"highest_commit_seq": 0}"#).unwrap();
    refused(dir.path().to_owned(), "the database wabi.sqlite3 is missing or empty").await;
    std::fs::remove_dir_all(dir.path().join(KEPT)).unwrap();
    refused(dir.path().to_owned(), "the database wabi.sqlite3 is missing or empty").await;

    // Beside a database that manifest is only in the way.
    let dir = tempfile::tempdir().unwrap();
    drop(open(dir.path()).await);
    std::fs::write(dir.path().join(folder::MANIFEST), r#"{"highest_commit_seq": 0}"#).unwrap();
    drop(open(dir.path()).await);
    assert!(!dir.path().join(folder::MANIFEST).exists());
}

/// A copy that broke off after it made the first folder, or a first start that did. Every
/// server has changes before anybody can sign up, and an empty one would belong to whoever
/// comes first.
#[tokio::test]
async fn an_older_folder_without_a_change_is_not_taken_for_a_new_server() {
    let cases: [(&str, Change); 4] = [
        ("saved tables without a file", |dir| std::fs::create_dir(dir.join("projections")).unwrap()),
        ("streams without a file", |dir| std::fs::create_dir_all(dir.join("streams/other/ch_general/events")).unwrap()),
        ("an index without a file", |dir| std::fs::create_dir_all(dir.join("global/commit-index")).unwrap()),
        ("an index of 0 bytes", |dir| {
            std::fs::create_dir_all(dir.join("global/commit-index")).unwrap();
            std::fs::write(index(dir, 0), "").unwrap();
        }),
    ];
    for (what, change) in cases {
        let dir = tempfile::tempdir().unwrap();
        // The older version says 0 until its first run is over, whatever it has.
        std::fs::write(dir.path().join(folder::MANIFEST), r#"{"highest_commit_seq": 0}"#).unwrap();
        change(dir.path());
        let before = files(dir.path());
        let told = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
        assert!(told.contains("a part of the folder is missing") && told.contains("Nothing was changed"), "{what}: {told}");
        assert_eq!(files(dir.path()), before, "{what}");
        // Who knows that there never was a member does what it says.
        let left = folder::old_files(dir.path());
        assert!(told.contains(&format!("delete {} there and start again", left.join(", "))), "{what}: {told}");
        for name in left {
            let path = dir.path().join(name);
            if path.is_dir() { std::fs::remove_dir_all(path).unwrap() } else { std::fs::remove_file(path).unwrap() }
        }
        assert_eq!(send(&open(dir.path()).await, "the first one").await.unwrap(), 1, "{what}");
    }
}

/// `global/quarantine.json`: an operator took a change out, so that the server
/// could start.
#[tokio::test]
async fn a_change_that_was_taken_out_does_not_come_back() {
    let dir = old("cut_off");
    let last = changes(dir.path(), |event| {
        event.event_type == "message_created"
            && old_messages::decode(&event.payload).is_ok_and(|message| message.message_id == "m-last")
    });
    let list = format!(r#"{{"version": 1, "commit_seqs": [{}]}}"#, last[0]);
    std::fs::write(dir.path().join("global/quarantine.json"), list).unwrap();
    let engine = open(dir.path()).await;
    let mut wanted = expected();
    wanted.retain(|row| !row.contains(&hex::encode("m-last")));
    assert_eq!(wanted.len(), expected().len() - 1);
    assert_same(&rows(engine.projection_state()), &wanted, "without m-last");
}

/// A change had a number, was never confirmed and is in no file. Its number may
/// be on somebody's screen, so it is not given to another one.
#[tokio::test]
async fn a_number_that_was_used_is_not_used_again() {
    let dir = old("stopped");
    std::fs::write(dir.path().join(folder::MANIFEST), r#"{"highest_commit_seq": 500}"#).unwrap();
    let engine = open(dir.path()).await;
    assert_eq!(send(&engine, "the next one").await.unwrap(), 501);
    let told = why(Arc::new(engine).forget_older_files().await.unwrap());
    assert!(told.contains("they end with change 63, but numbers up to 500 were given"), "{told}");
}

/// The index does not name some changes, but their events are there. They can be from
/// changes that a power cut kept from being saved, so the server starts. It says so at every
/// start, and the older files stay until somebody deletes them who knows.
#[tokio::test]
async fn changes_do_not_go_missing_without_a_word() {
    let cases: [(&str, Change, &str); 7] = [
        ("the last file of the index is missing", |folder| std::fs::remove_file(index(folder, 3)).unwrap(), "12 change(s) from 52 to 63"),
        ("a file in the middle is empty", |folder| std::fs::write(index(folder, 1), "").unwrap(), "12 change(s) from 37 to 48"),
        ("a file in the middle has half a header", |folder| std::fs::write(index(folder, 1), b"WIDX\x01\0\0\0").unwrap(), "12 change(s) from 37 to 48"),
        (
            "a file in the middle was cut off, and did not say how much was in it",
            |folder| {
                cut(&index(folder, 0), 30);
                forget_count(&index(folder, 0));
            },
            "6 change(s) from 31 to 36",
        ),
        (
            "the last file was cut off, and an event in front of another one is damaged",
            |folder| {
                cut(&index(folder, 3), 5);
                forget_count(&index(folder, 3));
                // This file holds the events of the changes 57 and 58.
                let events = folder.join("streams/other/ch_general/events/00000002.wseg");
                let mut bytes = std::fs::read(&events).unwrap();
                bytes[40] ^= 0xff;
                std::fs::write(events, bytes).unwrap();
            },
            "6 change(s) from 58 to 63",
        ),
        (
            "an event is cut off at the end of its file, so it was never confirmed",
            |folder| {
                cut(&index(folder, 3), 5);
                forget_count(&index(folder, 3));
                // The event of change 58 is the last one in it.
                let events = folder.join("streams/other/ch_general/events/00000002.wseg");
                let bytes = std::fs::read(&events).unwrap();
                std::fs::write(events, &bytes[..bytes.len() - 16]).unwrap();
            },
            "6 change(s) from 57 to 63",
        ),
        (
            "one stream cannot be read",
            |folder| {
                std::fs::create_dir(folder.join("streams/channel/ch_2/events/00000009.wseg")).unwrap();
                std::fs::remove_file(index(folder, 3)).unwrap();
            },
            "12 change(s) from 52 to 63, and not all of them can be read",
        ),
    ];
    for (what, change, says) in cases {
        let dir = old("cut_off");
        std::fs::remove_dir_all(dir.path().join("projections")).unwrap();
        change(dir.path());
        let engine = Arc::new(open(dir.path()).await);
        let told = why(engine.forget_older_files().await.unwrap());
        assert!(told.contains(says), "{what}: {told}");
        let note = std::fs::read_to_string(dir.path().join(KEPT).join(folder::NOTE)).unwrap();
        assert!(note.contains(told.split_once(": ").unwrap().1), "{what}: {note}");
        assert_eq!(send(&engine, "the next one").await.unwrap(), WRITTEN + 1, "{what}: no number is used twice");
        drop(engine);
        let engine = Arc::new(open(dir.path()).await);
        assert_eq!(why(forget(&engine).await.unwrap()), told, "{what}: at every start");
        assert!(segment(&dir.path().join(KEPT), "ch_general").is_file(), "{what}");
    }
}

/// A copy that broke off on a full disk leaves empty files. Here nothing else says that
/// there was more.
#[tokio::test]
async fn an_empty_file_of_the_index_is_a_reason_to_look() {
    let dir = old("cut_off");
    std::fs::remove_dir_all(dir.path().join("projections")).unwrap();
    std::fs::write(index(dir.path(), 3), "").unwrap();
    let streams = dir.path().join("streams");
    for (name, events) in files(&streams) {
        let left = records(&events).iter().filter(|(number, _)| *number < 52).map(|(_, end)| *end).max();
        std::fs::write(streams.join(name), &events[..left.unwrap_or(0)]).unwrap();
    }
    let engine = Arc::new(open(dir.path()).await);
    assert_eq!(engine.applied_commit_seq(), 51);
    let told = why(engine.forget_older_files().await.unwrap());
    assert!(told.contains("there is nothing in global/commit-index/00000003.widx"), "{told}");
}

/// A change that failed before it was saved can have left events. Its number is missing in
/// the middle of a file, and nothing is wrong.
#[tokio::test]
async fn a_change_that_failed_is_no_reason_for_doubt() {
    let dir = old("cut_off");
    let index = index(dir.path(), 0);
    let bytes = std::fs::read(&index).unwrap();
    let whole = bytes.len();
    cut(&index, 9);
    let from = std::fs::metadata(&index).unwrap().len() as usize;
    std::fs::write(&index, &bytes).unwrap();
    cut(&index, 10);
    let to = std::fs::metadata(&index).unwrap().len() as usize;
    std::fs::write(&index, [&bytes[..from], &bytes[to..whole]].concat()).unwrap();
    forget_count(&index);
    let engine = Arc::new(open(dir.path()).await);
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
}

/// What the log has lost does not matter when it was before the saved tables. The older files
/// stay when this version is the first one to notice.
#[tokio::test]
async fn what_the_saved_tables_have_does_not_need_the_log() {
    let changes: [(&str, Change, Option<&str>); 9] = [
        ("the first file of the index is missing", |folder| std::fs::remove_file(index(folder, 0)).unwrap(), Some("00000000.widx is missing")),
        ("the first file of the index is empty", |folder| std::fs::write(index(folder, 0), "").unwrap(), Some("does not name 36 change(s)")),
        ("the first file of the index is shorter than it was", |folder| cut(&index(folder, 0), 5), Some("had 36 entries and has 5")),
        ("the first file of the index is damaged", |folder| damage(index(folder, 0)), Some("is damaged")),
        ("the log lost its beginning", lose_the_beginning, Some("the log began with change 1, and now begins with change 37")),
        (
            "the log lost its beginning, and no file says where that was",
            |folder| {
                lose_the_beginning(folder);
                std::fs::remove_file(folder.join(folder::MANIFEST)).unwrap();
            },
            None,
        ),
        (
            "the log lost its beginning, and the older version knew it",
            |folder| {
                lose_the_beginning(folder);
                std::fs::write(folder.join("global/incomplete-log.json"), r#"{"incomplete_below": 36}"#).unwrap();
            },
            None,
        ),
        ("an early event is missing", |folder| std::fs::remove_file(segment(folder, "users")).unwrap(), None),
        ("an early event is damaged", |folder| damage(segment(folder, "users")), None),
    ];
    for (what, change, says) in changes {
        let dir = old("cut_off");
        change(dir.path());
        let engine = match WabiDbEngine::open(config(dir.path())).await {
            Ok(engine) => Arc::new(engine),
            Err(error) => panic!("{what}: {error}"),
        };
        assert_same(&rows(engine.projection_state()), &expected(), what);
        match (forget(&engine).await.unwrap(), says) {
            (OlderFiles::Deleted, None) => {}
            (OlderFiles::Stay(told), Some(says)) => assert!(told.contains(says), "{what}: {told}"),
            (said, _) => panic!("{what}: {said:?}"),
        }
    }
}

/// An operator without any other copy gets everything that can be read, and is told what was
/// left out as long as the older files are there, which is for good.
#[tokio::test]
async fn who_has_no_other_copy_gets_what_can_be_read() {
    // How much is there without the saved tables when nothing is refused: a few changes that
    // the index does not name.
    let without = old("cut_off");
    without_saved_tables(without.path());
    std::fs::write(index(without.path(), 1), "").unwrap();
    let without = rows(open(without.path()).await.projection_state());

    let has_all: fn(&BTreeSet<String>) = |found| assert_same(found, &expected(), "nothing was lost");
    let cases: [(&str, Change, &str, Box<dyn Fn(&BTreeSet<String>)>); 7] = [
        (
            "a file of the index is missing, and the saved tables are",
            |folder| {
                without_saved_tables(folder);
                std::fs::remove_file(index(folder, 1)).unwrap();
            },
            "00000001.widx is missing",
            Box::new(move |found| assert_same(found, &without, "the same as with an empty one")),
        ),
        // The saved messages are newer than the other tables, as in every copy of a server
        // that was running.
        (
            "a copy of a server that was running, and a file of the index did not arrive",
            |folder| {
                remove_model(folder);
                std::fs::copy(fixture("before_sqlite/stopped").join(MODEL), folder.join(MODEL)).unwrap();
                std::fs::remove_file(index(folder, 1)).unwrap();
            },
            "00000001.widx is missing",
            Box::new(|found| assert_same(&of_tables(found, is_own), &of_tables(&expected(), is_own), "every message")),
        ),
        (
            "most of the index is missing",
            |folder| {
                without_saved_tables(folder);
                cut(&index(folder, 0), 20);
                forget_count(&index(folder, 0));
                (1..4).for_each(|number| std::fs::remove_file(index(folder, number)).unwrap());
            },
            "does not name 43 change(s) from 21 to 63",
            Box::new(|found| {
                let is_user = |table: &str| table == "users";
                assert_eq!(of_tables(found, is_user).len(), 3, "the deletion of one is not there any more");
                assert!(found.iter().any(|row| row.contains(&hex::encode("m-deleted"))));
            }),
        ),
        // These two changes are an edit and a deletion of messages that the saved ones have.
        (
            "events are missing that only the saved messages know",
            |folder| std::fs::remove_file(segment(folder, "ch_general")).unwrap(),
            "2 change(s) from 37 to 38 cannot be read, or do not fit without the missing ones, and were left out",
            Box::new(has_all),
        ),
        (
            "events are damaged",
            |folder| {
                without_saved_tables(folder);
                damage(segment(folder, "ch_general"));
            },
            "change(s) from 3",
            Box::new(|found| {
                let missing = expected().difference(found).count();
                assert!((1..=4).contains(&missing), "{missing} rows are missing");
            }),
        ),
        (
            "all events are missing",
            |folder| std::fs::remove_dir_all(folder.join("streams")).unwrap(),
            "27 change(s) from 37 to 63 cannot be read",
            Box::new(|found| {
                let is_message = |table: &str| table == "messages";
                assert!(!of_tables(found, is_message).is_empty());
                assert!(found.iter().any(|row| row.starts_with("users ")));
            }),
        ),
        ("nothing is missing", |_| {}, "", Box::new(has_all)),
    ];
    for (what, change, says, look) in cases {
        let dir = old("cut_off");
        change(dir.path());
        if !says.is_empty() {
            WabiDbEngine::open(config(dir.path())).await.expect_err(what);
        }
        let engine = match open_with_less(dir.path()).await {
            Ok(engine) => Arc::new(engine),
            Err(error) => panic!("{what}: {error}"),
        };
        look(&rows(engine.projection_state()));
        let said = forget(&engine).await.unwrap();
        if says.is_empty() {
            assert_eq!(said, OlderFiles::Deleted, "{what}");
        } else {
            let told = why(said);
            assert!(told.contains(says), "{what}: {told}");
            assert!(!kept(dir.path()).is_empty(), "{what}");
        }
        assert_eq!(send(&engine, "the next one").await.unwrap(), WRITTEN + 1, "{what}: no number is used twice");
    }
}

/// With a wrong key nothing of the log can be read. Who says yes to both gets the saved
/// tables, but never an empty server: the next person to sign up would own it.
#[tokio::test]
async fn nothing_makes_an_empty_server_of_an_older_folder() {
    let with_everything = |folder: &Path| {
        let mut config = config(folder);
        config.root_key = [7; 32];
        config.accept_unmatched_root_key = true;
        config.accept_missing_changes = true;
        config
    };
    let dir = old("cut_off");
    let engine = Arc::new(WabiDbEngine::open(with_everything(dir.path())).await.unwrap());
    let found = rows(engine.projection_state());
    assert!(found.iter().any(|row| row.starts_with("users ")) && found.iter().any(|row| row.starts_with("messages ")));
    assert!(why(forget(&engine).await.unwrap()).contains("27 change(s) from 37 to 63 cannot be read"));

    let dir = old("cut_off");
    without_saved_tables(dir.path());
    let before = files(dir.path());
    let told = WabiDbEngine::open(with_everything(dir.path())).await.unwrap_err().to_string();
    assert!(told.contains("nobody owns this server in what is there"), "{told}");
    assert_eq!(files(dir.path()), before);
}

/// A copy that was made to look at it, or as a backup, may not write. Its data
/// moves all the same, and it stays a copy.
#[tokio::test]
async fn a_copy_that_may_not_write_moves_too() {
    let dir = old("cut_off");
    let marker = dir.path().join(crate::engine::LIVE_CHECKPOINT_MARKER);
    std::fs::write(&marker, "").unwrap();
    let engine = open(dir.path()).await;
    assert_same(&rows(engine.projection_state()), &expected(), "a copy");
    assert!(engine.local_writer_fenced().await && marker.exists());
    send(&engine, "not here").await.unwrap_err();
}

/// Adds up what its events say.
struct Tally;

impl DomainProjection for Tally {
    fn apply(&self, event: &DurableEvent, indexes: &DomainIndexes<'_>) -> Result<()> {
        let text: String = serde_json::from_slice(&event.payload).unwrap();
        let amount: u64 = text.strip_prefix("a=").unwrap().parse().unwrap();
        let before = indexes.get("totals", b"a")?.map_or(0, |bytes| u64::from_be_bytes(bytes.try_into().unwrap()));
        indexes.put("totals", b"a".to_vec(), (before + amount).to_be_bytes().to_vec())
    }
}

/// The events of a module were in the log alone. They come over, and its tables
/// are made from them.
#[tokio::test]
async fn the_events_of_a_module_come_over() {
    let tally = DomainModule { id: "tally", version: 1, event_types: &["tally.added"], projection: Arc::new(Tally) };
    for folder in FOLDERS {
        let dir = old(folder);
        for _start in 0..2 {
            let modules = vec![tally.clone()];
            let engine = WabiDbEngine::open_with_modules(config(dir.path()), "node-1".into(), modules).await.unwrap();
            let total = engine.domain_reader("tally").unwrap().get("totals", b"a").unwrap();
            assert_eq!(total, Some(42u64.to_be_bytes().to_vec()), "{folder}");
            let mut found = rows(engine.projection_state());
            found.retain(|row| !row.starts_with(domain_modules::INDEX_PREFIX));
            assert_same(&found, &expected(), folder);
        }
    }
}

/// Until December every press of a vote button counted. The log says who
/// pressed; an account has one vote now.
#[tokio::test]
async fn votes_that_counted_every_press_are_counted_again() {
    const FORUM: &str = "forum_posts";
    fn count_every_press(folder: &Path) {
        change_snapshot(folder, |json| {
            json.as_object_mut().unwrap().remove("core_projections");
            for row in rows_of(json, FORUM) {
                let mut post = forum::decode_record(&hex::decode(row["value"].as_str().unwrap()).unwrap()).unwrap();
                post.votes_up += 9;
                row["value"] = hex::encode(forum::encode_record(&post)).into();
            }
            json["indexes"].as_array_mut().unwrap().retain(|table| table[0] != "forum_votes");
        });
    }
    let dir = old("stopped");
    count_every_press(dir.path());
    let engine = open(dir.path()).await;
    assert_same(&rows(engine.projection_state()), &expected(), "counted again");

    // Without the events nobody can count again. The posts stay as they are.
    let dir = old("stopped");
    count_every_press(dir.path());
    std::fs::remove_file(segment(dir.path(), "ch_forum")).unwrap();
    let engine = open(dir.path()).await;
    let is_forum = |row: &String| row.starts_with("forum_");
    let (mut found, mut wanted) = (rows(engine.projection_state()), expected());
    let posts = found.iter().filter(|row| is_forum(row)).count();
    assert_eq!(posts, engine.projection_state().index_len(FORUM).unwrap());
    engine
        .projection_state()
        .for_each(FORUM, |_, value| assert!(forum::decode_record(value).unwrap().votes_up >= 9))
        .unwrap();
    found.retain(|row| !is_forum(row));
    wanted.retain(|row| !is_forum(row));
    assert_same(&found, &wanted, "everything else");
}
