//! What the server relies on, tried on the whole engine.

use super::{command, config, event, files_with, numbered, numbers_in, open};
use crate::command::{CommandCommit, EventToWrite};
use crate::engine::{WabiDbEngine, LIVE_CHECKPOINT_MARKER, PLAUSIBLE_AHEAD};
use crate::error::{DatabaseFault, Result, WabiError};
use crate::projections::message_lookup::tests::record;
use crate::projections::messages::{cleared, created, deleted, edited, MessageRecord, MessagesProjection};
use crate::projections::test_poison;
use crate::store::{self, FILE_NAME, MAX_COMMIT_SEQ};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// A change that `test_poison` stores as it is, under its number.
fn note(payload: &[u8]) -> CommandCommit {
    command(vec![poison(payload)])
}

fn poison(payload: &[u8]) -> EventToWrite {
    event(test_poison::EVENT_TYPE, "notes", payload.to_vec())
}

fn noted(engine: &WabiDbEngine, seq: u64) -> Option<Vec<u8>> {
    engine.projection_state().get(test_poison::INDEX, &seq.to_be_bytes()).unwrap()
}

fn message(room: &str, id: &str, text: &str) -> MessageRecord {
    MessageRecord { encrypted_body_ref: text.into(), ..record(room, id) }
}

async fn run(engine: &WabiDbEngine, change: EventToWrite) {
    engine.run_command(command(vec![change])).await.unwrap();
}

fn text_of(engine: &WabiDbEngine, room: &str, id: &str) -> Option<String> {
    MessagesProjection::get_message(engine.projection_state(), room, id)
        .unwrap()
        .filter(|row| !row.is_deleted)
        .map(|row| row.encrypted_body_ref)
}

/// What a data folder has when nobody uses it. `projections` is the file that
/// says there is a database, for a start of an older version.
const CLOSED: [&str; 3] = [".lock", "projections", FILE_NAME];

/// The names of the files in a data folder.
fn files(folder: &Path) -> Vec<String> {
    let mut names: Vec<_> = std::fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

/// Do something to the closed database file that no command does.
fn meddle(folder: &Path, sql: &str) {
    rusqlite::Connection::open(folder.join(FILE_NAME)).unwrap().execute_batch(sql).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answered_change_is_there_for_everybody() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Arc::new(open(dir.path()).await);
    let mut writing = tokio::task::JoinSet::new();
    for n in 0..300u32 {
        let engine = Arc::clone(&engine);
        writing.spawn(async move {
            let outcome = engine.run_command(note(&n.to_be_bytes())).await.unwrap();
            assert!(engine.applied_commit_seq() >= outcome.commit_seq);
            assert_eq!(noted(&engine, outcome.commit_seq), Some(n.to_be_bytes().to_vec()));
            (outcome.commit_seq, n)
        });
    }
    let mut saved = writing.join_all().await;
    saved.sort();
    let numbers: Vec<u64> = saved.iter().map(|(seq, _)| *seq).collect();
    assert_eq!(numbers, (1..=300).collect::<Vec<_>>(), "every change has its own number, without gaps");
    drop(engine);
    let engine = open(dir.path()).await;
    assert_eq!(engine.applied_commit_seq(), 300);
    for (seq, n) in saved {
        assert_eq!(noted(&engine, seq), Some(n.to_be_bytes().to_vec()));
    }
}

#[tokio::test]
async fn a_failed_change_takes_nothing_with_it() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let halves = |bad: &[u8]| {
        let row = message("ch_a", "msg_half", "half of a change");
        command(vec![created(&row), poison(bad)])
    };
    // They wait together, so they are saved together.
    let (first, refused, stopped, unknown, last) = tokio::join!(
        engine.run_command(note(b"first")),
        engine.run_command(halves(test_poison::FAIL)),
        engine.run_command(halves(test_poison::PANIC)),
        engine.run_command(command(vec![poison(b"x"), event("nobody_knows_this", "s", vec![])])),
        engine.run_command(note(b"last")),
    );
    assert_eq!((first.unwrap().commit_seq, last.unwrap().commit_seq), (1, 2));
    assert!(matches!(refused, Err(WabiError::Validation { .. })), "{refused:?}");
    let stopped = stopped.unwrap_err().to_string();
    assert!(stopped.contains("test handler panics"), "{stopped}");
    assert!(unknown.is_err());
    let check = |engine: &WabiDbEngine| {
        assert!(engine.is_healthy() && engine.halt_reason().is_none());
        assert_eq!(engine.projection_state().index_len(test_poison::INDEX).unwrap(), 2);
        assert_eq!(text_of(engine, "ch_a", "msg_half"), None);
    };
    check(&engine);
    drop(engine);
    check(&open(dir.path()).await);
}

