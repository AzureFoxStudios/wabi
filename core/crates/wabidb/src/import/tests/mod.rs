//! Folders that real older versions wrote, in `tests/fixtures`:
//!
//! - `before_sqlite`: the last version with a log. `stopped` is a folder after an
//!   ordinary end, `cut_off` the same one as a power cut leaves it: its saved
//!   tables are older than its messages, and those are older than its log. Both
//!   hold the same changes, and `expected.txt` has every row as that version had
//!   it. `make_fixture.rs.txt` says how they were made. `event_types.txt` has every
//!   kind of event that it knew.
//! - `pre_versioning_records`: a version from the summer of 2026 ([`old_records`]).

mod old_records;

use super::layout_one::messages::{self as layout_1, OldMessage};
use super::log::MOST_AT_ONCE;
use super::*;
use crate::command::{EventToWrite, RoomOwnerPrecondition};
use crate::domain_modules::{DomainIndexes, DomainProjection};
use crate::engine::WabiDbEngine;
use crate::projections::messages::{self, MessageRecord, MessagesProjection};
use crate::projections::records::record_of;
use crate::projections::{keep_times, room_placement, server_notes, test_poison};
use crate::store::writer::LatestTime;
use crate::store::{ON_A_NETWORK_SHARE, ROOM_FOR_PAGES};
#[cfg(target_os = "linux")]
use crate::tests::fake_disk::FakeDisk;
use crate::tests::{command, config, event, numbered, numbers_in, open, ROOT_KEY};
use rusqlite::{params, types::ValueRef};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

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

/// Versions before September 2026 did not know these events, and kept of each kind the last one.
fn forget_the_mutes(folder: &Path) {
    change_snapshot(folder, |json| {
        let tables = json["indexes"].as_array_mut().unwrap();
        tables.retain(|table| !["mutes", "deafens", "events"].contains(&table[0].as_str().unwrap()));
        let last = ["user_muted", "user_deafened"].map(|kind| serde_json::json!({"key": hex::encode(kind), "value": "7b7d"}));
        tables.push(serde_json::json!(["events", last]));
    });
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

/// What is told about saved rows that the log knows better.
fn not_used(rows: u64, table: &str) -> String {
    format!(
        "{rows} row(s) of the saved tables (projections) say something else than the log, the first in {table}, and \
         were not used"
    )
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
        layout_1::key(&message.channel_id, &message.message_id),
        message.channel_id.clone().into(),
        message.message_id.clone().into(),
        message.author_user_id.to_le_bytes().into(),
        layout_1::encode(&message),
    ];
    format!("messages {}", columns.map(hex::encode).join(" "))
}