/// The table that a change needed first goes with it, and the next one that
/// needs it makes it again.
#[tokio::test]
async fn a_table_made_by_a_change_that_failed_is_gone() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let there = |engine: &WabiDbEngine| {
        engine.projection_state().table_names().iter().any(|name| **name == *"brand_new")
    };
    let put = |fail: bool| {
        engine.change_tables(move |state| {
            state.insert("brand_new", b"k", b"v")?;
            assert_eq!(state.get("brand_new", b"k")?, Some(b"v".to_vec()), "it sees its own rows");
            if fail { Err(WabiError::WriterFenced) } else { Ok(()) }
        })
    };
    assert!(put(true).await.is_err());
    assert!(!there(&engine));
    put(false).await.unwrap();
    assert!(there(&engine));
    assert_eq!(engine.projection_state().get("brand_new", b"k").unwrap(), Some(b"v".to_vec()));
}

/// SQLite moves rows from page to page and leaves their bytes where they were
/// (`store::gaps`).
#[tokio::test]
async fn old_copies_of_deleted_text_go_too() {
    const MESSAGES: usize = 5_000;
    // Many rooms in turns, so that rows come in the middle of the tables.
    let row = |n: usize| {
        let id = blake3::hash(&n.to_le_bytes()).to_hex();
        message(&format!("ch_{:02}", n % 40), &format!("msg_{}", &id[..32]), &numbered(n))
    };
    let (gone, stay): (BTreeSet<_>, BTreeSet<_>) = (0..MESSAGES).partition(|n| n % 3 > 0);
    for restarted in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let mut engine = open(dir.path()).await;
        // After a start it looks at all pages. This was that; from now on it is only
        // the ones that are written.
        engine.look_at_pages_now();
        let mut events: Vec<_> = (0..MESSAGES).map(|n| created(&row(n))).collect();
        events.extend(gone.iter().map(|n| deleted(&row(*n).channel_id, &[row(*n).message_id], 1, 1)));
        for events in events.chunks(100) {
            engine.run_command(command(events.to_vec())).await.unwrap();
        }
        let content = engine.projection_state().content_fingerprint().unwrap();
        if restarted {
            drop(engine);
            engine = open(dir.path()).await;
        }
        let left = numbers_in(dir.path()).intersection(&gone).count();
        assert!(left > 0, "SQLite left nothing behind, so this test shows nothing");
        engine.look_at_pages_now();
        // The log has them until it is emptied.
        let until = std::time::Instant::now() + Duration::from_secs(20);
        while numbers_in(dir.path()) != stay {
            let now = numbers_in(dir.path()).intersection(&gone).count();
            assert!(std::time::Instant::now() < until, "restarted: {restarted}; {now} of {left} are still there");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(engine.projection_state().content_fingerprint().unwrap(), content);
        assert_eq!(crate::inspect::problems(dir.path()).unwrap(), Vec::<String>::new());
    }
}

#[tokio::test]
async fn numbers_go_on_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let next = async |in_use: &[u64]| {
        let mut config = config(dir.path());
        config.numbers_in_use = in_use.to_vec();
        let engine = WabiDbEngine::open(config).await.unwrap();
        engine.run_command(note(b"next")).await.unwrap().commit_seq
    };
    assert_eq!((next(&[]).await, next(&[]).await), (1, 2));
    assert_eq!(next(&[1, 40, 7]).await, 41, "a file beside the database names account 40");
    assert_eq!(next(&[41 + PLAUSIBLE_AHEAD + 1]).await, 42, "nobody has that number");
    assert_eq!(next(&[42 + PLAUSIBLE_AHEAD]).await, 43 + PLAUSIBLE_AHEAD);
}

#[tokio::test]
async fn numbers_stop_at_the_limit() {
    let dir = tempfile::tempdir().unwrap();
    drop(open(dir.path()).await);
    meddle(dir.path(), &format!("UPDATE about SET value = {} WHERE name = 'seq'", MAX_COMMIT_SEQ - 1));
    let engine = open(dir.path()).await;
    assert_eq!(engine.run_command(note(b"last")).await.unwrap().commit_seq, MAX_COMMIT_SEQ);
    let over = engine.run_command(note(b"over")).await.unwrap_err().to_string();
    assert!(over.contains("above 2^62"), "{over}");
    assert!(engine.is_healthy());
    assert_eq!(engine.projection_state().index_len(test_poison::INDEX).unwrap(), 1);
    drop(engine);
    for damage in [(MAX_COMMIT_SEQ + 1).to_string(), "-1".into(), "'many'".into()] {
        meddle(dir.path(), &format!("UPDATE about SET value = {damage} WHERE name = 'seq'"));
        assert!(WabiDbEngine::open(config(dir.path())).await.is_err(), "{damage}");
    }
}

/// After the answer to an edit, a delete or a cleared room, neither the file
/// nor SQLite's log has the old text, and there is no other file.
#[tokio::test]
async fn deleted_text_is_in_no_file() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let gone = |text: &str| files_with(dir.path(), text).is_empty();
    let long = "text that needs pages of its own. ".repeat(500);
    run(&engine, created(&message("ch_a", "msg_short", "turnip soup"))).await;
    assert!(!gone("turnip soup"), "the test can find it");
    run(&engine, edited("ch_a", "msg_short", "bean soup", 2)).await;
    assert!(gone("turnip soup") && !gone("bean soup"));
    run(&engine, deleted("ch_a", &["msg_short".into()], 3, 1)).await;
    assert!(gone("bean soup"));

    run(&engine, created(&message("ch_a", "msg_long", &long))).await;
    assert!(!gone("text that needs pages"));
    run(&engine, deleted("ch_a", &["msg_long".into()], 3, 1)).await;
    assert!(gone("text that needs pages"));

    for (room, id, text) in [("ch_a", "msg_here", "said here"), ("ch_b", "msg_there", "said there")] {
        run(&engine, created(&message(room, id, text))).await;
    }
    run(&engine, cleared("ch_a", 9)).await;
    assert!(gone("said here") && !gone("said there"));
    assert_eq!(text_of(&engine, "ch_b", "msg_there").as_deref(), Some("said there"));
    assert_eq!(files(dir.path())[..3], CLOSED);
    assert_eq!(files(dir.path())[3..], ["wabi.sqlite3-shm", "wabi.sqlite3-wal"], "and nothing else was made");
}

/// The same for a meeting that is thrown away, and for one whose time is up: what it said,
/// and who came.
#[tokio::test]
async fn a_meeting_that_is_gone_is_in_no_file() {
    for its_time_is_up in [false, true] {
        a_meeting_goes(its_time_is_up).await;
    }
}

async fn a_meeting_goes(its_time_is_up: bool) {
    use crate::projections::meetings::{
        encode_answer, encode_ended, encode_event, tests, EndedMeetings, MeetingState, ANSWER_EVENT, ENDED_EVENT, EVENT,
    };
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let gone = |text: &str| files_with(dir.path(), text).is_empty();
    let save = |kind: &str, payload: Vec<u8>| engine.run_command(command(vec![event(kind, "ch_a", payload)]));
    let (mut stays, mut goes, mut comes) = (tests::saved("ch_a"), tests::saved("ch_a"), tests::answered("ch_a"));
    (stays.meeting.meeting_id, stays.meeting.title) = ("meeting_b".into(), "turnip fair".into());
    (goes.meeting.title, goes.meeting.note) = ("turnip harvest".into(), "bring the wheelbarrow".into());
    (goes.meeting.keep_millis, comes.answer.at_millis) = (Some(5), 7_777_123_456);
    for (kind, payload) in
        [(EVENT, encode_event(&stays)), (EVENT, encode_event(&goes)), (ANSWER_EVENT, encode_answer(&comes))]
    {
        save(kind, payload).await.unwrap();
    }
    let said = ["turnip harvest", "bring the wheelbarrow", "7777123456"];
    assert!(said.iter().all(|text| !gone(text)), "the test can find it");
    if its_time_is_up {
        let at_millis = goes.meeting.ends_at_millis() + 5;
        let meeting_ids = vec![goes.meeting.meeting_id, stays.meeting.meeting_id];
        save(ENDED_EVENT, encode_ended(&EndedMeetings { channel_id: "ch_a".into(), meeting_ids, at_millis })).await.unwrap();
    } else {
        (goes.meeting.state, goes.answer) = (MeetingState::Gone, None);
        (goes.meeting.title, goes.meeting.note) = Default::default();
        save(EVENT, encode_event(&goes)).await.unwrap();
    }
    assert!(said.iter().all(|text| gone(text)));
    assert!(!gone("turnip fair"), "the other one stays");
}

/// Whoever was cut off before the answer sends the same thing once more.
#[tokio::test]
async fn a_repeated_command_is_not_saved_twice() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let send = |caller, key: &str, payload: &[u8]| {
        let mut change = note(payload);
        (change.caller_user_id, change.idempotency_key) = (caller, Some(key.into()));
        engine.run_command(change)
    };
    let (first, again) = tokio::join!(send(1, "k", b"soup"), send(1, "k", b"soup"));
    assert_eq!(first.unwrap().commit_seq, 1);
    assert!(matches!(again, Err(WabiError::IdempotentReplay { commit_seq: 1 })), "{again:?}");
    assert_eq!(send(2, "k", b"somebody else's").await.unwrap().commit_seq, 2);
    // What was refused did not happen, so it may come again.
    assert!(send(1, "other", test_poison::FAIL).await.is_err());
    assert_eq!(send(1, "other", b"now it works").await.unwrap().commit_seq, 3);
    assert_eq!(engine.projection_state().index_len(test_poison::INDEX).unwrap(), 3);
}