fn expected() -> BTreeSet<String> {
    let text = std::fs::read_to_string(fixture("before_sqlite/expected.txt")).unwrap();
    let rows = text.lines().filter(|row| !row.starts_with("message_versions "));
    rows.map(|row| match row.strip_prefix("messages ") {
        Some(columns) => {
            let record = hex::decode(columns.rsplit(' ').next().unwrap()).unwrap();
            message_row(layout_1::decode(&record).unwrap().into())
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
    log.each_commit(0..=u64::MAX, |seq, events| {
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

/// Change the saved row of an account.
fn change_account(folder: &Path, user_id: u64, change: impl FnOnce(&mut users::UserRecord)) {
    change_snapshot(folder, |json| {
        let key = hex::encode(users::encode_key(user_id));
        let row = rows_of(json, "users").iter_mut().find(|row| row["key"] == *key).unwrap();
        let mut user = users::decode_record(&hex::decode(row["value"].as_str().unwrap()).unwrap()).unwrap();
        change(&mut user);
        row["value"] = hex::encode(users::encode_record(&user)).into();
    });
}

/// What the log says when an account gets this password, and nothing else of it changes.
fn new_password(user_id: u64, password_hash: &str) -> Vec<u8> {
    let user = crate::tests::golden_records::user_v1_decoded();
    let (username, color) = Default::default();
    users::encode_record(&users::UserRecord { user_id, password_hash: password_hash.into(), username, color, ..user })
}

/// One step with recovery codes, as the log says it.
fn recovery(operation: serde_json::Value) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({ "schemaVersion": 1, "migration": false, "operations": [operation] })).unwrap()
}

/// Every server makes this list of codes, and the one of ended sign-ins, at its first start.
fn begin_the_codes(folder: &Path, seq: u64) {
    let begin = br#"{"schemaVersion":1,"migration":true,"operations":[{"operation":"initialize"}]}"#;
    let lists = [(auth_revocations::STREAM, auth_revocations::EVENT, &begin[..]), (recovery_codes::STREAM, recovery_codes::EVENT, begin)];
    add_change(folder, seq, &lists);
}

/// Takes one message out of the saved ones.
fn lose_message(folder: &Path, id: &str) {
    for table in ["messages", "message_versions"] {
        change_model(folder, &format!("DELETE FROM {table} WHERE message_id = '{id}'"));
    }
}

/// Take the account 8 out of the saved tables.
fn lose_the_account(folder: &Path) {
    change_snapshot(folder, |json| {
        let gone = hex::encode(users::encode_key(8));
        rows_of(json, "users").retain(|row| row["key"] != *gone);
    });
}

/// The account that change 52 deleted is in the saved tables again, with its password.
fn bring_back_the_account(folder: &Path) {
    let (before, key) = (old("cut_off"), hex::encode(users::encode_key(9)));
    let mut row = None;
    change_snapshot(before.path(), |json| row = rows_of(json, "users").iter().find(|row| row["key"] == *key).cloned());
    change_snapshot(folder, |json| rows_of(json, "users").push(row.unwrap()));
}

/// The room that change 61 deleted is in the saved ones again.
fn bring_back_the_room(folder: &Path) {
    let before = old("cut_off");
    let room = "SELECT record FROM channels WHERE key = CAST('ch_old' AS BLOB)";
    let room: Vec<u8> = sqlite_file(&before.path().join(MODEL)).query_row(room, [], |row| row.get(0)).unwrap();
    let model = sqlite_file(&folder.join(MODEL));
    model.execute("INSERT INTO channels (key, record) VALUES (CAST('ch_old' AS BLOB), ?1)", [room]).unwrap();
}

fn remove_model(folder: &Path) {
    std::fs::remove_file(folder.join(MODEL)).unwrap();
    std::fs::remove_file(folder.join(format!("{MODEL}-wal"))).unwrap();
}

/// On GitHub every test runs in a process of its own, and this can be its first use of SQLite.
fn sqlite_file(path: &Path) -> rusqlite::Connection {
    store::prepare_sqlite();
    rusqlite::Connection::open(path).unwrap()
}

fn change_model(folder: &Path, sql: &str) {
    let model = sqlite_file(&folder.join(MODEL));
    model.execute_batch(sql).unwrap();
}

/// Let the saved rows of a message be the ones from when it was written.
fn as_it_was_written(folder: &Path, id: &str) {
    let (seq, record) = written(folder, id);
    let (bytes, in_front) = (layout_1::encode(&record), 8 + record.channel_id.len() + 8);
    let model = sqlite_file(&folder.join(MODEL));
    model.execute("UPDATE messages SET record = ?1 WHERE message_id = ?2", params![bytes, id]).unwrap();
    model
        .execute(
            "UPDATE message_versions SET record = ?1, \
             key = CAST(substr(key, 1, ?3) || ?4 || substr(key, ?3 + 9) AS BLOB) WHERE message_id = ?2",
            params![bytes, id, in_front as i64, seq.to_be_bytes()],
        )
        .unwrap();
}

/// What the log says about a message that was written, and the number of that change.
fn written(folder: &Path, id: &str) -> (u64, OldMessage) {
    let mut found = None;
    let mut log = Log::open(folder, &ROOT_KEY).unwrap();
    log.each_commit(0..=u64::MAX, |seq, events| {
        for event in events?.iter().filter(|event| event.event_type == "message_created") {
            let record = layout_1::MessagesProjection::created(event)?;
            if record.message_id == id {
                found = Some((seq, record));
            }
        }
        Ok(())
    })
    .unwrap();
    found.unwrap()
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

/// Let the saved tables be what the log makes of everything, as after an ordinary end.
async fn save_what_the_log_says(folder: &Path) {
    let (alone, elsewhere) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    copy(folder, alone.path());
    without_saved_tables(alone.path());
    drop(open_with_less(alone.path()).await.unwrap());
    let saved = elsewhere.path().join("saved");
    crate::inspect::older_files_from_database(alone.path(), &saved).unwrap();
    without_saved_tables(folder);
    copy(&saved.join("projections"), &folder.join("projections"));

    // The way back knows of a message only its place in the room. The older version had the
    // number of its last change there, as layout 1 has it.
    let as_then = elsewhere.path().join("layout-1");
    let new = layout_one::make(&as_then, true).unwrap();
    let start = Start {
        data_dir: folder,
        root_key: &ROOT_KEY,
        accept_unmatched_root_key: false,
        accept_missing_changes: true,
        modules: &[],
        handlers: &crate::engine::handlers::all(&[]).unwrap(),
    };
    let mut log = Log::open(folder, &ROOT_KEY).unwrap();
    let read = |state: &ProjectionState| from_the_log(&start, state, &mut log, NOTHING, 1..=u64::MAX, true, false).map(drop);
    new.change(0, read).unwrap();
    drop(new);
    let tables = ["messages", "message_versions"];
    let anew = tables.map(|table| format!("DELETE FROM main.{table}; INSERT INTO main.{table} SELECT * FROM log.{table};"));
    change_model(folder, &format!("ATTACH DATABASE '{}' AS log; {}", as_then.display(), anew.concat()));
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
    table == "messages" || back::SAME_TABLES.iter().any(|(own, _)| *own == table)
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

/// Put the entries of some files of the index, the last ones there are, into the first of them.
fn in_one_file(folder: &Path, numbers: std::ops::RangeInclusive<u32>) {
    let first = index(folder, *numbers.start());
    let mut bytes = std::fs::read(&first).unwrap();
    for number in numbers.skip(1) {
        bytes.extend(&std::fs::read(index(folder, number)).unwrap()[16..]);
        std::fs::remove_file(index(folder, number)).unwrap();
    }
    std::fs::write(first, bytes).unwrap();
}

/// Take one entry out of the middle of a file of the index, as if that change had failed.
fn take_out(index: &Path, entry: usize) {
    let bytes = std::fs::read(index).unwrap();
    let end_of = |entries| {
        cut(index, entries);
        let end = std::fs::metadata(index).unwrap().len() as usize;
        std::fs::write(index, &bytes).unwrap();
        end
    };
    let (from, to) = (end_of(entry - 1), end_of(entry));
    std::fs::write(index, [&bytes[..from], &bytes[to..]].concat()).unwrap();
    forget_count(index);
}

/// Let nothing be left of the events of one change, as if the disk had written zeros there.
fn lose_events(folder: &Path, seq: u64) {
    let mut lost = 0;
    for (name, mut events) in files(&folder.join("streams")) {
        let mut from = 0;
        for (number, end) in records(&events) {
            if number == seq {
                events[from..end].fill(0);
                lost += 1;
            }
            from = end;
        }
        std::fs::write(folder.join("streams").join(name), events).unwrap();
    }
    assert!(lost > 0, "change {seq} has no events");
}

/// Numbers were given to changes that are nowhere. So perhaps the log is not the whole one.
fn lack_perhaps_some(folder: &Path) {
    std::fs::write(folder.join(folder::MANIFEST), r#"{"highest_commit_seq": 500}"#).unwrap();
}

/// The log goes on after a number that nobody knows anything about, in the next file of its
/// index. So it may lack a change, and nothing says that it does.
fn skip_a_number(folder: &Path, newest: u64) {
    add_change(folder, newest + 2, &[("ch_general", "of.no.version", b"?")]);
}

/// The two ways of the move for a folder in which nothing is wrong: everything from a log that
/// has every change, or the saved tables and then the log. And the last change in it.
const WAYS: [(&str, Change, u64); 2] = [
    ("the whole log", |_| {}, WRITTEN),
    ("perhaps not the whole log", |folder| skip_a_number(folder, WRITTEN), WRITTEN + 2),
];

/// Neither of the two ways finds a fault in this folder.
async fn no_fault_in(folder: &Path, newest: u64) -> Arc<WabiDbEngine> {
    let other = tempfile::tempdir().unwrap();
    copy(folder, other.path());
    skip_a_number(other.path(), newest);
    assert_eq!(forget(&Arc::new(open(other.path()).await)).await.unwrap(), OlderFiles::Deleted);

    let engine = Arc::new(open(folder).await);
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
    engine
}

/// The older version went on for a while without what the log had up to this change.
fn note_as_lost(folder: &Path, up_to: u64) {
    std::fs::write(folder.join("global/incomplete-log.json"), format!(r#"{{"incomplete_below": {up_to}}}"#)).unwrap();
}

/// Let a file of the index say that it had this many entries.
fn say_count(index: &Path, entries: u32) {
    let mut bytes = std::fs::read(index).unwrap();
    bytes[8..12].copy_from_slice(&entries.to_le_bytes());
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

/// Adds one more change to the log of a folder, as the older version wrote it. For each
/// event: its stream, its type and its payload.
fn add_change(folder: &Path, seq: u64, events: &[(&str, &str, &[u8])]) {
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    let (mut places, mut hashes) = (Vec::new(), Vec::new());
    for (stream, event_type, payload) in events {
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

        let file = folder.join("streams/other").join(stream.replace(':', "%3A")).join("events/00000001.wseg");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let mut written = std::fs::read(&file).unwrap_or_default();
        places.extend(hash);
        places.push(6);
        places.extend(1u64.to_le_bytes());
        places.extend((written.len() as u32).to_le_bytes());
        places.extend((record.len() as u32).to_le_bytes());
        hashes.extend(blake3::hash(&locked).as_bytes());
        written.extend(&record);
        std::fs::write(file, written).unwrap();
    }

    let mut entry = [seq.to_le_bytes(), 1_798_000_000_000_000i64.to_le_bytes(), 1u64.to_le_bytes()].concat();
    entry.extend([0; 16 + 16 + 1]);
    for part in [places, hashes] {
        entry.extend((events.len() as u32).to_le_bytes());
        entry.extend(part);
    }
    let mut index = [0; 12].to_vec();
    index.extend(crc32c::crc32c(&index).to_le_bytes());
    index.extend((entry.len() as u32).to_le_bytes());
    index.extend(&entry);
    index.extend(crc32c::crc32c(&entry).to_le_bytes());
    let indexes = folder.join("global/commit-index");
    let number = std::fs::read_dir(&indexes).unwrap().count();
    std::fs::write(indexes.join(format!("{number:08}.widx")), index).unwrap();
}

/// Let the saved tables say that they end with this change.
fn saved_with(folder: &Path, seq: u64) {
    change_model(folder, &format!("UPDATE applied_commit_seq SET seq = {seq}"));
    change_snapshot(folder, |json| json["watermark"] = seq.into());
}

/// A message in `ch_general`, as older versions wrote it.
fn old_message(id: &str) -> Vec<u8> {
    layout_1::encode(&crate::projections::message_lookup::tests::record("ch_general", id).into())
}

/// Adds a message that is only in the log.
fn add_message(folder: &Path, seq: u64) {
    add_change(folder, seq, &[("ch_general", "message_created", &old_message(&format!("number {seq}")))]);
}

/// The power went when the events of change 64 were on the disk, and its entry in the index was
/// not. After the next start came one more change.
fn the_power_went(folder: &Path) {
    add_message(folder, 64);
    std::fs::remove_file(index(folder, 4)).unwrap();
    add_change(folder, 65, &[("tally.a", "tally.added", br#""a=1""#)]);
    saved_with(folder, 65);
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
    add_change(folder.path(), WRITTEN + 1, &[("workspace-large", workspace::EVENT, &payload)]);
    let record = std::fs::metadata(segment(folder.path(), "workspace-large")).unwrap().len();
    assert!(record > 16 << 20, "{record} bytes are not above the old limit");

    let engine = open(folder.path()).await;
    assert_eq!(engine.applied_commit_seq(), WRITTEN + 1);
    let row = engine.projection_state().get(workspace::INDEX, key.as_bytes()).unwrap().unwrap();
    let row = serde_json::from_slice::<serde_json::Value>(&row).unwrap();
    assert!(row == file, "the file is not what was saved");
}

/// A row goes through the new file in every state it ever had. Of what was deleted, edited out
/// or replaced before the move, the new files keep nothing.
#[tokio::test]
async fn what_was_gone_before_the_move_is_in_no_new_file() {
    use crate::projections::workspace;
    const MESSAGES: usize = 3_000;
    const SHARED: usize = 400;
    const EDITED: usize = 50_000;
    const FILE: usize = 60_000;
    let message = |kind, n: usize, text: String| {
        let (room, id) = (format!("ch_{:02}", n % 40), blake3::hash(&n.to_le_bytes()).to_hex());
        let record = crate::projections::message_lookup::tests::record(&room, &format!("msg_{}", &id[..32]));
        let is_deleted = kind == "message_deleted";
        (room, kind, layout_1::encode(&OldMessage { body: text, is_deleted, ..record.into() }))
    };
    let shared = |n: usize, revision, text: String| {
        let (key, value) = (format!("artifact:{n}"), serde_json::json!({ "checkpoint": text.repeat(1 + n % 20) }));
        let row = workspace::WorkspaceRecord { schema: 1, key, revision, owner_user_id: 1, value };
        (format!("workspace-{n}"), workspace::EVENT, serde_json::to_vec(&row).unwrap())
    };
    let folder = old("stopped");
    let mut seq = WRITTEN;
    // One event in each room, so that rows come in the middle of the tables.
    let mut write = |events: Vec<(String, &str, Vec<u8>)>| {
        let events: Vec<_> = events.iter().map(|(stream, kind, bytes)| (stream.as_str(), *kind, bytes.as_slice())).collect();
        seq += 1;
        add_change(folder.path(), seq, &events);
    };
    let all: Vec<usize> = (0..MESSAGES).collect();
    for some in all.chunks(40) {
        write(some.iter().map(|&n| message("message_created", n, numbered(n))).collect());
    }
    for some in all.chunks(40) {
        let changed = some.iter().filter(|n| *n % 3 > 0).map(|&n| match n % 3 {
            1 => message("message_deleted", n, numbered(n)),
            _ => message("message_edited", n, numbered(EDITED + n)),
        });
        write(changed.collect());
    }
    for some in all[..SHARED].chunks(40) {
        write(some.iter().map(|&n| shared(n, 1, numbered(FILE + n))).collect());
        write(some.iter().filter(|n| *n % 2 > 0).map(|&n| shared(n, 2, String::new())).collect());
    }
    let mut stay: BTreeSet<usize> = (0..SHARED).step_by(2).map(|n| FILE + n).collect();
    stay.extend((0..MESSAGES).filter(|n| n % 3 != 1).map(|n| if n % 3 == 0 { n } else { EDITED + n }));

    let engine = open(folder.path()).await;
    assert_eq!(engine.applied_commit_seq(), seq);
    engine.look_at_pages_now();
    let until = Instant::now() + Duration::from_secs(20);
    while numbers_in(folder.path()) != stay {
        let found = numbers_in(folder.path());
        let (more, gone) = (found.difference(&stay).count(), stay.difference(&found).count());
        assert!(Instant::now() < until, "{more} are still there, and {gone} that should be there are not");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn every_row_arrives_whatever_is_left_of_the_older_files() {
    let shapes: [(&str, Change); 14] = [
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
            assert!(!read_model::GENERATIONS.contains(&3));
            change_model(folder, "UPDATE read_model_meta SET generation = 3; DELETE FROM messages");
        }),
        ("the older version wanted to build the messages again", |folder| {
            change_model(folder, "DELETE FROM messages");
            std::fs::write(folder.join("projections/read-model.rebuild"), "").unwrap();
        }),
        ("the messages do not say with which change they end", |folder| {
            change_model(folder, "DELETE FROM applied_commit_seq WHERE projection = 'channels'");
        }),
        ("the saved tables are from before albums had a way by their id", |folder| {
            change_snapshot(folder, |json| {
                json["indexes"].as_array_mut().unwrap().retain(|table| table[0] != albums::ID_INDEX);
            });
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
            for (way, prepare, newest) in WAYS {
                let (dir, what) = (old(folder), format!("{folder}, {shape}, {way}"));
                change(dir.path());
                prepare(dir.path());
                let engine = match WabiDbEngine::open(config(dir.path())).await {
                    Ok(engine) => Arc::new(engine),
                    Err(error) => panic!("{what}: {error}"),
                };
                assert_same(&rows(engine.projection_state()), &expected, &what);
                assert_eq!(send(&engine, "the next one").await.unwrap(), newest + 1, "{what}");
                assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted, "{what}");
            }
        }
    }
}

/// The list of what is in which table has every table, and today's version reads
/// what older ones wrote.
#[tokio::test]
async fn every_record_that_came_over_can_be_read() {
    for (way, prepare, _) in WAYS {
        let dir = old(FOLDERS[0]);
        prepare(dir.path());
        let engine = WabiDbEngine::open(config(dir.path())).await.unwrap();
        assert_eq!(crate::inspect::unreadable(dir.path()).unwrap(), Vec::<String>::new(), "{way}");
        let known = |table: &str, key: &[u8], value: &[u8]| {
            let keys_only = table == crate::projections::albums::ID_INDEX;
            assert!(keys_only || record_of(table, key, value).is_some(), "what is in the table {table}?");
            Ok(true)
        };
        engine.projection_state().for_each_index_row(known).unwrap();
    }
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
            lose_the_beginning(folder);
            note_as_lost(folder, 36);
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
    log.each_commit(0..=u64::MAX, |_, events| Ok(commits.push(events?))).unwrap();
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
        let mut message = MessageRecord::from(layout_1::decode(&written.payload).unwrap());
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

    // Some of it was there before the move.
    let dir = old("stopped");
    let own = ["my backup/streams", "projections-2", "streams-2026", "global-1-2"];
    let make = |name: &str| std::fs::create_dir_all(dir.path().join(KEPT).join(name)).unwrap();
    own[..2].iter().copied().for_each(make);
    let engine = Arc::new(open(dir.path()).await);
    own[2..].iter().copied().for_each(make);
    // A name that is taken gets the number of the move.
    let moved_at = folder::note(dir.path()).unwrap();
    [format!("projections-{moved_at}"), format!("streams-{moved_at}-2")].iter().map(String::as_str).for_each(make);
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
    assert!(own.iter().all(|name| dir.path().join(KEPT).join(name).is_dir()));
    assert_eq!(std::fs::read_dir(dir.path().join(KEPT)).unwrap().count(), own.len());
    assert_eq!(engine.forget_older_files().await.unwrap(), OlderFiles::None);
}

/// Files with a name that the move gives to its own.
#[tokio::test]
async fn what_somebody_had_there_before_stays_as_it_was() {
    let dir = old("stopped");
    let kept = dir.path().join(KEPT);
    std::fs::create_dir(&kept).unwrap();
    let theirs = ["wabi.sqlite3-journal", "wabi.sqlite3-wal", "wabi.sqlite3-shm", folder::NOTE];
    theirs.iter().for_each(|name| std::fs::write(kept.join(name), name).unwrap());
    std::fs::write(store::log_of(&store::path_in(dir.path())), "of a database that is gone").unwrap();
    let engine = Arc::new(open(dir.path()).await);
    let moved_at = folder::note(dir.path()).expect("the note of this move is there");
    assert!(kept.join(format!("wabi.sqlite3-wal-{moved_at}")).is_file());
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
    let left = std::fs::read_dir(&kept).unwrap().map(|entry| entry.unwrap().path());
    let left: BTreeMap<_, _> = left.map(|path| (std::fs::read_to_string(&path).unwrap(), path)).collect();
    assert_eq!(left.keys().map(String::as_str).collect::<BTreeSet<_>>(), theirs.into(), "{left:?}");
    let name_of = |says: &str| left[says].file_name().unwrap().to_str().unwrap().to_owned();
    assert!(theirs[..3].iter().all(|name| name_of(name) == *name), "{left:?}");
    assert_eq!(name_of(folder::NOTE), format!("{}-{moved_at}", folder::NOTE));

    // The note of an earlier move says nothing about these files.
    let dir = old("stopped");
    let kept = dir.path().join(KEPT);
    std::fs::create_dir(&kept).unwrap();
    std::fs::write(kept.join(folder::NOTE), "The database was made from these files.\n\nmove 1\n").unwrap();
    let engine = Arc::new(open(dir.path()).await);
    assert!(folder::note(dir.path()).is_some_and(|number| number > 1));
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
    assert!(!kept.exists());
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

/// One of its two rows is enough for a message: it has everything, and a page showed it or a
/// quote named it until now.
#[tokio::test]
async fn a_message_that_is_only_half_there_gets_the_new_form_like_the_others() {
    for table in ["messages", "message_versions"] {
        let dir = old("stopped");
        drop(open(dir.path()).await);
        go_back_to_layout_1(dir.path());
        let sql = rusqlite::Connection::open(store::path_in(dir.path())).unwrap();
        let half = format!("DELETE FROM {table} WHERE message_id = 'm-edited'");
        assert_eq!(sql.execute(&half, []).unwrap(), 1);
        drop(sql);
        let engine = open(dir.path()).await;
        assert_same(&rows(engine.projection_state()), &expected(), table);
    }
}

#[tokio::test]
async fn a_new_form_that_fails_changes_nothing() {
    let dir = old("stopped");
    drop(open(dir.path()).await);
    go_back_to_layout_1(dir.path());
    let database = store::path_in(dir.path());
    // The last of the new tables has its name taken.
    rusqlite::Connection::open(&database).unwrap().execute_batch("CREATE TABLE deleted_messages (id TEXT)").unwrap();
    let content = crate::inspect::fingerprint(&database).unwrap();
    WabiDbEngine::open(config(dir.path())).await.unwrap_err();
    assert_eq!(crate::inspect::fingerprint(&database).unwrap(), content);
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
    let [(_, the_whole_log, newest), (_, perhaps_not, later)] = WAYS;
    let shapes: [(&str, Change, u64); 4] = [
        ("stopped", the_whole_log, newest),
        ("cut_off", the_whole_log, newest),
        ("cut_off", perhaps_not, later),
        ("stopped", without_a_log, newest),
    ];
    for (folder, change, newest) in shapes {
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
            let what = format!("{folder}, up to {newest}, {}", disk.moment(cut));
            let some_are_away = !folder::in_the_way(left.path()).is_empty();
            assert!(!some_are_away || folder::note(left.path()).is_some(), "{what}: nobody knows what these are");
            let engine = match WabiDbEngine::open(config(left.path())).await {
                Ok(engine) => engine,
                Err(error) => panic!("{what}: {error}"),
            };
            assert_same(&rows(engine.projection_state()), &expected, &what);
            assert_eq!(send(&engine, "the next one").await.unwrap(), newest + 1, "{what}");
            assert!(!left.path().join("streams").exists() && !left.path().join("global").exists(), "{what}");
            let kept = kept(left.path());
            assert!(older_files.iter().all(|(path, bytes)| kept.get(path) == Some(bytes)), "{what}: {:?}", kept.keys());
            drop(engine);
            let engine = Arc::new(open(left.path()).await);
            assert_eq!(engine.applied_commit_seq(), newest + 1, "{what}");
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
    for (folder, (way, prepare, _)) in FOLDERS.into_iter().flat_map(|folder| WAYS.map(|way| (folder, way))) {
        let dir = old(folder);
        prepare(dir.path());
        let folder = format!("{folder}, {way}");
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
        assert_same(&rows(&database.readers), &expected(), &folder);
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
        let kept = format!("wabi.sqlite3-wal-{}", folder::note(dir.path()).unwrap());
        assert!(std::fs::read(dir.path().join(KEPT).join(kept)).unwrap() == log, "{folder}: it is kept");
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
    let page: i64 = sqlite_file(&database)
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

/// Nothing is wrong with the file, but a page of the wiki in it cannot be read. A later
/// version may read it, there or here.
#[tokio::test]
async fn the_older_files_stay_when_a_row_cannot_be_read() {
    const NONSENSE: &str = "UPDATE wiki_pages SET v = x'00' WHERE rowid = (SELECT min(rowid) FROM wiki_pages)";
    let dir = old("stopped");
    drop(open(dir.path()).await);
    let sql = sqlite_file(&store::path_in(dir.path()));
    assert_eq!(sql.execute(NONSENSE, []).unwrap(), 1);
    drop(sql);
    let engine = Arc::new(open(dir.path()).await);
    let said = why(forget(&engine).await.unwrap());
    assert!(said.contains("1 row(s) of the database cannot be read, the first ones in wiki_pages"), "{said}");
    assert!(engine.is_healthy());
    assert_eq!(kept(dir.path()), files(&fixture("before_sqlite/stopped")));

    // It was so before the move already. The log has the page; without it the row stays as it is.
    for (log_is_whole, unreadable) in [(true, 0), (false, 1)] {
        let dir = old("stopped");
        change_snapshot(dir.path(), |json| rows_of(json, "wiki_pages")[0]["value"] = "00".into());
        if !log_is_whole {
            std::fs::remove_file(index(dir.path(), 0)).unwrap();
        }
        let engine = Arc::new(open(dir.path()).await);
        assert_eq!(crate::inspect::unreadable(dir.path()).unwrap().len(), unreadable);
        let told = why(forget(&engine).await.unwrap());
        assert_eq!(told.contains(&not_used(1, "wiki_pages")), log_is_whole, "{told}");
    }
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
    let cases: [Case; 33] = [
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
            |folder| {
                lose_the_beginning(folder);
                note_as_lost(folder, 45);
            },
            "the changes up to 45 are missing",
            NO_OTHER_COPY,
        ),
        // So few that it could have been a power cut, but the older version knew better.
        (
            "cut_off",
            "what the log had lost is still not there",
            |folder| {
                without_saved_tables(folder);
                cut(&index(folder, 0), 30);
                forget_count(&index(folder, 0));
                note_as_lost(folder, 45);
            },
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
                lose_the_beginning(folder);
            },
            "nobody owns this server in what is there",
            "If this server never got as far as a first member, delete storage-manifest.json, projections, streams, \
             global there and start again",
        ),
        (
            "stopped",
            "nobody owns the server, and the saved tables say something else than the log",
            |folder| {
                take_out(&index(folder, 0), 10);
                change_snapshot(folder, |json| rows_of(json, "server_meta").clear());
                change_account(folder, 8, |user| user.username = "an earlier name".into());
            },
            "nobody owns this server in what is there",
            "If this server never got as far as a first member",
        ),
        (
            "stopped",
            "nobody owns the server, and the log and the saved tables agree on it",
            |folder| {
                take_out(&index(folder, 0), 10);
                change_snapshot(folder, |json| rows_of(json, "server_meta").clear());
            },
            "nobody owns this server in what is there",
            "If only guests have ever been on it, or the very first sign-up broke off, start the older version once more, \
             sign up there",
        ),
        // Two copies of a folder went on by themselves, and somebody put their files together.
        (
            "stopped",
            "two changes have the same number",
            |folder| {
                add_change(folder, 64, &[("channels", "channel_deleted", br#"{"channel_id":"ch_2"}"#)]);
                add_message(folder, 64);
            },
            "(change 64 is in it twice, and not the same)",
            NO_OTHER_COPY,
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
            "mutes from a version that did not know them, and perhaps not the whole log",
            |folder| {
                forget_the_mutes(folder);
                lack_perhaps_some(folder);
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
    let sql = sqlite_file(&store::path_in(dir.path()));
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
            && layout_1::decode(&event.payload).is_ok_and(|message| message.message_id == "m-last")
    });
    let list = format!(r#"{{"version": 1, "commit_seqs": [{}]}}"#, last[0]);
    std::fs::write(dir.path().join("global/quarantine.json"), &list).unwrap();
    let engine = open(dir.path()).await;
    let mut wanted = expected();
    wanted.retain(|row| !row.contains(&hex::encode("m-last")));
    assert_eq!(wanted.len(), expected().len() - 1);
    assert_same(&rows(engine.projection_state()), &wanted, "without m-last");

    // It was in the saved tables by then, so the older version went on with it.
    let dir = old("stopped");
    std::fs::write(dir.path().join("global/quarantine.json"), &list).unwrap();
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "with m-last");
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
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

    // The older version knew of changes that its log had lost.
    let dir = old("stopped");
    std::fs::write(dir.path().join("global/incomplete-log.json"), r#"{"incomplete_below": 500}"#).unwrap();
    let refused = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
    assert!(refused.contains("the changes up to 500 are missing in the log"), "{refused}");
    assert_eq!(send(&open_with_less(dir.path()).await.unwrap(), "the next one").await.unwrap(), 501);
    // And the operator had told it to leave one out.
    let dir = old("stopped");
    std::fs::write(dir.path().join("global/quarantine.json"), r#"{"version": 1, "commit_seqs": [600]}"#).unwrap();
    assert_eq!(send(&open(dir.path()).await, "the next one").await.unwrap(), 601);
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
    assert!(told.contains("there is no change in global/commit-index/00000003.widx"), "{told}");
}

/// The older version made a file of the index at its first write after a start, when the events
/// were on the disk. Nobody got an answer to those when the power went before the entries were.
/// And the numbers of changes that failed are missing too, however many they are.
#[tokio::test]
async fn files_of_the_index_that_a_power_cut_left_empty_are_no_loss() {
    /// The saved tables end with change 63, and so does the third file of the index. Then come
    /// so many files that end behind their head, each with one change, up to the change `last`.
    fn interrupted(files: u32, last: u64) -> tempfile::TempDir {
        let dir = old("stopped");
        for file in 4..4 + files {
            add_message(dir.path(), last + 1 - u64::from(4 + files - file));
            cut(&index(dir.path(), file), 0);
        }
        add_message(dir.path(), last + 1);
        assert!(index(dir.path(), 4 + files).is_file());
        dir
    }
    /// The same with one such file.
    fn twice_interrupted(changes: u32) -> tempfile::TempDir {
        let dir = interrupted(changes, WRITTEN + u64::from(changes));
        (5..4 + changes).for_each(|file| std::fs::remove_file(index(dir.path(), file)).unwrap());
        std::fs::rename(index(dir.path(), 4 + changes), index(dir.path(), 5)).unwrap();
        dir
    }
    let and_no_later_change = twice_interrupted(40);
    std::fs::remove_file(index(and_no_later_change.path(), 5)).unwrap();
    let cases = [
        // One start, and a disk that was full at forty of them.
        (interrupted(1, 103), 104, "does not name 1 change(s) from 103 to 103"),
        (interrupted(40, 103), 104, "does not name 40 change(s) from 64 to 103"),
        // The power went behind change 63, and once more at the next start, before its file had
        // an entry. Each time up to 32 changes were under way.
        (twice_interrupted(40), 104, "does not name 40 change(s) from 64 to 103"),
        (twice_interrupted(64), 128, "does not name 64 change(s) from 64 to 127"),
        (and_no_later_change, WRITTEN, "does not name 41 change(s) from 64 to 104"),
    ];
    for (dir, newest, says) in cases {
        // The older version ran on, and saved its tables again. Then nothing is wrong any more.
        let ran_on = (newest > WRITTEN).then(|| tempfile::tempdir().unwrap());
        if let Some(ran_on) = &ran_on {
            copy(dir.path(), ran_on.path());
            save_what_the_log_says(ran_on.path()).await;
        }
        for (dir, is_settled) in std::iter::once((&dir, false)).chain(ran_on.iter().map(|dir| (dir, true))) {
            let engine = Arc::new(open(dir.path()).await);
            let state = engine.projection_state();
            let is_there = |id: u64| MessagesProjection::get_message(state, "ch_general", &format!("number {id}")).unwrap().is_some();
            assert!(is_there(newest) || newest == WRITTEN, "{says}");
            assert!((WRITTEN + 1..=130).all(|id| id == newest || !is_there(id)), "{says}");
            assert!(!engine.must_sign_everybody_out().unwrap(), "{says}");
            match forget(&engine).await.unwrap() {
                OlderFiles::Deleted => assert!(is_settled, "{says}"),
                said => {
                    let told = why(said);
                    assert!(told.contains(says) && !told.contains("So changes are missing") && !is_settled, "{told}");
                }
            }
        }
    }
    // More changes than two power cuts can have stopped.
    let dir = twice_interrupted(65);
    let refused = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
    assert!(refused.contains("does not name 65 change(s) from 64 to 128"), "{refused}");
    save_what_the_log_says(dir.path()).await;
    let engine = Arc::new(open(dir.path()).await);
    assert!(engine.must_sign_everybody_out().unwrap());
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains("change 64 (message_created) is in the log (streams), but neither in its index nor"), "{told}");

    // The file is empty, and so is the place where its events should be: a copy broke off. That
    // is told for good, whatever the saved tables have.
    let broke_off = |next: u64| {
        let dir = old("stopped");
        std::fs::write(index(dir.path(), 4), "").unwrap();
        add_message(dir.path(), next);
        dir
    };
    let refused = WabiDbEngine::open(config(broke_off(104).path())).await.unwrap_err().to_string();
    assert!(refused.contains("does not name 40 change(s) from 64 to 103"), "{refused}");
    let dir = broke_off(70);
    save_what_the_log_says(dir.path()).await;
    let told = why(forget(&Arc::new(open(dir.path()).await)).await.unwrap());
    assert!(told.contains("does not name 6 change(s) from 64 to 69"), "{told}");
    // But not when the next file goes on with the next number.
    no_fault_in(broke_off(64).path(), 64).await;
}

/// The change 62 failed, which is in no table. Most of them failed before they wrote anything:
/// the server refused them.
fn let_one_fail(folder: &Path, before_it_wrote_anything: bool) {
    take_out(&index(folder, 3), 11);
    if before_it_wrote_anything {
        lose_events(folder, 62);
    }
}

/// A change that failed before it was saved can have left events. Its number is missing in the
/// middle of a file, and nothing is wrong: the saved tables are newer, and do not have it.
#[tokio::test]
async fn a_change_that_failed_is_no_reason_for_doubt() {
    for (folder, before_it_wrote_anything) in [("stopped", false), ("stopped", true), ("cut_off", true)] {
        let dir = old(folder);
        let_one_fail(dir.path(), before_it_wrote_anything);
        let engine = no_fault_in(dir.path(), WRITTEN).await;
        assert_same(&rows(engine.projection_state()), &expected(), "without it");
    }
}

/// When it is newer than the saved tables, nobody can tell it from one that the index has lost. It
/// does not come over, and somebody has to look: here a room that it deleted is there again.
#[tokio::test]
async fn a_change_without_a_name_after_the_saved_tables_is_told() {
    for (seq, entry, room_is_back) in [(61, 10, true), (62, 11, false)] {
        let dir = old("cut_off");
        take_out(&index(dir.path(), 3), entry);
        let engine = Arc::new(open(dir.path()).await);
        let room = channels::ChannelProjection::stored_record(engine.projection_state(), "ch_old").unwrap();
        assert_eq!(room.is_some(), room_is_back, "without change {seq}");
        assert!(!engine.must_sign_everybody_out().unwrap(), "{seq}");
        let told = why(forget(&engine).await.unwrap());
        assert!(told.contains(&format!("does not name 1 change(s) from {seq} to {seq}")), "{told}");
        assert!(told.contains("something is there again that was deleted"), "{told}");
    }
}

/// A file of the index that is there a second time, under the next number, says nothing else.
#[tokio::test]
async fn a_change_that_is_named_twice_is_no_fault() {
    let dir = old("stopped");
    add_message(dir.path(), 64);
    std::fs::copy(index(dir.path(), 4), index(dir.path(), 5)).unwrap();
    let engine = no_fault_in(dir.path(), 64).await;
    let there = MessagesProjection::get_message(engine.projection_state(), "ch_general", "number 64").unwrap();
    assert!(there.is_some());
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

/// A power cut leaves the saved rooms newer than the other tables. A room that was made and
/// deleted in between is in none of them, and that is no reason to refuse the folder.
#[tokio::test]
async fn a_room_made_and_deleted_shortly_before_a_power_cut_is_no_fault() {
    let (made, gone) = (WRITTEN + 1, WRITTEN + 2);
    let room = format!("ch_{made:x}");
    let bytes = |value: serde_json::Value| serde_json::to_vec(&value).unwrap();
    let channel = bytes(serde_json::json!({
        "channel_id": "", "name": "for a moment", "channel_kind": "Text", "owner_user_id": 7,
        "created_at_micros": 1, "is_active": true,
    }));
    let place = bytes(serde_json::json!({ "schemaVersion": 1, "ownerNodeId": "site-a", "replicaNodeIds": [] }));
    let deleted = bytes(serde_json::json!({ "channel_id": room }));
    let what_happened = |folder: &Path| {
        let placed = (room_placement::INIT_STREAM, room_placement::INIT_EVENT, &*place);
        add_change(folder, made, &[("channels", "channel_created", &channel), placed]);
        add_change(folder, gone, &[("channels", "channel_deleted", &deleted)]);
    };
    // Everything from the log, and with saved rooms that are newer than the other tables.
    let (log_alone, newer_rooms) = (old("cut_off"), old("cut_off"));
    without_saved_tables(log_alone.path());
    remove_model(newer_rooms.path());
    std::fs::copy(fixture("before_sqlite/stopped").join(MODEL), newer_rooms.path().join(MODEL)).unwrap();
    change_model(newer_rooms.path(), &format!("UPDATE applied_commit_seq SET seq = {gone}"));
    for (what, folder) in [("the log alone", log_alone), ("newer rooms", newer_rooms)] {
        what_happened(folder.path());
        for may_lack_one in [false, true] {
            let (dir, mut newest) = (tempfile::tempdir().unwrap(), gone);
            copy(folder.path(), dir.path());
            if may_lack_one {
                skip_a_number(dir.path(), gone);
                newest += 2;
            }
            let what = format!("{what}, up to {newest}");
            let engine = match WabiDbEngine::open(config(dir.path())).await {
                Ok(engine) => Arc::new(engine),
                Err(error) => panic!("{what}: {error}"),
            };
            let mut found = rows(engine.projection_state());
            let stood = format!("{} {} ", room_placement::INDEX, hex::encode(&room));
            assert!(found.iter().any(|row| row.starts_with(&stood)), "{what}: the older version keeps this row too");
            found.retain(|row| !row.starts_with(&stood));
            assert_same(&found, &expected(), &what);
            assert_eq!(engine.applied_commit_seq(), newest, "{what}");
            assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted, "{what}");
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

/// The number in a saved file can be wrong. Then everything comes from the log. When that has
/// every change, what the saved tables lack is not worth a word, only what they say differently.
/// When nobody can be sure of the log, the operator is told what was missing.
#[tokio::test]
async fn saved_tables_without_what_they_say_are_not_used() {
    /// What is told when the log has every change.
    enum Told {
        Nothing,
        /// A row of this table says something else.
        NotUsed(&'static str),
        /// It does not have all of them here.
        Missing,
    }
    use Told::*;
    let cases: [(&str, &str, Change, &str, Told); 18] = [
        (
            "cut_off",
            "a message is missing",
            |folder| {
                let there = "WHERE message_id = 'm-edited'";
                change_model(folder, &format!("DELETE FROM messages {there}; DELETE FROM message_versions {there}"));
            },
            "change 14 (message_created)",
            Nothing,
        ),
        (
            "cut_off",
            "a message that was deleted is there again",
            |folder| as_it_was_written(folder, "m-deleted"),
            "change 38 (message_deleted)",
            NotUsed("messages"),
        ),
        (
            "cut_off",
            "the two rows of a message do not say the same",
            |folder| {
                let other = "SELECT record FROM messages WHERE message_id = 'm-deleted'";
                change_model(folder, &format!("UPDATE messages SET record = ({other}) WHERE message_id = 'm-edited'"));
            },
            "change 14 (message_created)",
            NotUsed("messages"),
        ),
        (
            "stopped",
            "a message from before everything in its room was deleted is there again",
            |folder| as_it_was_written(folder, "m-cleared-1"),
            "change 53 (channel_messages_cleared)",
            NotUsed("messages"),
        ),
        (
            "cut_off",
            "a room is missing",
            |folder| change_model(folder, "DELETE FROM channels WHERE key = CAST('ch_2' AS BLOB)"),
            "change 2 (channel_created)",
            Nothing,
        ),
        (
            "cut_off",
            "a room is missing, and the other tables are",
            |folder| {
                std::fs::remove_file(folder.join(SNAPSHOT)).unwrap();
                change_model(folder, "DELETE FROM channels WHERE key = CAST('ch_2' AS BLOB)");
            },
            "change 2 (channel_created)",
            Nothing,
        ),
        (
            "cut_off",
            "somebody who left a room is in it",
            |folder| {
                let eleven = "x'0b00000000000000' WHERE key = CAST('ch_general' AS BLOB)";
                change_model(folder, &format!("UPDATE channel_membership_versions SET record = {eleven}"));
            },
            "change 51 (channel_member_removed)",
            Nothing,
        ),
        (
            "cut_off",
            "nothing says which change the list of a room is from",
            |folder| change_model(folder, "DELETE FROM channel_membership_versions WHERE key = CAST('ch_general' AS BLOB)"),
            "change 11 (channel_members_changed)",
            Nothing,
        ),
        ("stopped", "an account is missing", lose_the_account, "change 8 (user_registered)", Nothing),
        // What the power cut stopped can be read, and is no reason why it is missing.
        (
            "stopped",
            "an account is missing, and later the power went",
            |folder| {
                lose_the_account(folder);
                the_power_went(folder);
            },
            "change 8 (user_registered)",
            Missing,
        ),
        (
            "stopped",
            "an account has an earlier password",
            |folder| {
                let mut now = String::new();
                change_account(folder, 8, |user| now = std::mem::replace(&mut user.password_hash, "earlier".into()));
                for (seq, password) in [(64, "earlier"), (65, &*now)] {
                    add_change(folder, seq, &[("user:8", "user_updated", &new_password(8, password))]);
                }
                saved_with(folder, 65);
            },
            "change 65 (user_updated)",
            NotUsed("users"),
        ),
        ("stopped", "an account that was deleted is there again", bring_back_the_account, "change 52 (user_deleted)", Nothing),
        ("stopped", "a room that was deleted is there again", bring_back_the_room, "change 61 (channel_deleted)", Nothing),
        (
            "stopped",
            "a room that was deleted is there again, and then its settings changed, which cannot make one",
            |folder| {
                bring_back_the_room(folder);
                add_change(folder, 64, &[("channels", "channel_updated", br#"{"channel_id":"ch_old","position":5}"#)]);
                saved_with(folder, 64);
            },
            "change 61 (channel_deleted)",
            Nothing,
        ),
        (
            "stopped",
            "an account that was deleted is there again, and later the power went",
            |folder| {
                bring_back_the_account(folder);
                the_power_went(folder);
            },
            "change 52 (user_deleted)",
            Missing,
        ),
        // The next person to sign up would own the server.
        (
            "stopped",
            "nobody owns the server",
            |folder| change_snapshot(folder, |json| rows_of(json, "server_meta").clear()),
            "change 10 (owner_claimed)",
            Nothing,
        ),
        // What a start left that got no further could have been a new owner, but never none.
        (
            "stopped",
            "nobody owns the server, and later the power went",
            |folder| {
                change_snapshot(folder, |json| rows_of(json, "server_meta").clear());
                add_message(folder, 64);
                cut(&index(folder, 4), 0);
                add_change(folder, 65, &[("tally.a", "tally.added", br#""a=1""#)]);
                saved_with(folder, 65);
            },
            "change 10 (owner_claimed)",
            Missing,
        ),
        (
            "stopped",
            "somebody else owns the server",
            |folder| {
                change_snapshot(folder, |json| {
                    rows_of(json, "server_meta")[0]["value"] = hex::encode(r#"{"owner_user_id":8}"#).into();
                });
            },
            "change 10 (owner_claimed)",
            NotUsed("server_meta"),
        ),
    ];
    for (folder, what, change, says, when_whole) in &cases {
        for perhaps_not_whole in [false, true] {
            let dir = old(folder);
            change(dir.path());
            if perhaps_not_whole {
                lack_perhaps_some(dir.path());
            }
            let engine = match WabiDbEngine::open(config(dir.path())).await {
                Ok(engine) => Arc::new(engine),
                Err(error) => panic!("{what}: {error}"),
            };
            assert_same(&rows(engine.projection_state()), &expected(), what);
            assert!(!engine.must_sign_everybody_out().unwrap(), "{what}");
            let said = forget(&engine).await.unwrap();
            match when_whole {
                Nothing if !perhaps_not_whole => assert_eq!(said, OlderFiles::Deleted, "{what}"),
                NotUsed(table) if !perhaps_not_whole => {
                    let told = why(said);
                    assert!(told.contains(&not_used(1, table)), "{what}: {told}");
                }
                _ => {
                    let told = why(said);
                    assert!(told.contains(&format!("{says} is not in the saved tables")), "{what}: {told}");
                    assert!(told.contains("Everything came from the log"), "{what}: {told}");
                }
            }
        }
    }
}

/// A file of the index was gone, and the older version went on without it. Then somebody put it
/// back. What had come after the tables were saved and was in that file is not in them, and they
/// say nothing about it. The log has all of it.
#[tokio::test]
async fn what_the_older_version_left_out_for_a_while_comes_from_the_log() {
    let (dir, before) = (old("stopped"), old("cut_off"));
    note_as_lost(dir.path(), 36);
    let mut reactions = Vec::new();
    change_snapshot(before.path(), |json| reactions.clone_from(rows_of(json, "reactions")));
    change_snapshot(dir.path(), |json| {
        for lost in ["user_badges", "rbac_roles", "wiki_pages"] {
            rows_of(json, lost).pop().unwrap();
        }
        // The same in other bytes, and the way to an album that is not there.
        rows_of(json, "server_meta")[0]["value"] = hex::encode(r#"{ "owner_user_id": 7 }"#).into();
        let gone = serde_json::json!({ "key": hex::encode("alb_gone"), "value": "00" });
        rows_of(json, "album_by_id").push(gone);
        // Taken back by change 39, and by the deletion of an account.
        *rows_of(json, "reactions") = reactions;
        let mut layout = rows_of(json, "user_layouts")[0].clone();
        layout["key"] = hex::encode(crate::projections::layouts::encode_key(9)).into();
        rows_of(json, "user_layouts").push(layout);
    });
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "everything");
    assert!(!engine.must_sign_everybody_out().unwrap());
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);

    // One of the changes in the log cannot be read. So nobody can tell what the tables lack.
    let dir = old("stopped");
    note_as_lost(dir.path(), 36);
    damage(segment(dir.path(), "emotes"));
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "the saved tables");
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains("ran for a while without a part of its log") && told.contains("change 4"), "{told}");
}

/// The same happened to what an account, a room or a message says now. That is told, because
/// nothing else shows that there were two answers.
#[tokio::test]
async fn saved_rows_that_say_something_else_are_told() {
    let cases: [(&str, Change, u64, &str); 4] = [
        (
            "earlier names of two accounts",
            |folder| [7, 8].iter().for_each(|id| change_account(folder, *id, |user| user.username = "before".into())),
            2,
            "users",
        ),
        (
            "what a page said before",
            |folder| change_snapshot(folder, |json| {
                let pages = rows_of(json, "wiki_pages");
                let other = pages[1]["value"].clone();
                pages[0]["value"] = other;
            }),
            1,
            "wiki_pages",
        ),
        (
            "the settings that a room had",
            |folder| change_model(
                folder,
                "UPDATE channels SET record = CAST(replace(CAST(record AS TEXT), 'lobby', 'general') AS BLOB)",
            ),
            1,
            "channels",
        ),
        (
            "what a message said before",
            |folder| as_it_was_written(folder, "m-edited"),
            1,
            "messages",
        ),
    ];
    for (what, change, rows_told, table) in cases {
        let dir = old("stopped");
        change(dir.path());
        let engine = Arc::new(open(dir.path()).await);
        assert_same(&rows(engine.projection_state()), &expected(), what);
        assert!(!engine.must_sign_everybody_out().unwrap(), "{what}");
        let told = why(forget(&engine).await.unwrap());
        assert!(told.contains(&not_used(rows_told, table)), "{what}: {told}");
    }
}

/// The log seems to have every change, and the saved tables have something that none of them
/// made. So it is not the whole log, and they are used, with a word.
#[tokio::test]
async fn what_only_the_saved_tables_have_stays() {
    // How many rows there are then which the fixture does not have. No later change of `cut_off`
    // touches them.
    let cases: [(&str, Change, &str, usize); 6] = [
        ("who owns the server", |folder| take_out(&index(folder, 0), 10), "server_meta", 0),
        (
            "a page",
            |folder| change_snapshot(folder, |json| {
                let mut page = rows_of(json, "wiki_pages")[0].clone();
                page["key"] = hex::encode("one more").into();
                rows_of(json, "wiki_pages").push(page);
            }),
            "wiki_pages",
            1,
        ),
        (
            "a room",
            |folder| change_model(
                folder,
                "INSERT INTO channels SELECT CAST('ch_more' AS BLOB), record FROM channels WHERE key = CAST('ch_2' AS BLOB)",
            ),
            "channels",
            1,
        ),
        (
            "a member",
            |folder| change_model(
                folder,
                "INSERT INTO channel_members SELECT CAST('ch_more' AS BLOB), user_id, record FROM channel_members \
                 WHERE user_id = 7 LIMIT 1",
            ),
            "channel_members",
            1,
        ),
        (
            "a message",
            |folder| {
                let model = sqlite_file(&folder.join(MODEL));
                let record = "SELECT record FROM messages WHERE message_id = 'm-edited'";
                let record: Vec<u8> = model.query_row(record, [], |row| row.get(0)).unwrap();
                let record = OldMessage { message_id: "m-more".into(), ..layout_1::decode(&record).unwrap() };
                for (table, author) in [("messages", "author_user_id, "), ("message_versions", "")] {
                    let more = format!(
                        "INSERT INTO {table} (key, channel_id, message_id, {author}record) \
                         SELECT CAST(key || x'00' AS BLOB), channel_id, 'm-more', {author}?1 FROM {table} \
                         WHERE message_id = 'm-edited'"
                    );
                    assert_eq!(model.execute(&more, [layout_1::encode(&record)]).unwrap(), 1, "{table}");
                }
            },
            "messages",
            1,
        ),
        (
            "a later list of members",
            |folder| change_model(
                folder,
                "UPDATE channel_membership_versions SET record = x'ff00000000000000' WHERE key = CAST('ch_group' AS BLOB)",
            ),
            "channel_membership_versions",
            1,
        ),
    ];
    for folder in FOLDERS {
        for (what, change, table, more) in cases {
            let dir = old(folder);
            change(dir.path());
            let engine = match WabiDbEngine::open(config(dir.path())).await {
                Ok(engine) => Arc::new(engine),
                Err(error) => panic!("{folder}, {what}: {error}"),
            };
            let found = rows(engine.projection_state());
            let added: Vec<_> = found.difference(&expected()).cloned().collect();
            assert_eq!(added.len(), more, "{folder}, {what}: {added:?}");
            assert!(more == 0 || added.iter().any(|row| row.starts_with(table)), "{folder}, {what}: {added:?}");
            assert!(!engine.must_sign_everybody_out().unwrap(), "{folder}, {what}");
            let told = why(forget(&engine).await.unwrap());
            let says = format!("1 row(s) of the saved tables (projections) are not from any change in the log, the first in {table}");
            assert!(told.contains(&says), "{folder}, {what}: {told}");
        }
    }
}

/// A version that did not know mutes yet kept only that there had been one. The log has it.
#[tokio::test]
async fn mutes_that_an_older_version_did_not_know_come_from_the_log() {
    for one_failed in [false, true] {
        let dir = old("stopped");
        forget_the_mutes(dir.path());
        if one_failed {
            let_one_fail(dir.path(), true);
        }
        let engine = Arc::new(open(dir.path()).await);
        assert_same(&rows(engine.projection_state()), &expected(), "with who is deafened");
        assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
    }
}

/// A server that nobody started for a while can have a change of every kind in its log that a
/// version with a log could write. `event_types.txt` has all of them, so none may go from here.
#[test]
fn every_kind_of_change_is_still_known() {
    let handlers = crate::engine::handlers::all(&[]).unwrap();
    let kinds = std::fs::read_to_string(fixture("before_sqlite/event_types.txt")).unwrap();
    assert!(kinds.lines().count() > 90);
    let unknown: Vec<_> = kinds.lines().filter(|kind| handlers.get(kind).is_none()).collect();
    assert!(unknown.is_empty(), "the move would leave out what these changes did: {unknown:?}");
}

/// Somebody deleted an account, and something that was still under way wrote to it. Then it is
/// there again, without its password.
#[tokio::test]
async fn an_account_that_came_back_without_a_password_is_no_fault() {
    let dir = old("stopped");
    let deleted = crate::projections::user_deletion::encode_payload(&crate::domain::UserDeleted { user_id: 8 });
    add_change(dir.path(), 64, &[("users", "user_deleted", &deleted)]);
    let late = crate::tests::golden_records::user();
    let late = users::encode_record(&users::UserRecord { user_id: 8, password_hash: String::new(), ..late });
    add_change(dir.path(), 65, &[("user:8", "user_updated", &late)]);
    saved_with(dir.path(), 65);
    let (from_before, mut password) = (tempfile::tempdir().unwrap(), String::new());
    change_account(dir.path(), 8, |user| password.clone_from(&user.password_hash));
    change_snapshot(dir.path(), |json| rows_of(json, "users")[1]["value"] = hex::encode(&late).into());
    copy(dir.path(), from_before.path());
    no_fault_in(dir.path(), 65).await;

    // With the password that it had, it is the account from before.
    change_account(from_before.path(), 8, |user| user.password_hash = password);
    for (way, prepare, says) in [
        ("the whole log", (|_| {}) as Change, &*not_used(1, "users")),
        ("perhaps not the whole log", |folder| skip_a_number(folder, 65), "change 64 (user_deleted) is not in the saved tables"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        copy(from_before.path(), dir.path());
        prepare(dir.path());
        let engine = Arc::new(open(dir.path()).await);
        let account = engine.projection_state().get("users", &users::encode_key(8)).unwrap().unwrap();
        assert_eq!(users::decode_record(&account).unwrap().password_hash, "", "{way}");
        let told = why(forget(&engine).await.unwrap());
        assert!(told.contains(says), "{way}: {told}");
    }
}

/// Somebody else owned the server by then. Whoever gets in with a code of their own owns it
/// again, and no other change says so.
#[tokio::test]
async fn an_owner_who_came_back_with_a_code_is_no_fault() {
    let (dir, digest) = (old("stopped"), "ab".repeat(32));
    begin_the_codes(dir.path(), 64);
    let code = recovery(serde_json::json!({ "operation": "issue", "digest": digest, "userId": 7 }));
    add_change(dir.path(), 65, &[(recovery_codes::STREAM, recovery_codes::EVENT, &code)]);
    add_change(dir.path(), 66, &[("server_meta", "owner_claimed", br#"{"owner_user_id":8}"#)]);
    let back = recovery(serde_json::json!({ "operation": "recover", "digest": digest, "userId": 7, "epoch": 5 }));
    let with_a_code = [("user:7", "user_updated", &*new_password(7, "new")), (recovery_codes::STREAM, recovery_codes::EVENT, &*back)];
    add_change(dir.path(), 67, &with_a_code);
    save_what_the_log_says(dir.path()).await;
    change_snapshot(dir.path(), |json| {
        assert_eq!(rows_of(json, "server_meta")[0]["value"], hex::encode(r#"{"owner_user_id":7}"#), "from the log alone");
    });
    let engine = no_fault_in(dir.path(), 67).await;
    assert_eq!(owner::OwnerProjection::get_owner(engine.projection_state()).unwrap(), Some(7));
}

/// Guests could use a server before anybody had signed up, and every server had an account of its
/// own then. Whoever signs up first owns it. So when somebody has, and nobody owns it, a change
/// that is not there can be the reason.
#[tokio::test]
async fn a_server_that_nobody_ever_owned_comes_over() {
    const NOBODY: &str = "nobody owns this server in what is there";
    let account = |username: &str, password_hash: &str| {
        let (username, password_hash) = (username.to_owned(), password_hash.to_owned());
        let user = users::UserRecord { username, handle: None, password_hash, ..crate::tests::golden_records::user() };
        ("users", "user_registered", users::encode_record(&user))
    };
    let (guest, person) = (account("a guest", ""), account("a person", "hashed"));
    let owner = ("server_meta", "owner_claimed", br#"{"owner_user_id":77}"#.to_vec());
    let nothing: Change = |_| {};
    let one_was_refused: Change = |folder| {
        add_message(folder, 5);
        in_one_file(folder, 0..=3);
    };
    let nobody_knows_one: Change = |folder| skip_a_number(folder, 3);
    // Who is there beside the account of the server, what is missing in the log, and why it does
    // not come over.
    let cases = [
        (&guest, nothing, None),
        (&guest, one_was_refused, None),
        (&guest, nobody_knows_one, None),
        (&guest, lack_perhaps_some, Some(NOBODY)),
        (&person, nothing, None),
        (&person, one_was_refused, Some(NOBODY)),
        (&person, nobody_knows_one, Some(NOBODY)),
        (&owner, one_was_refused, Some("the account of the owner is not in what is there")),
    ];
    for (number, ((stream, event_type, payload), lacks, refused)) in cases.into_iter().enumerate() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("global/commit-index")).unwrap();
        let (_, _, bot) = account(users::SERVICE_BOT_NAME, "hashed");
        add_change(dir.path(), 1, &[("users", "user_registered", &bot)]);
        add_change(dir.path(), 2, &[(stream, event_type, payload)]);
        add_message(dir.path(), 3);
        lacks(dir.path());
        match (WabiDbEngine::open(config(dir.path())).await, refused) {
            (Ok(engine), None) => {
                let engine = Arc::new(engine);
                assert_eq!(owner::OwnerProjection::get_owner(engine.projection_state()).unwrap(), None);
                assert_eq!(engine.projection_state().index_len("users").unwrap(), 2, "case {number}");
                assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted, "case {number}");
            }
            (Err(error), Some(why)) => {
                let told = error.to_string();
                assert!(told.contains(why), "case {number}: {told}");
                assert!(told.contains("start the older version once more, sign up there"), "case {number}: {told}");
            }
            (Ok(_), Some(_)) => panic!("case {number} came over"),
            (Err(error), None) => panic!("case {number}: {error}"),
        }
    }
}

/// The index has lost an entry in the middle of a file. To the log that looks like a change that
/// failed, and the saved tables know better.
#[tokio::test]
async fn a_deletion_that_the_index_has_lost_stays_one() {
    const FROM_THE_LOG: &str = "row(s) from the log are not in the saved tables (projections), the first in channels";
    let dir = old("stopped");
    take_out(&index(dir.path(), 3), 10);
    let without_its_events = tempfile::tempdir().unwrap();
    copy(dir.path(), without_its_events.path());
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "the room of change 61 stays deleted");
    assert!(!engine.must_sign_everybody_out().unwrap());
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains(FROM_THE_LOG) && !told.contains("does not name every change"), "{told}");

    // Nothing shows that there was such a change. Most numbers that are missing there are from
    // changes that the older version refused, so the log is believed, and somebody has to look.
    lose_events(without_its_events.path(), 61);
    let engine = Arc::new(open(without_its_events.path()).await);
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains(&format!("{FROM_THE_LOG}, and the log does not name every change")), "{told}");
}

/// A change is missing between two files of the index, and nothing else shows it. The saved
/// tables have a password that no change set: so they are not old, and the log lacks that one.
#[tokio::test]
async fn a_password_that_the_log_has_lost_stays() {
    let dir = old("stopped");
    skip_a_number(dir.path(), WRITTEN);
    saved_with(dir.path(), WRITTEN + 2);
    change_account(dir.path(), 8, |user| user.password_hash = "new".into());
    let engine = Arc::new(open(dir.path()).await);
    let account = engine.projection_state().get("users", &users::encode_key(8)).unwrap().unwrap();
    assert_eq!(users::decode_record(&account).unwrap().password_hash, "new");
    assert!(!engine.must_sign_everybody_out().unwrap());
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains("1 row(s) of the saved tables (projections) say something else than the log, the first in users"), "{told}");
}

/// The older version had lost the newest files of its index, and went on with the same number
/// for the next one: nothing is missing in their names.
#[tokio::test]
async fn what_the_older_version_went_on_without_is_told() {
    // More changes than a power cut can hide, and none of them is in the tables.
    let dir = old("stopped");
    for seq in 64..=96 {
        add_message(dir.path(), seq);
    }
    (4..=36).for_each(|file| std::fs::remove_file(index(dir.path(), file)).unwrap());
    add_change(dir.path(), 97, &[("tally.a", "tally.added", br#""a=1""#)]);
    assert!(index(dir.path(), 4).is_file());
    saved_with(dir.path(), 97);
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "the tables as they were");
    assert!(engine.must_sign_everybody_out().unwrap());
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains("change 64 (message_created) is in the log (streams), but neither in its index nor"), "{told}");
    assert!(told.contains("does not name 33 change(s) from 64 to 96"), "{told}");

    // The tables have all of them.
    let dir = old("stopped");
    (1..=3).for_each(|file| std::fs::remove_file(index(dir.path(), file)).unwrap());
    add_change(dir.path(), 64, &[("tally.a", "tally.added", br#""a=1""#)]);
    saved_with(dir.path(), 64);
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "nothing is missing");
    assert!(!engine.must_sign_everybody_out().unwrap());
    assert_eq!(engine.older_files_stay(), None, "nobody has looked yet");
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains("are not from any change in the log") && !told.contains("is in the log (streams)"), "{told}");
    assert_eq!(engine.older_files_stay().as_ref(), Some(&told));
    std::fs::remove_dir_all(dir.path().join(KEPT)).unwrap();
    assert_eq!(engine.older_files_stay(), None, "somebody deleted them");
}

/// The index ends before the saved tables do, and the older version may have known it.
#[tokio::test]
async fn what_came_after_the_end_of_the_index_is_asked_for_too() {
    for knew_it in [true, false] {
        let old = |last: u64| {
            let dir = old("stopped");
            if knew_it {
                let record = format!(r#"{{"incomplete_below": {last}}}"#);
                std::fs::write(dir.path().join("global/incomplete-log.json"), record).unwrap();
            }
            dir
        };
        // The tables do not have them.
        let dir = old(97);
        add_change(dir.path(), 64, &[("user:8", "user_updated", &new_password(8, "new"))]);
        (65..=97).for_each(|seq| add_message(dir.path(), seq));
        (4..=37).for_each(|file| std::fs::remove_file(index(dir.path(), file)).unwrap());
        saved_with(dir.path(), 97);
        let engine = Arc::new(open(dir.path()).await);
        assert_same(&rows(engine.projection_state()), &expected(), "the tables as they were");
        assert!(engine.must_sign_everybody_out().unwrap());
        let told = why(forget(&engine).await.unwrap());
        assert!(told.contains("change 64 (user_updated) is in the log (streams), but neither in its index nor"), "{told}");
        assert_eq!(send(&engine, "the next one").await.unwrap(), 98);

        // They have everything.
        let dir = old(WRITTEN);
        std::fs::remove_file(index(dir.path(), 3)).unwrap();
        let engine = Arc::new(open(dir.path()).await);
        assert_same(&rows(engine.projection_state()), &expected(), "nothing is missing");
        assert!(!engine.must_sign_everybody_out().unwrap());
        let told = why(forget(&engine).await.unwrap());
        assert!(told.contains("does not name 12 change(s) from 52 to 63") && !told.contains("(streams)"), "{told}");
    }
}

/// The same for what is no message: a password, an account, a room, and an order to empty one.
#[tokio::test]
async fn everything_that_can_be_asked_is_told_when_it_was_lost() {
    type Written<'a> = (&'a str, &'a str, Vec<u8>);
    let bytes = |value: serde_json::Value| serde_json::to_vec(&value).unwrap();
    let account = |user_id, password_hash: String| {
        let user = crate::tests::golden_records::user();
        users::encode_record(&users::UserRecord { user_id, password_hash, ..user })
    };
    let (new_password, same_password) = (account(8, "new".into()), crate::tests::golden_records::user().password_hash);
    let gone = crate::projections::user_deletion::encode_payload(&crate::domain::UserDeleted { user_id: 64 });
    let room = serde_json::json!({
        "channel_id": "", "name": "lost", "channel_kind": "Text", "owner_user_id": 7, "created_at_micros": 1, "is_active": true,
    });
    let emptied = serde_json::json!({ "channelId": "ch_general", "clearedAtMicros": 1 });
    // What is lost, and a later change which makes it right that the tables do not have it.
    let cases: [(Written, Option<Written>); 4] = [
        (("user:8", "user_updated", new_password), Some(("user:8", "user_updated", account(8, same_password)))),
        (("users", "user_registered", account(0, "new".into())), Some(("users", "user_deleted", gone))),
        (
            ("channels", "channel_created", bytes(room)),
            Some(("channels", "channel_deleted", bytes(serde_json::json!({ "channel_id": "ch_40" })))),
        ),
        (("ch_general", "channel_messages_cleared", bytes(emptied)), None),
    ];
    for (lost, later) in &cases {
        // How many changes without a name come after it, and which one is the later change. The
        // last 32 can be the ones of a power cut: those are no loss, but they can explain one. And
        // nobody is told about them when the saved tables are newer.
        for (more, place) in [(32, None), (0, None), (32, Some(96)), (32, Some(97))] {
            if place.is_some() && later.is_none() {
                continue;
            }
            let (what, dir, next) = (format!("{}, {more} more, {place:?}", lost.1), old("stopped"), 65 + more);
            for seq in 64..=next {
                if seq == next {
                    (4..=4 + more as u32).for_each(|file| std::fs::remove_file(index(dir.path(), file)).unwrap());
                }
                let change = if seq == 64 { Some(lost) } else { later.as_ref().filter(|_| place == Some(seq)) };
                match change {
                    Some((stream, event_type, payload)) => add_change(dir.path(), seq, &[(stream, event_type, payload)]),
                    None if seq == next => add_change(dir.path(), seq, &[("tally.a", "tally.added", br#""a=1""#)]),
                    None => add_message(dir.path(), seq),
                }
            }
            saved_with(dir.path(), next);
            let engine = Arc::new(open(dir.path()).await);
            assert_same(&rows(engine.projection_state()), &expected(), &what);
            let is_lost = more > 0 && place.is_none();
            assert_eq!(engine.must_sign_everybody_out().unwrap(), is_lost, "{what}");
            let said = forget(&engine).await.unwrap();
            if more == 0 {
                assert_eq!(said, OlderFiles::Deleted, "{what}");
                continue;
            }
            let told = why(said);
            let says = format!("change 64 ({}) is in the log (streams), but neither in its index nor", lost.1);
            assert_eq!(told.contains(&says), is_lost, "{what}: {told}");
            assert!(told.contains("does not name"), "{what}: {told}");
        }
    }
}

/// Where a file of the index is gone, all of its changes were confirmed, the last ones too.
/// So it is when the number behind them was given to a change that failed.
#[tokio::test]
async fn the_last_changes_of_a_lost_file_count_too() {
    let dir = old("stopped");
    let last = changes(dir.path(), |event| {
        event.event_type == "message_created"
            && layout_1::decode(&event.payload).is_ok_and(|message| message.message_id == "m-last")
    })[0];
    assert!(last > WRITTEN - 32);
    add_change(dir.path(), WRITTEN + 2, &[("tally.a", "tally.added", br#""a=1""#)]);
    (0..=3).for_each(|file| std::fs::remove_file(index(dir.path(), file)).unwrap());
    for table in ["messages", "message_versions"] {
        change_model(dir.path(), &format!("DELETE FROM {table} WHERE message_id = 'm-last'"));
    }
    saved_with(dir.path(), WRITTEN + 2);
    let engine = Arc::new(open(dir.path()).await);
    assert!(engine.must_sign_everybody_out().unwrap());
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains(&format!("change {last} (message_created) is in the log (streams), but neither")), "{told}");
}

/// The power went once, and the older version ran on for months. Nobody got an answer to what was
/// under way then, and the saved tables have everything since.
#[tokio::test]
async fn a_power_cut_from_long_ago_is_no_reason_for_doubt() {
    let dir = old("stopped");
    the_power_went(dir.path());
    let engine = no_fault_in(dir.path(), 65).await;
    assert_same(&rows(engine.projection_state()), &expected(), "without change 64");
    assert!(!engine.must_sign_everybody_out().unwrap());
}

/// A power cut left a change that nobody got an answer to. That is no loss, also when
/// everything has to come from the log.
#[tokio::test]
async fn a_change_that_was_never_confirmed_does_not_make_the_log_doubtful() {
    let dir = old("stopped");
    add_message(dir.path(), 64);
    std::fs::remove_file(index(dir.path(), 4)).unwrap();
    add_change(dir.path(), 65, &[("tally.a", "tally.added", br#""a=1""#)]);
    saved_with(dir.path(), 65);
    change_model(dir.path(), "DELETE FROM channels WHERE key = CAST('ch_2' AS BLOB)");
    change_model(dir.path(), "DELETE FROM messages WHERE message_id = 'm-edited'");
    change_model(dir.path(), "DELETE FROM message_versions WHERE message_id = 'm-edited'");
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "from the log");
    assert!(!engine.must_sign_everybody_out().unwrap());
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains("Everything came from the log") && !told.contains("So changes are missing"), "{told}");
}

/// The same when only a half of its event was written. So its number is no change that the log lacks.
#[tokio::test]
async fn an_event_that_was_cut_off_is_no_change_that_the_log_lacks() {
    let dir = old("stopped");
    the_power_went(dir.path());
    let events = dir.path().join("streams/other/ch_general/events/00000001.wseg");
    let bytes = std::fs::read(&events).unwrap();
    assert_eq!(records(&bytes).last().unwrap().0, 64);
    std::fs::write(&events, &bytes[..bytes.len() - 16]).unwrap();
    lose_message(dir.path(), "m-last");
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "from the log");
    assert!(!engine.must_sign_everybody_out().unwrap());
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains("change 54 (message_created) is not in the saved tables"), "{told}");
    assert!(told.contains("Everything came from the log") && !told.contains("change 64"), "{told}");
}

/// When the log does not have everything either, somebody has to decide. Then everything
/// comes from the side with more messages.
#[tokio::test]
async fn nobody_has_everything() {
    let messages = |engine: &WabiDbEngine| of_tables(&rows(engine.projection_state()), |table| table == "messages").len();
    let all = of_tables(&expected(), |table| table == "messages").len();
    // What is wrong, what the tables lack, what shows that the log does not have everything
    // either, and where everything comes from when somebody decides to go on.
    const THE_LOG: &str = "Everything came from the log, which has at least as many messages";
    const M_LAST: &str = "change 54 (message_created) is not in the saved tables";
    const NO_NAME: &str = "its index does not name all changes that they have, or may have";
    fn add_a_page(folder: &Path) {
        change_snapshot(folder, |json| {
            let mut page = rows_of(json, "wiki_pages")[0].clone();
            page["key"] = hex::encode("one more").into();
            rows_of(json, "wiki_pages").push(page);
        });
    }
    let cases: [(&str, Change, &str, &str, &str); 12] = [
        (
            "only the tables have a new password, and the index does not name it",
            |folder| {
                add_change(folder, 64, &[("user:8", "user_updated", &new_password(8, "new"))]);
                std::fs::remove_file(index(folder, 4)).unwrap();
                add_change(folder, 65, &[("tally.a", "tally.added", br#""a=1""#)]);
                saved_with(folder, 65);
                change_account(folder, 8, |user| user.password_hash = "new".into());
                lose_message(folder, "m-last");
            },
            M_LAST,
            NO_NAME,
            THE_LOG,
        ),
        (
            "only the tables have a new password, and nothing else shows it",
            |folder| {
                skip_a_number(folder, WRITTEN);
                saved_with(folder, WRITTEN + 2);
                change_account(folder, 8, |user| user.password_hash = "new".into());
                lose_message(folder, "m-last");
            },
            M_LAST,
            "no change in it set the password that the account 8 has in them",
            THE_LOG,
        ),
        (
            "nobody can tell what one of the changes was",
            |folder| {
                skip_a_number(folder, WRITTEN);
                saved_with(folder, WRITTEN + 2);
                lose_message(folder, "m-last");
            },
            M_LAST,
            "nothing in it says what change 64 was",
            THE_LOG,
        ),
        (
            "a room that was deleted is there again, and nobody can tell what one of the changes was",
            |folder| {
                bring_back_the_room(folder);
                skip_a_number(folder, WRITTEN);
                saved_with(folder, WRITTEN + 2);
            },
            "change 61 (channel_deleted) is not in the saved tables",
            "nothing in it says what change 64 was",
            THE_LOG,
        ),
        (
            "only the tables have a page",
            |folder| {
                add_a_page(folder);
                lose_message(folder, "m-last");
            },
            M_LAST,
            "1 row(s) of the saved tables (projections) are not from any change in the log, the first in wiki_pages",
            THE_LOG,
        ),
        (
            "only the tables have a page, and the log may lack a change after them",
            |folder| {
                add_a_page(folder);
                lose_message(folder, "m-last");
                skip_a_number(folder, WRITTEN);
            },
            M_LAST,
            "1 row(s) of the saved tables (projections) are not from any change in the log, the first in wiki_pages",
            THE_LOG,
        ),
        (
            "the index has lost the change that made an account",
            |folder| {
                take_out(&index(folder, 0), 8);
                lose_message(folder, "m-last");
            },
            M_LAST,
            NO_NAME,
            THE_LOG,
        ),
        (
            "the log has lost the change that made an account",
            |folder| {
                take_out(&index(folder, 0), 8);
                lose_events(folder, 8);
                lose_message(folder, "m-last");
            },
            M_LAST,
            "are not from any change in the log, the first in",
            THE_LOG,
        ),
        (
            "nobody can tell whether the tables have something else",
            |folder| {
                add_change(folder, 64, &[("ch_general", "reaction_added", b"{}")]);
                std::fs::remove_file(index(folder, 4)).unwrap();
                add_change(folder, 65, &[("tally.a", "tally.added", br#""a=1""#)]);
                saved_with(folder, 65);
                lose_message(folder, "m-last");
            },
            M_LAST,
            NO_NAME,
            THE_LOG,
        ),
        (
            "a file of the index is empty",
            |folder| {
                lose_message(folder, "m-edited");
                std::fs::write(index(folder, 1), "").unwrap();
            },
            "change 14 (message_created) is not in the saved tables",
            NO_NAME,
            THE_LOG,
        ),
        (
            "a file of the index is missing",
            |folder| {
                lose_message(folder, "m-edited");
                std::fs::remove_file(index(folder, 1)).unwrap();
            },
            "change 14 (message_created) is not in the saved tables",
            "00000001.widx is missing",
            THE_LOG,
        ),
        (
            "the log has lost its beginning, and a message that was deleted is there again",
            |folder| {
                as_it_was_written(folder, "m-cleared-1");
                std::fs::remove_file(index(folder, 0)).unwrap();
            },
            "change 53 (channel_messages_cleared) is not in the saved tables",
            "00000000.widx is missing",
            "They were used as they are, because they have more messages",
        ),
    ];
    for (what, change, says, log_lacks, came_from) in cases {
        let dir = old("stopped");
        change(dir.path());
        let before = files(dir.path());
        let refused = WabiDbEngine::open(config(dir.path())).await.expect_err(what).to_string();
        let (missed, also) = refused.split_once("The log does not have everything either: ").unwrap_or((&*refused, ""));
        assert!(missed.contains(says) && also.contains(log_lacks), "{what}: {refused}");
        assert!(refused.contains("Do not go back to the older version"), "{what}: {refused}");
        assert_eq!(files(dir.path()), before, "{what}");

        let engine = Arc::new(open_with_less(dir.path()).await.unwrap());
        assert_eq!(messages(&engine), all, "{what}");
        assert!(engine.must_sign_everybody_out().unwrap(), "{what}");
        let told = why(forget(&engine).await.unwrap());
        assert!(told.contains(says) && told.contains(came_from), "{what}: {told}");
    }
}

/// The older version reads the index up to the first file that is missing, and says nothing.
/// Its next change gets a number above all the others, and it saves its tables with that
/// one. What came after the hole is not in them.
#[tokio::test]
async fn tables_that_the_older_version_saved_after_a_hole_are_not_used() {
    let later = WRITTEN + 1;
    let change = |folder: &Path| add_message(folder, later);
    let log_alone = |missing: Option<u32>| {
        let dir = old("cut_off");
        without_saved_tables(dir.path());
        change(dir.path());
        if let Some(number) = missing {
            std::fs::remove_file(index(dir.path(), number)).unwrap();
        }
        dir
    };
    let dir = old("cut_off");
    change(dir.path());
    saved_with(dir.path(), later);

    // Somebody found the missing file and put it back.
    let found = tempfile::tempdir().unwrap();
    copy(dir.path(), found.path());
    let engine = Arc::new(open(found.path()).await);
    let whole = log_alone(None);
    let whole = rows(open(whole.path()).await.projection_state());
    assert_same(&rows(engine.projection_state()), &whole, "the index is whole again");
    // A page, an album, a thread and two friends have changed since.
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains(&not_used(4, "friend_relationships")), "{told}");

    // And without it.
    std::fs::remove_file(index(dir.path(), 1)).unwrap();
    let refused = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
    assert!(refused.contains("is not in the saved tables") && refused.contains("00000001.widx is missing"), "{refused}");
    let engine = open_with_less(dir.path()).await.unwrap();
    let readable = log_alone(Some(1));
    let readable = rows(open_with_less(readable.path()).await.unwrap().projection_state());
    assert!(readable.iter().any(|row| row.contains(&hex::encode("number 64"))));
    assert_same(&rows(engine.projection_state()), &readable, "everything that can be read");
}

/// A room that is not in the tables can have been deleted by a change that is missing, or that
/// cannot be read.
#[tokio::test]
async fn a_room_whose_deletion_is_missing_is_no_fault() {
    // What is wrong with the log, and what else the operator hears about it first.
    let cases: [(Change, Option<&str>); 4] = [
        (|folder| std::fs::remove_file(index(folder, 1)).unwrap(), Some("00000001.widx is missing")),
        // Another change has its number.
        (
            |folder| {
                add_change(folder, 64, &[("channels", "channel_deleted", br#"{"channel_id":"ch_2"}"#)]);
                add_change(folder, 64, &[("ch_general", "of.no.version", b"?")]);
                saved_with(folder, 64);
            },
            Some("change 64 is in it twice, and not the same"),
        ),
        // Nothing at all is there of change 64.
        (
            |folder| {
                skip_a_number(folder, WRITTEN);
                saved_with(folder, WRITTEN + 2);
            },
            Some("1 row(s) from the log are not in the saved tables (projections), the first in channels, and"),
        ),
        // Nobody can read it.
        (
            |folder| {
                add_change(folder, 64, &[("ch_2", "channel_deleted", b"?")]);
                saved_with(folder, 64);
            },
            None,
        ),
    ];
    let mut expected = expected();
    expected.retain(|row| !row.starts_with(&format!("channels {} ", hex::encode("ch_2"))));
    for (change, says) in cases {
        let dir = old("stopped");
        change_model(dir.path(), "DELETE FROM channels WHERE key = CAST('ch_2' AS BLOB)");
        change(dir.path());
        let engine = Arc::new(open(dir.path()).await);
        assert_same(&rows(engine.projection_state()), &expected, "without the room");
        assert!(!engine.must_sign_everybody_out().unwrap());
        let told = why(forget(&engine).await.unwrap());
        let perhaps = "change 2 (channel_created) is not in the saved tables (projections), and one that is missing or cannot be read";
        assert!(told.contains(says.unwrap_or("arrived from them: change 2")) && told.contains(perhaps), "{told}");
    }
}

/// Two people deleted their chat and opened it again. It has the same name then, and the change
/// that made it again cannot be read. Its row says that it is the new one. Of a room that row says
/// nothing: no room is ever made again, so the clock was wrong, and the tables lack the deletion.
#[tokio::test]
async fn a_chat_that_was_opened_again_is_no_fault() {
    const CHAT: &str = "dm-user-7-user-8";
    // `add_change` gives every change the same time.
    const DELETED_AT: i64 = 1_798_000_000_000_000;
    let (earlier, later) = (DELETED_AT - 1_000_000, DELETED_AT + 1_000_000);
    for (name, kind, made_again_at) in [(CHAT, "Dm", later), (CHAT, "Dm", earlier), ("ch_64", "Text", later)] {
        let made = |at: i64| {
            serde_json::to_vec(&serde_json::json!({
                "channel_id": name, "name": "two people", "channel_kind": kind, "owner_user_id": 7, "created_at_micros": at,
                "is_active": true,
            }))
            .unwrap()
        };
        let dir = old("stopped");
        add_change(dir.path(), 64, &[(name, "channel_created", &made(earlier))]);
        let deleted = serde_json::to_vec(&serde_json::json!({ "channel_id": name })).unwrap();
        add_change(dir.path(), 65, &[(&format!("channels:{name}"), "channel_deleted", &deleted)]);
        add_change(dir.path(), 66, &[(name, "channel_created", &made(made_again_at))]);
        save_what_the_log_says(dir.path()).await;
        lose_events(dir.path(), 66);
        if (name, made_again_at) != (CHAT, later) {
            let refused = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
            assert!(refused.contains("change 65 (channel_deleted) is not in the saved tables"), "{name}: {refused}");
            assert!(refused.contains("The log does not have everything either"), "{name}: {refused}");
            continue;
        }
        let engine = Arc::new(open(dir.path()).await);
        let chat = channels::ChannelProjection::stored_record(engine.projection_state(), CHAT).unwrap().unwrap();
        assert_eq!(channels::decode_stored(&chat).unwrap().created_at_micros, later);
        assert!(!engine.must_sign_everybody_out().unwrap());
        let told = why(forget(&engine).await.unwrap());
        let perhaps = "change 65 (channel_deleted) is not in the saved tables (projections), and one that is missing or cannot be read";
        assert!(told.contains(perhaps) && !told.contains("So changes are missing"), "{told}");
    }
}

/// The tables have every change that the index names, and there were more.
#[tokio::test]
async fn changes_after_the_saved_tables_are_missed_also_when_nothing_else_is() {
    let cases: [(&str, Change, &str); 2] = [
        (
            "more changes than a power cut can hide have events, and no place in the index",
            |folder| {
                let changes = WRITTEN + 1..=WRITTEN + MOST_AT_ONCE + 1;
                let files = changes.clone().zip(4..).map(|(seq, file)| {
                    add_change(folder, seq, &[("tally.a", "tally.added", br#""a=1""#)]);
                    index(folder, file)
                });
                files.collect::<Vec<_>>().into_iter().for_each(|file| std::fs::remove_file(file).unwrap());
            },
            "does not name 33 change(s) from 64 to 96",
        ),
        (
            "the last file of the index had more entries",
            |folder| say_count(&index(folder, 3), 14),
            "00000003.widx had 14 entries and has 12",
        ),
    ];
    for (what, change, says) in cases {
        let dir = old("stopped");
        change(dir.path());
        let refused = WabiDbEngine::open(config(dir.path())).await.expect_err(what).to_string();
        assert!(refused.contains(says), "{what}: {refused}");
        let engine = Arc::new(open_with_less(dir.path()).await.unwrap());
        assert_same(&rows(engine.projection_state()), &expected(), what);
        assert!(engine.must_sign_everybody_out().unwrap(), "{what}");
        assert!(why(forget(&engine).await.unwrap()).contains(says), "{what}");
    }
}

/// Until 28 December 2026 the saved messages kept what was edited out or deleted. They come
/// over without it, also when the log could not give them any more.
#[tokio::test]
async fn saved_messages_of_earlier_versions_come_over_without_what_was_deleted() {
    for (generation, log_is_whole) in [(4, false), (5, false), (4, true), (5, true)] {
        let dir = old("stopped");
        let model = sqlite_file(&dir.path().join(MODEL));
        for id in ["m-edited", "m-deleted"] {
            let (seq, mut record) = written(dir.path(), id);
            let in_front = (8 + record.channel_id.len() + 8) as i64;
            model
                .execute(
                    "INSERT INTO message_versions SELECT CAST(substr(key, 1, ?1) || ?2 || substr(key, ?1 + 9) AS BLOB), \
                     channel_id, message_id, ?3 FROM message_versions WHERE message_id = ?4",
                    params![in_front, seq.to_be_bytes(), layout_1::encode(&record), id],
                )
                .unwrap();
            if id == "m-deleted" {
                // What it said was kept with the mark that it is deleted.
                let now = "SELECT record FROM messages WHERE message_id = ?1";
                let now: Vec<u8> = model.query_row(now, [id], |row| row.get(0)).unwrap();
                record.is_deleted = true;
                record.edited_at_micros = layout_1::decode(&now).unwrap().edited_at_micros;
                for table in ["messages", "message_versions"] {
                    let sql = format!("UPDATE {table} SET record = ?1 WHERE record = ?2");
                    let changed = model.execute(&sql, params![layout_1::encode(&record), now]).unwrap();
                    assert_eq!(changed, 1, "{table}");
                }
            }
        }
        model.execute("UPDATE read_model_meta SET generation = ?1", [generation]).unwrap();
        drop(model);
        if !log_is_whole {
            std::fs::remove_file(index(dir.path(), 1)).unwrap();
        }
        let engine = Arc::new(open(dir.path()).await);
        assert_same(&rows(engine.projection_state()), &expected(), &format!("generation {generation}"));
        match forget(&engine).await.unwrap() {
            OlderFiles::Deleted => assert!(log_is_whole),
            said => assert!(why(said).contains("00000001.widx is missing") && !log_is_whole),
        }
    }
    // Rows of a version before those are not copied.
    let dir = old("stopped");
    change_model(dir.path(), "UPDATE read_model_meta SET generation = 3");
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "from the log");
    assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted);
}

/// A place that the disk cannot read counts as damage: it matters only when something from
/// there is needed, and who has no other copy gets the rest.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_bad_place_on_the_disk_is_damage() {
    // Reading it fails as a bad place does, with "Input/output error".
    fn unreadable(file: PathBuf) {
        std::fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink("/proc/self/mem", file).unwrap();
    }
    let dir = old("stopped");
    unreadable(index(dir.path(), 0));
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "nothing from there is needed");
    assert!(why(forget(&engine).await.unwrap()).contains("the disk cannot read all of global/commit-index/00000000.widx"));

    let dir = old("stopped");
    unreadable(segment(dir.path(), "ch_general"));
    let engine = Arc::new(open(dir.path()).await);
    assert_same(&rows(engine.projection_state()), &expected(), "no event is needed");

    let dir = old("cut_off");
    unreadable(segment(dir.path(), "ch_general"));
    let refused = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
    assert!(refused.contains("the disk cannot read a part of it"), "{refused}");
    let engine = Arc::new(open_with_less(dir.path()).await.unwrap());
    assert!(why(forget(&engine).await.unwrap()).contains("cannot be read"));

    let dir = old("cut_off");
    unreadable(dir.path().join(SNAPSHOT));
    let refused = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
    assert!(refused.contains("the disk cannot read a part of it") && refused.contains("move this file away"), "{refused}");
}

/// Later changes build on lost ones. What can stand without them comes over, and nothing is
/// made up.
#[tokio::test]
async fn later_changes_do_without_the_lost_ones() {
    let bytes = |value: serde_json::Value| serde_json::to_vec(&value).unwrap();
    let list = |migration: bool, operations: serde_json::Value| {
        bytes(serde_json::json!({ "schemaVersion": 1, "migration": migration, "operations": operations }))
    };
    let ready = list(true, serde_json::json!([{ "operation": "initialize" }]));
    let signed_out = list(false, serde_json::json!([{ "operation": "globalFloor", "epoch": 5 }]));
    let digest = "ab".repeat(32);
    let code = list(false, serde_json::json!([{ "operation": "issue", "digest": digest, "userId": 7 }]));
    let (mut nobody, room) = (None, "ch_lost");
    let mut log = Log::open(&fixture("before_sqlite/stopped"), &ROOT_KEY).unwrap();
    log.each_commit(7..=7, |_, events| Ok(nobody = users::decode_record(&events?[0].payload).ok())).unwrap();
    let nobody = users::UserRecord { user_id: 999, ..nobody.unwrap() };
    let message = old_message("the last one");

    let dir = old("cut_off");
    without_saved_tables(dir.path());
    let changes: [(&str, &str, Vec<u8>); 7] = [
        (auth_revocations::STREAM, auth_revocations::EVENT, ready.clone()),
        (auth_revocations::STREAM, auth_revocations::EVENT, signed_out),
        (recovery_codes::STREAM, recovery_codes::EVENT, ready),
        (recovery_codes::STREAM, recovery_codes::EVENT, code),
        ("users", "user_updated", users::encode_record(&nobody)),
        ("channels", "channel_updated", bytes(serde_json::json!({ "channel_id": room, "name": "a name" }))),
        ("ch_general", "message_created", message),
    ];
    for ((stream, event_type, payload), seq) in changes.iter().zip(WRITTEN + 1..) {
        add_change(dir.path(), seq, &[(stream, event_type, payload)]);
    }
    // Both lists lose the change that said they are ready.
    for file in [4, 6] {
        std::fs::remove_file(index(dir.path(), file)).unwrap();
    }
    WabiDbEngine::open(config(dir.path())).await.unwrap_err();
    let engine = Arc::new(open_with_less(dir.path()).await.unwrap());
    let state = engine.projection_state();
    let global = state.get(auth_revocations::INDEX, b"global").unwrap().expect("the sign-out came over");
    assert!(String::from_utf8(global).unwrap().contains('5'));
    assert!(state.get(recovery_codes::INDEX, &recovery_codes::code_key(&digest)).unwrap().is_some());
    assert!(state.get("users", &users::encode_key(999)).unwrap().is_none(), "an account without a name or a password");
    assert!(channels::ChannelProjection::stored_record(state, room).unwrap().is_none(), "a room made of a new name");
    assert!(MessagesProjection::get_message(state, "ch_general", "the last one").unwrap().is_some());
    let told = why(forget(&engine).await.unwrap());
    assert!(told.starts_with("perhaps not everything arrived from them: 2 change(s) from 68 to 69 cannot be read"), "{told}");

    // It is asked until somebody has done it.
    assert!(engine.must_sign_everybody_out().unwrap());
    drop(engine);
    let engine = open(dir.path()).await;
    assert!(engine.must_sign_everybody_out().unwrap());
    engine.sign_out_is_noted().await.unwrap();
    assert!(!engine.must_sign_everybody_out().unwrap());
}

/// A change that does not fit is left out whole. Its first event would do alone: the new
/// password of somebody whose code is not there.
#[tokio::test]
async fn nothing_stays_of_a_change_that_is_left_out() {
    let dir = old("stopped");
    let digest = "ab".repeat(32);
    let code = recovery(serde_json::json!({ "operation": "issue", "digest": digest, "userId": 7 }));
    add_change(dir.path(), 64, &[(recovery_codes::STREAM, recovery_codes::EVENT, &code)]);
    let back = recovery(serde_json::json!({ "operation": "recover", "digest": digest, "userId": 7, "epoch": 5 }));
    let with_a_code = [("user:7", "user_updated", &*new_password(7, "new")), (recovery_codes::STREAM, recovery_codes::EVENT, &*back)];
    add_change(dir.path(), 65, &with_a_code);
    std::fs::remove_file(index(dir.path(), 4)).unwrap();
    let engine = Arc::new(open_with_less(dir.path()).await.unwrap());
    assert_same(&rows(engine.projection_state()), &expected(), "without both changes");
    let told = why(forget(&engine).await.unwrap());
    assert!(told.contains("1 change(s) from 65 to 65 cannot be read, or do not fit without the missing ones"), "{told}");
}

/// An owner who cannot sign in is as good as none.
#[tokio::test]
async fn the_account_of_the_owner_has_to_arrive() {
    let dir = old("cut_off");
    without_saved_tables(dir.path());
    std::fs::remove_file(segment(dir.path(), "users")).unwrap();
    let before = files(dir.path());
    let told = open_with_less(dir.path()).await.unwrap_err().to_string();
    assert!(told.contains("the account of the owner is not in what is there"), "{told}");
    assert_eq!(files(dir.path()), before);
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
    for (folder, (way, prepare, _)) in FOLDERS.into_iter().flat_map(|folder| WAYS.map(|way| (folder, way))) {
        let (dir, what) = (old(folder), format!("{folder}, {way}"));
        prepare(dir.path());
        for _start in 0..2 {
            let modules = vec![tally.clone()];
            let engine = WabiDbEngine::open_with_modules(config(dir.path()), "node-1".into(), modules).await.unwrap();
            let total = engine.domain_reader("tally").unwrap().get("totals", b"a").unwrap();
            assert_eq!(total, Some(42u64.to_be_bytes().to_vec()), "{what}");
            let mut found = rows(engine.projection_state());
            found.retain(|row| !row.starts_with(domain_modules::INDEX_PREFIX));
            assert_same(&found, &expected(), &what);
        }
    }
}

/// Until December every press of a vote button counted. The log says who
/// pressed; an account has one vote now.
#[tokio::test]
async fn votes_that_counted_every_press_are_counted_again() {
    const FORUM: &str = "forum_posts";
    /// The last version before this one could not always count them again. Then it kept them, and
    /// said so: `could_not_count`.
    fn count_every_press(folder: &Path, could_not_count: bool) {
        change_snapshot(folder, |json| {
            json.as_object_mut().unwrap().remove("core_projections");
            if could_not_count {
                json["core_projections"] = serde_json::json!({ "forum": { "version": 2, "kept_saved_below": 40 } });
            }
            for row in rows_of(json, FORUM) {
                let mut post = forum::decode_record(&hex::decode(row["value"].as_str().unwrap()).unwrap()).unwrap();
                post.votes_up += 9;
                row["value"] = hex::encode(forum::encode_record(&post)).into();
            }
            json["indexes"].as_array_mut().unwrap().retain(|table| table[0] != "forum_votes");
        });
    }
    for ((way, prepare, _), could_not_count) in WAYS.into_iter().flat_map(|way| [(way, false), (way, true)]) {
        let dir = old("stopped");
        count_every_press(dir.path(), could_not_count);
        prepare(dir.path());
        let engine = Arc::new(open(dir.path()).await);
        assert_same(&rows(engine.projection_state()), &expected(), way);
        assert_eq!(forget(&engine).await.unwrap(), OlderFiles::Deleted, "{way}, {could_not_count}");
    }

    // The index has lost the only vote on a post. The saved one knows that there was one. When the
    // event is still there, the log is not taken for a whole one, and the post stays as it is.
    let post = forum::ForumPostRecord { votes_up: 0, votes_down: 0, ..crate::tests::golden_records::forum_post() };
    let vote = forum::VotePayload {
        post_id: "post_40".into(),
        thread_id: post.thread_id.clone(),
        channel_id: post.channel_id.clone(),
        direction: "up".into(),
        actor_user_id: 7,
    };
    for its_event_is_there in [true, false] {
        let dir = old("stopped");
        add_change(dir.path(), 64, &[("ch_forum", "forum_post_created", &forum::encode_record(&post))]);
        add_change(dir.path(), 65, &[("ch_forum", "forum_post_voted", &forum::encode_vote(&vote))]);
        add_change(dir.path(), 66, &[("ch_general", "of.no.version", b"?")]);
        save_what_the_log_says(dir.path()).await;
        count_every_press(dir.path(), false);
        in_one_file(dir.path(), 4..=6);
        take_out(&index(dir.path(), 4), 2);
        if !its_event_is_there {
            lose_events(dir.path(), 65);
        }
        let engine = Arc::new(open(dir.path()).await);
        let key = forum::encode_key(&post.channel_id, &post.thread_id, "post_40");
        let row = engine.projection_state().get(FORUM, &key).unwrap().unwrap();
        assert_eq!(forum::decode_record(&row).unwrap().votes_up, if its_event_is_there { 10 } else { 0 });
        let told = why(forget(&engine).await.unwrap());
        assert!(told.contains("1 row(s) of the saved tables (projections) say something else than the log, the first in forum_posts"), "{told}");
    }

    // Without the events nobody can count again. The posts stay as they are.
    let dir = old("stopped");
    count_every_press(dir.path(), false);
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