#[tokio::test]
async fn a_full_disk_saves_nothing_and_later_changes_work_again() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    engine.run_command(note(b"before")).await.unwrap();
    // Both wait for the writer, so they are saved together.
    let held = engine.hold_changes().await;
    test_poison::DISK_FULL.store(true, Ordering::SeqCst);
    let (beside, full, ()) = tokio::join!(
        engine.run_command(note(b"beside it")),
        engine.run_command(note(test_poison::NEEDS_SPACE)),
        async { drop(held) },
    );
    test_poison::DISK_FULL.store(false, Ordering::SeqCst);
    for answer in [beside, full] {
        let Err(WabiError::Database { fault: DatabaseFault::Full, detail }) = answer else {
            panic!("{answer:?}")
        };
        assert!(detail.starts_with("nothing was saved"), "{detail}");
    }
    assert!(engine.is_healthy() && engine.disk_is_full(), "a full disk is no reason to stop for good");
    assert_eq!(engine.applied_commit_seq(), 1);
    // There is room again.
    engine
        .change_tables(|state| {
            state.write(|sql| {
                sql.query_row("PRAGMA max_page_count = 1000000", [], |_| Ok(())).map_err(store::sql_error)
            })
        })
        .await
        .unwrap();
    engine.try_the_disk().await.unwrap();
    assert!(!engine.disk_is_full());
    assert_eq!(engine.run_command(note(b"after")).await.unwrap().commit_seq, 2);
    assert_eq!(noted(&engine, 2), Some(b"after".to_vec()));
}

/// A reader that sees one row of a change sees all of them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nobody_reads_half_of_a_change() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Arc::new(open(dir.path()).await);
    let both = |n: u32| {
        engine.change_tables(move |state| {
            state.insert("left", n.to_be_bytes(), b"")?;
            std::thread::sleep(Duration::from_micros(200));
            state.insert("right", n.to_be_bytes(), b"")
        })
    };
    both(0).await.unwrap();
    let done = Arc::new(AtomicBool::new(false));
    let readers: Vec<_> = (0..3)
        .map(|_| {
            let (engine, done) = (Arc::clone(&engine), Arc::clone(&done));
            std::thread::spawn(move || {
                let mut reads = 0;
                while !done.load(Ordering::SeqCst) {
                    let state = engine.projection_state();
                    let counts: (i64, i64) = state
                        .read(|sql| {
                            sql.query_row("SELECT (SELECT count(*) FROM left), (SELECT count(*) FROM right)", [], |row| {
                                Ok((row.get(0)?, row.get(1)?))
                            })
                            .map_err(store::sql_error)
                        })
                        .unwrap();
                    assert_eq!(counts.0, counts.1);
                    reads += 1;
                }
                reads
            })
        })
        .collect();
    for n in 1..200 {
        both(n).await.unwrap();
    }
    done.store(true, Ordering::SeqCst);
    for reader in readers {
        assert!(reader.join().unwrap() > 0);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copy_is_one_moment_while_changes_go_on() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Arc::new(open(dir.path()).await);
    let done = Arc::new(AtomicBool::new(false));
    let writing = tokio::spawn({
        let (engine, done) = (Arc::clone(&engine), Arc::clone(&done));
        async move {
            while !done.load(Ordering::SeqCst) {
                engine.run_command(note(&[7; 5_000])).await.unwrap();
            }
        }
    });
    while engine.applied_commit_seq() < 100 {
        tokio::task::yield_now().await;
    }
    let target = tempfile::tempdir().unwrap();
    let file = target.path().join(FILE_NAME);
    let seq = engine.copy_to(file.clone()).await.unwrap();
    assert!(engine.copy_to(file.clone()).await.is_err(), "it never writes over a file");
    done.store(true, Ordering::SeqCst);
    writing.await.unwrap();
    assert!(seq >= 100);
    assert_eq!(files(target.path()), [FILE_NAME]);
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::MetadataExt::mode(&std::fs::metadata(&file).unwrap()) & 0o777, 0o600);
    let copy = open(target.path()).await;
    assert_eq!(copy.applied_commit_seq(), seq);
    assert_eq!(copy.projection_state().index_len(test_poison::INDEX).unwrap() as u64, seq);
    assert_eq!(copy.run_command(note(b"goes on")).await.unwrap().commit_seq, seq + 1);
}

#[tokio::test]
async fn closing_saves_what_waits_and_leaves_one_file() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    // Asked for and not waited for: whoever asks may be gone before the answer.
    for n in 0..50u8 {
        let mut asked = Box::pin(engine.run_command(note(&[n])));
        assert!(futures_poll(asked.as_mut()).is_none());
    }
    engine.close();
    assert_eq!(engine.applied_commit_seq(), 50);
    assert_eq!(noted(&engine, 50), Some(vec![49]), "reading still works");
    assert!(!engine.is_healthy());
    assert_eq!(engine.halt_reason().as_deref(), Some("the database is closed"));
    let late = engine.run_command(note(b"late")).await.unwrap_err().to_string();
    assert!(late.contains("nothing was saved"), "{late}");
    engine.close();
    drop(engine);
    assert_eq!(files(dir.path()), CLOSED);
    assert_eq!(open(dir.path()).await.applied_commit_seq(), 50);
}

/// Polls once; `None`: not done yet.
fn futures_poll<F: std::future::Future>(future: std::pin::Pin<&mut F>) -> Option<F::Output> {
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());
    match future.poll(&mut context) {
        std::task::Poll::Ready(output) => Some(output),
        std::task::Poll::Pending => None,
    }
}

#[tokio::test]
async fn a_folder_is_only_made_when_that_was_asked_for() {
    let parent = tempfile::tempdir().unwrap();
    let path = parent.path().join("deeper").join("data");
    let mut config = config(&path);
    config.allow_init = false;
    let error = WabiDbEngine::open(config).await.unwrap_err();
    assert!(matches!(error, WabiError::Corrupt { .. }), "{error}");
    assert!(!path.exists());
    open(&path).await;
    assert_eq!(files(&path), CLOSED);
}

/// The file of a newer version, of another program, or something that is no
/// database at all: refused, and not one byte of it changed.
#[tokio::test]
async fn a_file_this_build_cannot_use_is_refused_and_not_touched() {
    let refused = async |folder: &Path| -> String {
        let before = std::fs::read(folder.join(FILE_NAME)).unwrap();
        let error = WabiDbEngine::open(config(folder)).await.unwrap_err().to_string();
        assert_eq!(std::fs::read(folder.join(FILE_NAME)).unwrap(), before, "{error}");
        error
    };
    let dir = tempfile::tempdir().unwrap();
    drop(open(dir.path()).await);
    meddle(dir.path(), "PRAGMA user_version = 99");
    let error = refused(dir.path()).await;
    assert!(error.contains("a newer version of Wabi") && error.contains("99"), "{error}");

    let dir = tempfile::tempdir().unwrap();
    meddle(dir.path(), "CREATE TABLE bookmarks (url TEXT); INSERT INTO bookmarks VALUES ('x')");
    let error = refused(dir.path()).await;
    assert!(error.contains("not a database of Wabi"), "{error}");

    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(FILE_NAME), vec![b'x'; 9_000]).unwrap();
    refused(dir.path()).await;

    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join(FILE_NAME)).unwrap();
    let error = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
    assert!(error.contains("not a regular file"), "{error}");
}

/// Layout 2 had no `server_notes`. The start only says that the file is of this layout
/// now; the server brings the lists.
#[tokio::test]
async fn a_file_of_the_layout_before_is_brought_up_at_the_start() {
    use crate::projections::server_notes::{are_here, take_over, DELETED_CHATS};
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    engine.run_command(note(b"kept")).await.unwrap();
    drop(engine);
    meddle(dir.path(), "DROP TABLE server_notes; PRAGMA user_version = 2");
    let engine = open(dir.path()).await;
    let state = engine.projection_state();
    assert_eq!(state.read(store::schema::layout_of).unwrap(), store::schema::SCHEMA_VERSION);
    assert_eq!(engine.applied_commit_seq(), 1);
    assert!(!are_here(state, DELETED_CHATS).unwrap());
    engine.run_command(command(vec![take_over(DELETED_CHATS, Default::default(), 1)])).await.unwrap();
    assert!(are_here(state, DELETED_CHATS).unwrap());
}

/// A server whose key is lost for good still has all its data. One whose key was
/// changed by mistake does not become another server without a word.
#[tokio::test]
async fn another_root_key_is_refused_until_it_is_accepted() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    engine.run_command(note(b"kept")).await.unwrap();
    let name = engine.root_key_name();
    drop(engine);
    let mut other = config(dir.path());
    other.root_key = [9; 32];
    let error = WabiDbEngine::open(other.clone()).await.unwrap_err();
    assert!(matches!(error, WabiError::WrongRootKey { .. }), "{error}");
    assert_eq!(open(dir.path()).await.root_key_name(), name, "nothing was changed");
    other.accept_unmatched_root_key = true;
    let engine = WabiDbEngine::open(other.clone()).await.unwrap();
    assert_eq!(noted(&engine, 1), Some(b"kept".to_vec()));
    assert_ne!(engine.root_key_name(), name);
    drop(engine);
    other.accept_unmatched_root_key = false;
    WabiDbEngine::open(other).await.unwrap();
    assert!(WabiDbEngine::open(config(dir.path())).await.is_err(), "it belongs to the other key now");
}

/// Somebody put a backup back that left the database out, for example. An empty
/// server would look as if everything had been lost, and the first one to sign up
/// would own it.
#[tokio::test]
async fn a_folder_that_lost_its_database_does_not_become_a_new_server() {
    let dir = tempfile::tempdir().unwrap();
    open(dir.path()).await.run_command(note(b"kept")).await.unwrap();
    let database = crate::store::path_in(dir.path());
    let bytes = std::fs::read(&database).unwrap();
    std::fs::remove_file(&database).unwrap();
    let refused = async || {
        let told = WabiDbEngine::open(config(dir.path())).await.unwrap_err().to_string();
        assert!(told.contains("wabi.sqlite3 is missing or empty") && told.contains("backup"), "{told}");
    };
    refused().await;
    assert!(crate::inspect::database_gone(dir.path()).is_some() && !database.exists());
    // It was copied onto a full disk, or somebody looked for it with `sqlite3`.
    std::fs::write(&database, "").unwrap();
    refused().await;
    assert!(crate::inspect::database_gone(dir.path()).is_some());
    assert_eq!(std::fs::metadata(&database).unwrap().len(), 0);
    meddle(dir.path(), "PRAGMA journal_mode = WAL");
    assert!(std::fs::metadata(&database).unwrap().len() > 0, "a database without any tables");
    refused().await;
    std::fs::write(&database, bytes).unwrap();
    assert!(crate::inspect::database_gone(dir.path()).is_none());
    assert_eq!(noted(&open(dir.path()).await, 1), Some(b"kept".to_vec()));

    // Only its log is left. SQLite would delete that and begin an empty database.
    let other = tempfile::tempdir().unwrap();
    std::fs::write(other.path().join("wabi.sqlite3-wal"), b"the last changes").unwrap();
    assert!(WabiDbEngine::open(config(other.path())).await.is_err());
    assert_eq!(std::fs::read(other.path().join("wabi.sqlite3-wal")).unwrap(), b"the last changes");
}

/// A start that was cut off left an empty file and nothing else.
#[tokio::test]
async fn a_first_start_that_was_cut_off_goes_on() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(FILE_NAME), "").unwrap();
    assert_eq!(open(dir.path()).await.run_command(note(b"first")).await.unwrap().commit_seq, 1);
    let dir = tempfile::tempdir().unwrap();
    meddle(dir.path(), "PRAGMA journal_mode = WAL");
    assert_eq!(open(dir.path()).await.run_command(note(b"first")).await.unwrap().commit_seq, 1);
}

/// A server that was killed on a full disk: everything is there and can be read.
#[test]
fn a_full_disk_at_the_start_leaves_the_data_readable() {
    let dir = tempfile::tempdir().unwrap();
    drop(store::open(dir.path(), || Ok(())).unwrap());
    store::NO_ROOM_FOR_THE_LOG.set(true);
    let opened = store::open(dir.path(), || Ok(()));
    store::NO_ROOM_FOR_THE_LOG.set(false);
    let opened = opened.unwrap();
    assert!(opened.readers.disk_is_full());
    assert!(MessagesProjection::list_messages_tail(&opened.readers, "ch_a", 9).unwrap().is_empty());
}

#[tokio::test]
async fn a_fence_stops_writing_for_good() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    engine.run_command(note(b"before")).await.unwrap();
    let (meanwhile, fenced) = tokio::join!(engine.run_command(note(b"meanwhile")), engine.fence_local_writer());
    fenced.unwrap();
    let last = match meanwhile {
        Ok(saved) => saved.commit_seq,
        Err(WabiError::WriterFenced) => 1,
        Err(error) => panic!("{error}"),
    };
    engine.fence_local_writer().await.unwrap();
    let check = async |engine: &WabiDbEngine| {
        assert!(engine.local_writer_fenced().await && engine.durable_writer_fenced());
        assert!(matches!(engine.run_command(note(b"after")).await, Err(WabiError::WriterFenced)));
        assert!(matches!(engine.change_tables(|_| Ok(())).await, Err(WabiError::WriterFenced)));
        assert_eq!(engine.applied_commit_seq(), last, "what was answered is what is there");
        assert_eq!(noted(engine, 1), Some(b"before".to_vec()), "it can still be read");
        assert_eq!(noted(engine, 2).is_some(), last == 2);
    };
    check(&engine).await;
    drop(engine);
    check(&open(dir.path()).await).await;
}

/// As a backup needs it: nothing is saved while its files are copied, and
/// nothing is lost by the wait.
#[tokio::test]
async fn held_changes_wait_and_are_saved_afterwards() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Arc::new(open(dir.path()).await);
    engine.run_command(note(b"before")).await.unwrap();
    let held = engine.hold_changes().await;
    let mut waiting = Box::pin(engine.run_command(note(b"waits")));
    let mut work = Box::pin(engine.change_tables(|_| Ok(())));
    for _ in 0..20 {
        assert!(futures_poll(waiting.as_mut()).is_none() && futures_poll(work.as_mut()).is_none());
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(noted(&engine, 1), Some(b"before".to_vec()), "reading goes on");
    let copy = engine.temporary_copy().await.unwrap();
    assert_eq!((copy.newest_change(), engine.applied_commit_seq()), (1, 1));
    drop(held);
    assert_eq!(waiting.await.unwrap().commit_seq, 2);
    work.await.unwrap();
    assert!(!engine.local_writer_fenced().await, "it was no fence");
}

/// A server that was stopped in the middle of a backup leaves a copy of everything. The
/// next start deletes it, and nothing that somebody else put there.
#[tokio::test]
async fn the_next_start_deletes_a_copy_that_a_backup_left() {
    let dir = tempfile::tempdir().unwrap();
    drop(open(dir.path()).await);
    let copies = dir.path().join(crate::engine::COPIES);
    let left = |end: &str| copies.join(format!("{}.sqlite3{end}", "0123456789abcdef".repeat(2)));
    for own in [None, Some("my-backup.sqlite3")] {
        std::fs::create_dir_all(&copies).unwrap();
        for file in ["", "-wal", "-shm", "-journal"].map(left).into_iter().chain(own.map(|name| copies.join(name))) {
            std::fs::write(file, "x").unwrap();
        }
        drop(open(dir.path()).await);
        let names = std::fs::read_dir(&copies).into_iter().flatten().map(|entry| entry.unwrap().file_name());
        assert_eq!(names.collect::<Vec<_>>(), own.map(std::ffi::OsString::from).into_iter().collect::<Vec<_>>());
        assert_eq!(copies.exists(), own.is_some());
    }
}

/// A copy that is made on another machine is fenced from its first file on.
#[tokio::test]
async fn a_folder_that_says_it_is_a_copy_is_not_written() {
    for (marker, content, durable) in [
        ("activation-pending-v1", &b""[..], false),
        (LIVE_CHECKPOINT_MARKER, b"{", false),
        ("writer-fenced-v1", b"", true),
    ] {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(marker), content).unwrap();
        let engine = open(dir.path()).await;
        assert!(engine.local_writer_fenced().await, "{marker}");
        assert_eq!(engine.durable_writer_fenced(), durable, "{marker}");
        assert!(matches!(engine.run_command(note(b"x")).await, Err(WabiError::WriterFenced)));
    }
}

/// Damage that nobody sees at the start: the server says so and writes nothing
/// into the file any more.
#[tokio::test]
async fn damage_found_while_it_runs_stops_the_writing() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    for _ in 0..50 {
        engine.run_command(note(&[7; 3_000])).await.unwrap();
    }
    drop(engine);
    let file = dir.path().join(FILE_NAME);
    let mut bytes = std::fs::read(&file).unwrap();
    // The first pages have the tables' names; the notes are at the end.
    let from = bytes.len() - 20 * 4096;
    bytes[from..].fill(0xEE);
    std::fs::write(&file, bytes).unwrap();
    let engine = open(dir.path()).await;
    assert!(engine.is_healthy());
    let error = engine.projection_state().for_each(test_poison::INDEX, |_, _| {}).unwrap_err();
    assert!(matches!(error, WabiError::Database { fault: DatabaseFault::Damaged, .. }), "{error}");
    assert!(!engine.is_healthy());
    let why = engine.halt_reason().unwrap();
    assert!(why.contains("damaged") && why.contains("backup"), "{why}");
    let refused = engine.run_command(note(b"x")).await.unwrap_err().to_string();
    assert!(refused.contains("takes no changes"), "{refused}");
}

/// A backup reads everything, so it is the first that can see damage. SQLite
/// copies an index as it is, so a wrong one only shows when the copy is looked at.
#[tokio::test]
async fn a_backup_finds_a_damaged_index() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    for n in 100..200 {
        run(&engine, created(&message("ch", &format!("m-{n}"), "text"))).await;
    }
    drop(engine);
    let file = dir.path().join(FILE_NAME);
    let pages: Vec<usize> = rusqlite::Connection::open(&file)
        .and_then(|sql| {
            let mut pages = sql.prepare("SELECT pageno FROM dbstat WHERE name = 'message_ids' AND pagetype = 'leaf'")?;
            let pages = pages.query_map([], |row| row.get::<_, i64>(0))?;
            pages.map(|page| page.map(|page| page as usize)).collect()
        })
        .unwrap();
    let mut bytes = std::fs::read(&file).unwrap();
    let mut changed = 0;
    for page in pages {
        let page = &mut bytes[(page - 1) * 4096..page * 4096];
        for at in 0..page.len() - 5 {
            if page[at..].starts_with(b"m-150") {
                page[at + 4] = b'x';
                changed += 1;
            }
        }
    }
    assert!(changed > 0);
    std::fs::write(&file, bytes).unwrap();
    let engine = Arc::new(open(dir.path()).await);
    let error = engine.temporary_copy().await.unwrap_err();
    assert!(matches!(error, WabiError::Database { fault: DatabaseFault::Damaged, .. }), "{error}");
    assert!(!engine.is_healthy());
    assert_eq!(std::fs::read_dir(dir.path().join(crate::engine::COPIES)).unwrap().count(), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn only_its_owner_can_read_the_files() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let dir = tempfile::tempdir().unwrap();
    let modes = || {
        let files = std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap());
        files
            .filter(|file| file.file_name().to_string_lossy().starts_with(FILE_NAME))
            .map(|file| file.metadata().unwrap().mode() & 0o777)
            .collect::<Vec<_>>()
    };
    let engine = open(dir.path()).await;
    engine.run_command(note(b"x")).await.unwrap();
    assert_eq!(modes(), [0o600; 3], "the file, the log and its index");
    drop(engine);
    std::fs::set_permissions(dir.path().join(FILE_NAME), std::fs::Permissions::from_mode(0o644)).unwrap();
    let engine = open(dir.path()).await;
    engine.run_command(note(b"y")).await.unwrap();
    assert_eq!(modes(), [0o600; 3]);
}

/// Changes that never leave a gap: the log is emptied all the same, and the
/// file does not carry hundreds of megabytes beside it.
#[tokio::test]
async fn the_log_does_not_grow_for_ever() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let log = dir.path().join("wabi.sqlite3-wal");
    let mut largest = 0;
    for n in 0..60u8 {
        engine.run_command(note(&vec![n; 1 << 20])).await.unwrap();
        largest = largest.max(std::fs::metadata(&log).unwrap().len());
    }
    assert!(largest < 40 << 20, "the log got {} MB", largest >> 20);
    drop(engine);
    assert_eq!(open(dir.path()).await.projection_state().index_len(test_poison::INDEX).unwrap(), 60);
}

/// More commands than the queue has places: the ones that can wait do, and the
/// others are told to come again.
#[tokio::test]
async fn a_full_queue_refuses_only_what_is_not_essential() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let (go, gone) = std::sync::mpsc::channel::<()>();
    let mut busy = Box::pin(engine.change_tables(move |_| {
        let _ = gone.recv();
        Ok(())
    }));
    assert!(futures_poll(busy.as_mut()).is_none());
    let mut waiting = Vec::new();
    let refused = loop {
        let mut change = note(b"x");
        change.essential = false;
        let mut asked = Box::pin(engine.run_command(change));
        match futures_poll(asked.as_mut()) {
            None => waiting.push(asked),
            Some(answer) => break answer,
        }
        assert!(waiting.len() < 5_000);
    };
    assert!(matches!(refused, Err(WabiError::EngineBusy { .. })), "{refused:?}");
    let mut patient = Box::pin(engine.run_command(note(b"patient")));
    assert!(futures_poll(patient.as_mut()).is_none());
    go.send(()).unwrap();
    let seq = patient.await.unwrap().commit_seq;
    busy.await.unwrap();
    assert_eq!(seq as usize, waiting.len() + 1);
    for asked in waiting {
        asked.await.unwrap();
    }
}

/// Old rooms may share a message id. Each keeps its own message.
#[tokio::test]
async fn the_same_message_id_in_two_rooms_stays_two_messages() -> Result<()> {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    engine
        .change_tables(|state| {
            for room in ["ch_a", "ch_b"] {
                crate::projections::message_lookup::tests::put(state, message(room, "msg_1", &format!("said in {room}")));
            }
            Ok(())
        })
        .await?;
    for _restart in 0..2 {
        let engine = &engine;
        assert_eq!(text_of(engine, "ch_a", "msg_1").as_deref(), Some("said in ch_a"));
        assert_eq!(text_of(engine, "ch_b", "msg_1").as_deref(), Some("said in ch_b"));
        assert!(crate::projections::message_lookup::get(engine.projection_state(), "msg_1").is_err());
    }
    Ok(())
}
